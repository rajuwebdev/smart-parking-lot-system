# 11. Sequence Diagrams

## 11.1 Notation and Participants

Both sequence diagrams read top-to-bottom in time. Solid arrows are synchronous requests or commands; dashed arrows are returns or asynchronous publications/acknowledgements; narrow vertical bars on lifelines show when a participant is active. Numbering is continuous per scenario; numbers are referenced by the implementation's structured logs (`entry.step=12`, `payment.step=11`) and by integration tests.

| Participant | Type | Role in the flows |
|-------------|------|-------------------|
| **Kiosk / ANPR / App** | Edge client | Captures plate or scans QR, submits entry/payment/exit requests with `Idempotency-Key`, prints the ticket or receipt |
| **Express API** | HTTP boundary | Authentication, Zod validation, request IDs, Problem Details error mapping, calls application services; owns no business logic |
| **EntryService** | Application service | Orchestrates entry: idempotency, gate/vehicle/tariff validation, calls allocation, single commit with session and outbox |
| **ExitService** | Application service | Orchestrates payment initiation and exit confirmation; enforces session state machine |
| **AllocationService** | Domain service | Filters and ranks candidates, locks the winning slot with `FOR UPDATE SKIP LOCKED`, retries on races |
| **PaymentService** | Application service / gateway adapter | Claims payment attempts, calls PSP outside database locks, runs capture transaction, verifies webhooks |
| **PostgreSQL 16** | System of record | Tables, row locks, partial unique indexes, exclusion constraints, outbox, idempotency store |
| **Outbox Relay** | Background worker | Claims `PENDING` outbox rows with `SKIP LOCKED`, publishes to consumers (gate, notifications, projections), retries until acknowledged/published |
| **Gate Controller** | Edge device service | Receives idempotent `OPEN` commands, drives the barrier, reports acks/faults; consumer side of gate commands |
| **PSP Gateway** | External system | Card/UPI/net-banking authorisation and capture; signed webhooks for async outcomes |

## 11.2 Entry Sequence Diagram

[[figure:05-sequence-entry|Figure 11.1 — Sequence diagram for vehicle entry (`POST /v1/entries`): validation, idempotency claim, allocation, single-transaction commit, and asynchronous barrier opening.|tall]]

### 11.2.1 Step-by-Step (Messages 1–20)

| # | From → To | Message | What happens / invariants |
|---|-----------|---------|---------------------------|
| 1 | Kiosk/ANPR → Express API | `POST /v1/entries` | Body: plate, `gateCode`, optional `vehicleType`/`powerType`, optional `reservationCode`; header `Idempotency-Key` required |
| 2 | Express API → Express API | `validate (Zod) + auth scope` | Device token bound to the entry gate's `deviceId`; rejects malformed body (`400`/`422`), wrong role (`403`), missing key (`400 IDEMPOTENCY_KEY_REQUIRED`); nothing written |
| 3 | Express API → EntryService | `registerEntry(cmd)` | Transport-agnostic command with `requestId`, `actor`, `idempotencyKey` |
| 4 | EntryService → PostgreSQL | `claim idempotency key` | `INSERT INTO idempotency_keys (key, scope, request_hash, state) VALUES (…, 'IN_PROGRESS') ON CONFLICT DO NOTHING`; autonomous short transaction so concurrent duplicates see `IN_PROGRESS` |
| 5 | PostgreSQL → EntryService | `new request (hash stored)` | If the key existed: same hash + completed → replay stored response (`Idempotent-Replayed: true`); different hash → `422 IDEMPOTENCY_MISMATCH`; in progress → wait ≤ 1 s then `409 IDEMPOTENCY_IN_PROGRESS` |
| 6 | EntryService → PostgreSQL | `load gate, tariff, active session` | Inside the main transaction: gate exists and is `ENTRY` of an open lot; active tariff for lot + rules; upsert `vehicles`; check for an open session of this vehicle (`ACTIVE`/`PAYMENT_PENDING`) |
| 7 | PostgreSQL → EntryService | `gate OK · no active session` | Returns gate/lot data + the tariff rows for the snapshot. Failure: `409 VEHICLE_ALREADY_INSIDE`, `404 GATE_NOT_FOUND`, `503 TARIFF_NOT_CONFIGURED` (rollback, key released) |
| 8 | EntryService → AllocationService | `selectSlot(ctx)` | Reservation path validates hold and locks the reserved slot; drive-in path calls `rankCandidates(ctx)` then `lockBestCandidate(…)` |
| 9 | AllocationService → PostgreSQL | `lock free slots` | Ranked candidate query (compatible, `AVAILABLE`, open floor, no competing hold; top 64 by score); then up to 3 attempts of `SELECT … WHERE id = $candidate AND status = 'AVAILABLE' FOR UPDATE SKIP LOCKED` |
| 10 | PostgreSQL → AllocationService | `candidate slots` | Locked row returned, or no row (raced) → try next candidate; 3 lost attempts → `409 SLOT_CONTENTION`; empty ranked list → `409 NO_VACANCY` |
| 11 | AllocationService → EntryService | `best-scoring slot` | Locked `(slotId, version, slotCode, zone, floor)` held until commit/rollback. Reservation path also returns reservation to mark `FULFILLED` |
| 12 | EntryService → PostgreSQL | `occupy slot + create session + outbox` | One transaction: insert session (`ACTIVE`, `entry_at = now()`, frozen `tariff_snapshot`, `idempotency_key`), update slot to `OCCUPIED` with `current_session_id` and `version+1` (guarded), insert `outbox_events` `EntryConfirmed`, update idempotency record with `201` + response body, mark reservation `FULFILLED` if applicable |
| 13 | PostgreSQL → EntryService | `COMMIT → ticketCode` | Commit releases the slot lock; durability of state + event + idempotency response is atomic. Unique violations (`uq_sessions_open_slot`, `uq_sessions_open_vehicle`) are defence-in-depth and map to 409s |
| 14 | EntryService → Express API → Kiosk | `201 Created {ticket}` | Returns session/ticket/slot/entry time/tariff name; `Location: /v1/tickets/{ticketCode}`; `Idempotent-Replayed: false` |
| 15 | Express API → Kiosk/ANPR | `ticket + QR` | Client prints/serves the QR (ticket code + verification URL); driver proceeds to the vehicle |
| 16 | Outbox Relay → PostgreSQL | `poll outbox` | Every ~250 ms: `SELECT … FROM outbox_events WHERE status = 'PENDING' AND available_at <= now() ORDER BY id LIMIT 100 FOR UPDATE SKIP LOCKED` |
| 17 | PostgreSQL → Outbox Relay | `EntryConfirmed` | Payload includes `eventId`, `sessionId`, `ticketCode`, `gateId`, `commandId`, `occurredAt`; relay maps event to gate-open command (same `commandId` on every retry) |
| 18 | Outbox Relay → Gate Controller | `open barrier` | Idempotent `OPEN` command to the entry lane device; delivery over HTTPS/MQTT with timeout |
| 19 | Gate Controller → Outbox Relay | `opened ack` | Device acknowledges (or reports fault); attempt/ack written to `gate_events`; no ack → retry with capped exponential backoff (1 s, 2 s, 4 s … max 30 s) until ack or operator intervention |
| 20 | Outbox Relay → PostgreSQL | `mark PUBLISHED` | Set `status = 'PUBLISHED'`, `published_at = now()`; for fan-out to broker, published means broker accepted the record; gate-open success is tracked separately in `gate_events` and retried by the gate consumer until device ack |

### 11.2.2 Transaction Boundaries and Timing (Entry)

| Phase | Messages | Transaction | Locks held |
|-------|----------|-------------|------------|
| Idempotency claim | 4–5 | Txn 0 (short, autonomous) | One `idempotency_keys` row |
| Entry business transaction | 6–13 | Txn 1 | Slot row (from msg 9) + new session/payment-free rows; `READ COMMITTED` |
| HTTP response | 14–15 | none | none |
| Async relay | 16–20 | Txn 2 (claim rows), per-batch commit after publish/ack; `published` update short | Outbox rows claimed with `SKIP LOCKED`; never blocks entry transactions |

Typical latency budget (p95): auth + validation 10 ms, idempotency claim 5 ms, business transaction 25–60 ms (candidate query + lock + inserts), serialisation/response 10 ms → well under the 400 ms NFR. The barrier opens asynchronously typically within 1 s of commit (relay poll interval + device call).

### 11.2.3 Failure Paths (Entry)

| Failure point | API outcome | State after failure |
|---------------|-------------|---------------------|
| Message 2 — validation/auth | `400`/`401`/`403`/`422` | Nothing written; key not claimed |
| Message 5 — same key, same body, completed | Replay `201`, `Idempotent-Replayed: true` | No new state |
| Message 5 — same key, different body | `422 IDEMPOTENCY_MISMATCH` | No state change |
| Message 5 — same key, in flight | `409 IDEMPOTENCY_IN_PROGRESS`, `Retry-After: 1` | First request unaffected |
| Message 7 — vehicle already inside | `409 VEHICLE_ALREADY_INSIDE` | Txn 1 rolls back; key released |
| Message 7 — reservation invalid/expired | `422 RESERVATION_INVALID` / `410 HOLD_EXPIRED` | Txn 1 rolls back; key released |
| Message 10 — no candidates | `409 NO_VACANCY` | Txn 1 rolls back; barrier never commanded |
| Message 10 — 3 lock attempts raced | `409 SLOT_CONTENTION`, `Retry-After: 1` | Txn 1 rolls back; client retries same key |
| Message 12–13 — DB error/timeout | `500`/`503` + `Retry-After` | Atomic rollback (no session, no slot change, no outbox row); client retries same key |
| Message 18–19 — gate offline or no ack | Entry API already returned `201` | Session valid; relay retries; attendant alert via UC-18; manual force-open with audit |
| API process crashes after commit before response | Client sees timeout | Retry with same key replays stored `201` from idempotency record |

## 11.3 Exit Sequence Diagram

The exit flow is intentionally split into **two API operations**: payment (`POST /v1/payments`) and exit confirmation (`POST /v1/exits`). Paying freezes the billing clock and marks the session `PAYMENT_PENDING`; confirming exit verifies payment, closes the session, frees the slot, and triggers the barrier. This lets a driver pay in the app before reaching the lane, and lets the exit lane confirm and open the barrier without talking to the PSP synchronously.

[[figure:06-sequence-exit|Figure 11.2 — Sequence diagram for exit: (phase 1) payment quote, claim, PSP charge outside locks, capture transaction; (phase 2) exit confirmation, slot release, outbox and barrier opening.|tall]]

### 11.3.1 Phase 1 — Payment (Messages 1–15)

| # | From → To | Message | What happens / invariants |
|---|-----------|---------|---------------------------|
| 1 | Kiosk/App → Express API | `POST /v1/payments` | Body: `ticketCode`, `method`, `currency`, `amountMinor`, `quoteHash`; header `Idempotency-Key` required |
| 2 | Express API → ExitService | `initiatePayment()` | Validated command with actor, request key, request ID |
| 3 | ExitService → PostgreSQL | `load session + snapshot` | Read session, slot, vehicle and stored `tariff_snapshot` (no lock yet). Fast path: if already `PAYMENT_PENDING`/`CLOSED` with a captured payment, return existing payment summary (`200`/replay) or `409 SESSION_ALREADY_CLOSED` for a different request |
| 4 | PostgreSQL → ExitService | `session ACTIVE + tariff snapshot` | Only `ACTIVE` sessions proceed; lost ticket flag is part of session |
| 5 | ExitService → ExitService | `quote = FeeCalculator.quote(now)` | Pure computation from snapshot; no I/O. For lost-ticket sessions applies flat charge |
| 6 | ExitService → PaymentService | `charge(quote, key)` | Compare client `amountMinor`/`quoteHash` with fresh quote; mismatch → `409 QUOTE_CHANGED` (with fresh quote in `meta`), nothing charged |
| 7 | PaymentService → PostgreSQL | `claim payment row` | Short transaction: insert `payments` row `PENDING` with unique `idempotency_key` (derived from request key) and amount; conflict on key returns existing attempt; commits before PSP call |
| 8 | PostgreSQL → PaymentService | `paymentId (PENDING)` | Payment attempt is durable before any external call so crashes can be reconciled |
| 9 | PaymentService → PSP Gateway | `POST /charges {amount, currency}` | Synchronous PSP call made **outside any database transaction or row lock**, with PSP idempotency key = `payments.idempotency_key`; timeout budget 8 s; card/UPI/net-banking or cash terminal capture |
| 10 | PSP Gateway → PaymentService | `201 authorized {pspRef}` | Authorisation success (capture is performed by our capture transaction semantics; PSP call is auth+capture for cards, or accept for cash). Decline/timeout → message `payment FAILED` and `402 PAYMENT_DECLINED` / `504 PSP_TIMEOUT` |
| 11 | PaymentService → PostgreSQL | `lock slot → session; capture + outbox` | **Capture transaction:** lock `parking_slots` row then `parking_sessions` row (canonical order, msg 11 label), re-check session still `ACTIVE` or already `PAYMENT_PENDING` due to a concurrent request; re-check slot is `OCCUPIED` by this session; guarded update payment `PENDING → CAPTURED` (`psp_reference`, `captured_at`), session `ACTIVE → PAYMENT_PENDING` (`exit_at = capturedAt`, `amount_minor = totalMinor`), insert `receipts` row (receipt number from the per-financial-year sequence, e.g. `RCPT/2026-27/000123`), insert outbox `PaymentCaptured`, complete idempotency record. If the session was already moved to `PAYMENT_PENDING` by a concurrent payment (different key), this transaction does **not** capture a second payment: it keeps the existing captured payment, places the newly authorised PSP charge into a compensating void/refund queue, and returns the existing payment summary |
| 12 | PostgreSQL → PaymentService | `COMMIT` | Atomic commit of payment, session cut-off, receipt, outbox, idempotency response; locks released |
| 13 | PaymentService → ExitService | `payment CAPTURED` | Payment result incl. receipt number and `exitAt` |
| 14 | ExitService → Express API | `receipt + paid` | Response assembly |
| 15 | Express API → Kiosk/App | `201 Created` | Sync methods: `status: "CAPTURED"`, receipt, session `PAYMENT_PENDING` with `exitAt`; cash via attendant terminal follows the same path. Async methods return `202 Accepted` at message 9–10 boundary; webhook later performs message 11–12 |

**Async PSP methods (UPI collect / net banking).** At message 9 the PSP returns `202`/pending; `POST /v1/payments` responds `202 Accepted` with `status: "PENDING"` after message 8, leaving the session `ACTIVE`. When the PSP sends the signed webhook `POST /v1/webhooks/payments/{provider}`, the webhook handler verifies HMAC + timestamp, dedupes by event ID, then runs the **same capture transaction** (message 11–12) before replying `200`. A `payment.failed` event marks the attempt `FAILED` and leaves the session `ACTIVE`.

### 11.3.2 Phase 2 — Exit Confirmation (Messages 16–28)

| # | From → To | Message | What happens / invariants |
|---|-----------|---------|---------------------------|
| 16 | Kiosk/ANPR → Express API | `POST /v1/exits` | Body: `ticketCode`, `exitGateCode`; header `Idempotency-Key` required; exit gate must be of kind `EXIT` and in the same lot |
| 17 | Express API → ExitService | `confirmExit(cmd)` | Command with actor/device and request key |
| 18 | ExitService → PostgreSQL | `lock session & slot; verify state` | Lock order is slot first, then session (`SELECT … FROM parking_slots WHERE id = $slotId FOR UPDATE` via session lookup, then `SELECT … FROM parking_sessions WHERE ticket_code = $1 FOR UPDATE`) to match entry/payment order and avoid deadlocks |
| 19 | PostgreSQL → ExitService | `PAYMENT_PENDING, paid` | Verify session `PAYMENT_PENDING` and a `CAPTURED` payment exists for the session; if `ACTIVE` → rollback + `409 PAYMENT_REQUIRED` (with current quote); if payment pending async → `409 PAYMENT_PENDING` (`Retry-After`); if already `CLOSED` with a different key → `409 SESSION_ALREADY_CLOSED`; same key replays stored `200` before any lock |
| 20 | ExitService → PostgreSQL | `close session + free slot + outbox` | `UPDATE parking_sessions SET status='CLOSED', exit_gate_id=$gate, closed_at=now()…`; `UPDATE parking_slots SET status='AVAILABLE', current_session_id=NULL, version=version+1 WHERE id=$slotId AND status='OCCUPIED' AND current_session_id=$sessionId`; insert outbox `ExitConfirmed` with `gateId`, `sessionId`, `ticketCode`, `commandId`; complete idempotency record with `200` + response |
| 21 | PostgreSQL → ExitService | `COMMIT` | Session closed and slot released atomically with the event; partial unique indexes now allow the slot to be allocated to a new session |
| 22 | ExitService → Express API | `exit authorized` | Result: closed session, freed slot, exit gate, payment/receipt refs |
| 23 | Express API → Kiosk/ANPR | `200 exit OK` | `{status:"CLOSED", exitAt, closedAt, exitGateCode, slot:{status:"AVAILABLE"}, payment, receiptNumber}` |
| 24 | Outbox Relay → PostgreSQL | `poll outbox (PENDING)` | Same `SKIP LOCKED` claim loop as entry, ordered by id/available_at |
| 25 | PostgreSQL → Outbox Relay | `ExitConfirmed event` | Includes the exit gate's `deviceId`/`gateId` and deterministic `commandId` |
| 26 | Outbox Relay → Gate Controller | `open barrier` | Idempotent `OPEN` command to the exit lane device; the barrier opens, vehicle passes, loop detector confirms and barrier closes |
| 27 | Gate Controller → Outbox Relay | `opened ack` | Ack/fault recorded in `gate_events`; no ack → exponential backoff retries; alert after threshold |
| 28 | Outbox Relay → PostgreSQL | `mark PUBLISHED` | Marks event `PUBLISHED`; gate-level retries continue independently until device ack |

### 11.3.3 Transaction Boundaries and Timing (Exit)

| Phase | Messages | Transaction | Notes |
|-------|----------|-------------|-------|
| Payment read + quote | 3–6 | Read-only (no lock) | Session could change between read and capture; capture re-validates under lock |
| Claim pending payment | 7–8 | Txn A (short) | Unique key prevents duplicate attempts |
| PSP call | 9–10 | **No transaction, no locks** | 250 ms–8 s external latency isolated from database |
| Capture transaction | 11–12 | Txn B | Locks slot → session; freezes `exit_at` and amount; writes receipt + outbox + idempotency atomically |
| Exit confirmation | 18–21 | Txn C | Locks slot → session; closes, frees slot, writes outbox + idempotency atomically |
| Async barrier | 24–28 | Relay transactions | Independent of API transactions |

### 11.3.4 Failure Paths (Exit)

| Failure point | API outcome | State after failure |
|---------------|-------------|---------------------|
| Message 6 — `amountMinor`/`quoteHash` stale | `409 QUOTE_CHANGED` with fresh quote in `meta` | Nothing charged; session `ACTIVE`; client re-quotes or retries with fresh values |
| Message 9–10 — PSP declines | `402 PAYMENT_DECLINED` | Payment `FAILED`; session stays `ACTIVE`; slot stays `OCCUPIED`; driver retries (new attempt or same key) |
| Message 9–10 — PSP timeout | `504 PSP_TIMEOUT` with `Retry-After` | Attempt remains `PENDING`/marked failed by reconciliation; session `ACTIVE`; retry with same idempotency key reuses PSP idempotency key (no double charge) |
| Message 11 — concurrent capture by webhook or another request (different key) | Second transaction sees payment `CAPTURED`/session `PAYMENT_PENDING`; it does not capture a second payment, returns the existing payment summary, and queues a compensating void/refund for the second PSP charge | Exactly one `CAPTURED` payment per session (partial unique index `uq_payments_one_captured`); no double revenue, duplicate charge reversed |
| Message 18–19 — session still `ACTIVE` | `409 PAYMENT_REQUIRED` with current quote | No state change; barrier not commanded |
| Message 18–19 — async payment pending | `409 PAYMENT_PENDING`, `Retry-After: 2` | No state change; client polls payment or webhook completes it |
| Message 18–19 — already `CLOSED`, different key | `409 SESSION_ALREADY_CLOSED` | No state change |
| Message 18–19 — already `CLOSED`, same key | Replay stored `200`, `Idempotent-Replayed: true` | No state change |
| Message 18 — concurrent `POST /v1/exits` with different keys | One wins Txn C; the other waits on slot lock, then sees `CLOSED` → `409 SESSION_ALREADY_CLOSED` | One close, one slot release, one `ExitConfirmed` |
| Message 20–21 — DB error | `500`/`503`; rollback | Session remains `PAYMENT_PENDING`, slot `OCCUPIED`; retry exit with same key |
| Message 26–27 — exit barrier offline | Exit API already returned `200` | Relay retries; attendant sees exception; force-open via UC-18 with audit; vehicle can leave when barrier lifted |
| Driver paid (`PAYMENT_PENDING`) but never exits | Slot stays `OCCUPIED`; billing stopped at `exitAt` | After configurable `PAYMENT_PENDING_GRACE` (default 30 min) an alert/job flags the session; attendant resolves (void payment and reopen `ACTIVE`, or close manually) |

## 11.4 Lost-Ticket Flow (Narrative)

Lost tickets do not have a separate diagram because they are a short attendant-driven variant of the exit flow:

1. Driver reports a lost ticket at the exit lane. The attendant verifies identity and plate, finds the open session by plate (`GET /v1/admin/…` search or attendance console), and calls `POST /v1/tickets/{ticketCode}/lost-ticket` with `plateNumber` and `reason` (audited with attendant ID).
2. `ExitService` validates the session is `ACTIVE` and unpaid, checks the plate matches the session's vehicle (normalised), sets `lost_ticket = true` on the session, and returns the flat lost-ticket quote (`taxableMinor 70000`, `taxMinor 12600`, `totalMinor 82600`) plus a replacement-ticket print descriptor (same `ticketCode`, watermark `REPLACEMENT`). If payment was already captured, `409 PAYMENT_ALREADY_CAPTURED` returns the existing receipt instead.
3. The driver pays via `POST /v1/payments` (card/UPI at the kiosk, or cash at the attendant terminal), which follows the same Phase 1 payment sequence; `FeeCalculator` takes the lost-ticket branch at message 5. Receipt, payment, session cut-off, and outbox are committed atomically as usual.
4. The attendant or exit kiosk submits `POST /v1/exits`; Phase 2 runs unchanged (session `PAYMENT_PENDING` → `CLOSED`, slot freed, exit barrier opened).

## 11.5 Sequence-to-Design Traceability

| Sequence element | Requirement / design element | Implementation seam |
|------------------|------------------------------|---------------------|
| Entry messages 4–5, 13 | FR-06, FR-30, NFR-11, NFR-12 | `IdempotencyGuard`, `idempotency_keys`, §12.2–12.3 |
| Entry messages 8–11 | FR-01, FR-03, FR-04, FR-05 | `AllocationService`, policy strategies, `FOR UPDATE SKIP LOCKED`, §9 |
| Entry message 12 | FR-09, FR-14, FR-25, §10 | `EntryService` transaction, `TariffSnapshot`, `OutboxWriter` |
| Entry messages 16–20, Exit 24–28 | FR-30, NFR-07, NFR-11 | `OutboxRelay`, gate consumer, `gate_events`, §12.6 |
| Payment messages 3–6, 11–12 | FR-14, FR-15, FR-16, FR-18, FR-20 | `ExitService.initiatePayment`, `FeeCalculator`, capture transaction, §10, §12.4–12.5 |
| Exit messages 18–21 | FR-18, FR-19, FR-20 | `ExitService.confirmExit`, guarded updates, §12.5 |
| Webhook variant (Payment) | FR-16, FR-17, NFR-19 | `PaymentService.handleWebhook`, HMAC verification, event dedupe, §12.5 |
| Lost ticket (§11.4) | FR-21, FR-23 | `ExitService.markLostTicket`, flat-fee branch of `FeeCalculator` |
