# 12. Concurrency Handling

## 12.1 Concurrency Model and Invariants

The API runs as multiple stateless replicas (and the relay as multiple competing workers), all connected to one PostgreSQL primary. No correctness decision relies on in-process state, mutexes, sticky sessions, or Redis locks. PostgreSQL is the arbiter: explicit row locks, guarded updates, unique indexes, exclusion constraints, and transactions provide the guarantees; the application adds idempotency and ordering discipline on top.

The concurrency guarantees are:

| ID | Invariant | Primary mechanism |
|----|-----------|-------------------|
| I1 | At most one open session (`ACTIVE` or `PAYMENT_PENDING`) per slot | `SELECT … FOR UPDATE SKIP LOCKED` + partial unique index `uq_sessions_open_slot` |
| I2 | At most one open session per vehicle | Partial unique index `uq_sessions_open_vehicle` + pre-check |
| I3 | At most one `CAPTURED` payment per session | Guarded update + partial unique index `uq_payments_one_captured` |
| I4 | No overlapping `HELD`/`CONFIRMED` reservations on a slot | GiST exclusion constraint `ex_reservations_slot_window` |
| I5 | A retried request never repeats its effect | `idempotency_keys` claim/replay + unique `idempotency_key` on sessions/payments/reservations + PSP idempotency keys |
| I6 | Session state transitions are single-writer and ordered (`ACTIVE → PAYMENT_PENDING → CLOSED`) | Row lock on session + guarded `UPDATE … WHERE status = :expected` |
| I7 | A committed state change always has its outbox event; an uncommitted change never does | Same-transaction insert into `outbox_events` |
| I8 | External calls never block or corrupt transactional state | PSP/gate calls outside lock-holding transactions; relay/retry from outbox |
| I9 | No deadlocks from our own lock order | Canonical order `parking_slots → parking_sessions → payments`; bounded retries for residual deadlocks |
| I10 | In-flight sessions are immune to tariff edits | Immutable `tariff_snapshot` written at entry |

## 12.2 Idempotency

### 12.2.1 Where it applies

| Operation | Header | Store | Additional unique keys |
|-----------|--------|-------|------------------------|
| `POST /v1/entries` | Required | `idempotency_keys` + `parking_sessions.idempotency_key` | `uq_sessions_open_slot`, `uq_sessions_open_vehicle` |
| `POST /v1/payments` | Required | `idempotency_keys` + `payments.idempotency_key` | `uq_payments_one_captured` |
| `POST /v1/exits` | Required | `idempotency_keys` | Session state guard (`CLOSED` + different key → `409`) |
| `POST /v1/reservations` | Required | `idempotency_keys` + `reservations.idempotency_key` | GiST exclusion constraint |
| PSP webhooks | Provider event ID / signature | `idempotency_keys` with scope `webhook:{provider}` and key `event.id` | Payment status guard |
| Gate commands | Deterministic `commandId` | Outbox payload + device dedupe + `gate_events` | Device applies `OPEN` once per `commandId` |

### 12.2.2 Key lifecycle

```
          INSERT … ON CONFLICT DO NOTHING
                     │
        ┌────────────┴─────────────┐
        │ inserted                 │ conflict (row exists)
        ▼                          ▼
   IN_PROGRESS                 ┌── state? ──┐
        │                      │ COMPLETED   │ IN_PROGRESS
        │ business txn         │             │
        │ succeeds             │ hash same?  │ wait ≤ 1 s
        ▼                      │  ├─ yes → replay stored response
   COMPLETED (status_code,     │  └─ no  → 422 IDEMPOTENCY_MISMATCH
     response_body stored      │             │ still running → 409 IDEMPOTENCY_IN_PROGRESS
     in same txn)              │
                                └─────────────┘
   business txn fails (4xx/5xx):
     delete the IN_PROGRESS row (or mark FAILED with no stored success)
     so the client can retry with the same key
```

- **Claim before work.** The claim is a short autonomous transaction so a concurrent duplicate sees `IN_PROGRESS` immediately instead of duplicating the business transaction. The claim row stores `request_hash` (SHA-256 over the canonical JSON body: sorted keys, no insignificant whitespace, numbers normalised).
- **Complete atomically.** The `UPDATE idempotency_keys SET status_code = …, response_body = …` runs inside the same transaction as the business effect. Either both commit or neither does. A crash after commit but before the HTTP response means the next retry replays the stored response.
- **Race between duplicate requests.** Request A claims the key and starts work. Request B's insert conflicts, sees `IN_PROGRESS`, and waits up to 1 second polling (or uses `LISTEN/NOTIFY` on completion). If A finishes within 1 s, B replays A's response with `Idempotent-Replayed: true`; otherwise B returns `409 IDEMPOTENCY_IN_PROGRESS` with `Retry-After: 1`. B never executes business logic.
- **Failure release.** If the business transaction rolls back, the claim row remains `IN_PROGRESS` if not explicitly released; therefore the handler's `catch` deletes the row (`DELETE FROM idempotency_keys WHERE key = $1 AND state = 'IN_PROGRESS'`) or marks it `FAILED` with a short TTL, so the client's retry can claim it again. A stalled request that never releases is reclaimable after `lock_timeout` (orphan `IN_PROGRESS` rows carry `claimed_at` and are reclaimable after 30 s if the owning request is gone, but replay of a completed effect is still prevented by the business unique keys).
- **Scope.** DB primary key `key = sha256(subject + '|' + method + '|' + routeTemplate + '|' + clientKey)`, so different endpoints/subjects never collide. TTL 24 h; a purge job deletes expired rows in batches of 1,000 using `ctid`/PK limits. Keys must be 16–128 chars `[A-Za-z0-9_-]`.
- **Clock independence.** Idempotency does not depend on timestamps for correctness; TTL only bounds storage.

## 12.3 Isolation Levels and Locking Strategy

**Default isolation: `READ COMMITTED`.** Each statement sees the latest committed snapshot; explicit row locks provide the cross-request ordering that matters. This avoids the retry storms and serialisation errors of `SERIALIZABLE` on hot slot rows while keeping the design easy to reason about. Where a single statement must see a stable set (candidate ranking), one statement is used; each statement is atomic.

| Technique | Used for | Why |
|-----------|----------|-----|
| `SELECT … FOR UPDATE SKIP LOCKED` | Locking a candidate slot; relay claiming outbox rows; sweeper claiming expired holds | Non-blocking contention: losers move on immediately; no convoy |
| `SELECT … FOR UPDATE` | Capture transaction and exit transaction locking slot then session after lookup by primary key; admin slot status change | Short critical sections where a specific row must be serialised; waits are bounded by `lock_timeout` |
| Guarded `UPDATE … WHERE status = :expected [AND version = :v]` | Session transitions, payment capture, slot occupy/release, reservation state | Optimistic re-check inside the write; rowcount 0 means state changed |
| Partial unique index | One open session per slot/vehicle, one captured payment, one active tariff | Last line of defence if application checks race |
| GiST exclusion constraint | Reservation window overlap | Range overlap cannot be expressed by unique indexes |
| No explicit locks | Fee quote reads, occupancy reads, ticket lookup | MVCC readers do not block writers |

**`lock_timeout` and `statement_timeout`.** Each transaction sets `SET LOCAL lock_timeout = '2s'` and `SET LOCAL statement_timeout = '5s'` (PSP calls are outside transactions; relay batches use 10 s). A lock timeout surfaces as `503`/`409 SLOT_CONTENTION` with `Retry-After`, never an unbounded hang.

**Guarded update pattern.** Every transition checks the expected source state in SQL and verifies the affected row count:

```sql
UPDATE parking_sessions
SET status = 'CLOSED', exit_gate_id = $3, closed_at = now()
WHERE id = $1 AND status = 'PAYMENT_PENDING';
-- rowcount 0 → rollback with 409 SESSION_ALREADY_CLOSED / SESSION_STATE_CONFLICT
```

Because the row lock is held before this statement (slot → session), the update cannot be interleaved by another exit; rowcount 0 only happens when the pre-read already saw the wrong state or an earlier statement in the same transaction changed it.

## 12.4 Lock Ordering and Deadlock Prevention

Deadlocks occur when two transactions acquire the same rows in opposite order. Every transaction that locks more than one of the transactional tables acquires them in the canonical order:

```
parking_slots  →  parking_sessions  →  payments  →  receipts / outbox (append only)
```

| Transaction | Locks acquired | Order respected |
|-------------|----------------|-----------------|
| Entry (drive-in) | candidate slot (`FOR UPDATE SKIP LOCKED`), then inserts session/payment-free rows | slot → session (insert acquires no existing row lock) |
| Entry (reservation) | reserved slot, then updates reservation row, inserts session | slot → reservation; reservation is not part of the payment order and no other transaction holds reservation then slot |
| Payment capture | slot (`FOR UPDATE`), then session (`FOR UPDATE`), then payment update / receipt insert | slot → session → payment |
| Exit confirmation | slot (`FOR UPDATE`), then session (`FOR UPDATE`), then payment read/update | slot → session → payment |
| Admin slot block / restore | slot (`FOR UPDATE`) only | single row |
| Reservation creation | slot validation read only (no lock), insert reservation | exclusion constraint may wait on conflicting insert; no slot lock held |
| Reservation expiry sweeper | `FOR UPDATE SKIP LOCKED` on reservations batch, update status; no slot lock | single table |
| PSP webhook capture | same as payment capture | slot → session → payment |

Additional deadlock controls:

- **Slot lookup before locking.** Session lookup by `ticket_code` returns `slot_id` without a lock; the transaction then locks the slot, then re-reads/locks the session. Reservation path locks the slot first too. Entry needs only the slot lock.
- **Advisory locks are not used.** Cross-request coordination is entirely through row locks and constraints; fewer lock kinds means fewer unexpected interactions.
- **Short transactions.** No transaction holds a lock across an external call; PSP/gate/notification I/O happens outside or in the relay.
- **Residual deadlocks.** Even with the canonical order, deadlocks can arise from unforeseen interactions (for example a future feature locking `receipts` then `payments`, or index-page contention). PostgreSQL detects them and aborts one transaction with SQLSTATE `40P01`. The `UnitOfWork` wrapper retries the whole transaction up to 3 times with full-jitter exponential backoff (20 ms, 60 ms, 180 ms) **only** when the operation is idempotent (all retried operations are; the idempotency claim happens outside or is re-checked). SQLSTATE `40001` (serialisation failure) and `55P03` (lock not available) are retried the same way; lock timeouts on candidate slots are handled as `SLOT_CONTENTION`.

## 12.5 Race Condition Walkthrough

| # | Concurrent requests | What each tries to do | Outcome under the design |
|---|---------------------|-----------------------|--------------------------|
| R1 | 50 different drivers enter a lot with 1 free compatible slot | Rank same candidate, lock it | Exactly one acquires the row lock and commits (`201`). Others get no row from `SKIP LOCKED`, try next candidate (none/locked), exhaust attempts → `409 SLOT_CONTENTION` or `409 NO_VACANCY` if no candidate was listed. Partial unique index guarantees one open session |
| R2 | 50 different drivers enter a lot with 40 free compatible slots | Lock top candidate each | Up to 40 succeed on their first or second candidate; the rest see empty/raced list → `409 NO_VACANCY`/`SLOT_CONTENTION`. No slot has two sessions |
| R3 | Same driver double-clicks entry (two requests, **same** idempotency key) | Claim key, enter | One request claims and executes; the duplicate gets replay (if completed within 1 s) or `409 IDEMPOTENCY_IN_PROGRESS`; only one session exists |
| R4 | Same driver double-clicks with **different** keys | Both pass idempotency, both rank slots | First commits session; second hits `uq_sessions_open_vehicle` (or pre-check) → `409 VEHICLE_ALREADY_INSIDE`; its slot transaction rolls back and any locked candidate is released |
| R5 | Entry vs exit on the same slot (lot nearly full) | Entry ranks free slot X; exit frees slot Y | Entry never locks Y (not available at scan time) and may fail with `NO_VACANCY`/`SLOT_CONTENTION` even though Y becomes free moments later — client retry succeeds. No double allocation; freed slot becomes visible to the next candidate query after commit |
| R6 | Admin blocks slot X while entry locks X | `PATCH … status=BLOCKED` vs entry occupying | Both lock row X via `FOR UPDATE` (one waits). If entry wins, admin sees `OCCUPIED` → `409 SLOT_OCCUPIED`. If admin wins, entry's locking read `WHERE status='AVAILABLE'` returns no row (re-check fails) → tries next candidate. **Note:** the entry's `SELECT … FOR UPDATE SKIP LOCKED` would skip a row locked by admin and move on; no blocked slot is occupied |
| R7 | Two payment requests for the same session with **different** keys | Both call PSP, both try to capture | Both may get PSP authorisation (unavoidable without a pre-PSP lock, which we refuse to hold across PSP latency). Capture transactions serialise on slot→session: first moves session to `PAYMENT_PENDING` and captures. Second sees it already paid and does not capture; its PSP charge is voided/refunded automatically; returns existing payment summary. Partial unique index `uq_payments_one_captured` makes a second `CAPTURED` row impossible |
| R8 | Same payment request retried (same key) after PSP timeout | Re-claim payment | Existing `payments` row with same `idempotency_key` is reused; PSP receives the same idempotency key, returns the original charge instead of creating another; capture happens once |
| R9 | PSP webhook and sync response race to capture | Webhook capture vs API capture | Both run capture transactions for the same payment; row lock + guarded `PENDING → CAPTURED` means one updates, the other gets rowcount 0 / sees `CAPTURED` and treats it as idempotent success (same captured payment) |
| R10 | Duplicate PSP webhook deliveries | Event handler called twice | First records event ID in `idempotency_keys` (or payment already `CAPTURED`); second sees duplicate → `200` with original outcome, no state change |
| R11 | Two exits for the same ticket (same key) | Both replay | One executes Txn C; the other replays stored `200` (`Idempotent-Replayed: true`) or sees completion within 1 s |
| R12 | Two exits for the same ticket (**different** keys) | Both try to close | Both load session (read), both lock slot then session; first closes + frees slot; second acquires locks, reads session `CLOSED` → `409 SESSION_ALREADY_CLOSED`. Exactly one close/release/outbox |
| R13 | Exit confirmation while payment capture commits | Exit txn locks slot→session; payment capture locks slot→session | One goes first. If exit wins, it sees session `ACTIVE` (not yet paid) → `409 PAYMENT_REQUIRED`. If payment wins, exit sees `PAYMENT_PENDING` + `CAPTURED` and succeeds. Client retries exit if needed; no unpaid exit |
| R14 | Entry with reservation vs drive-in ranking the same slot | Reservation entry locks its slot; drive-in candidate excludes active holds | Candidate query excludes held slot, so drive-in never targets it. Even if a hold was created between candidate query and drive-in lock, the reservation entry and drive-in serialise on the slot row; whoever locks first wins, the loser moves on / gets `SLOT_CONTENTION`; a fulfilled reservation prevents the drive-in from occupying but cannot be bypassed by a drive-in anyway while active |
| R15 | Two reservations for overlapping windows on the same slot | Both insert | GiST exclusion constraint blocks the second (or blocks until first commits, then raises `23P01`); second mapped to `409 SLOT_UNAVAILABLE` (or re-selection retry if no explicit slot) |
| R16 | Reservation expiry sweeper vs entry using that reservation | Sweeper marks `EXPIRED`; entry validates hold and locks slot | Reservation row update and entry re-validation serialise on the reservation row (entry re-checks hold after locking slot; sweeper `FOR UPDATE SKIP LOCKED` on reservations). If sweeper commits `EXPIRED` first, entry returns `410 HOLD_EXPIRED`; if entry fulfils first, sweeper's conditional `UPDATE … WHERE status IN ('HELD','CONFIRMED')` affects 0 rows |
| R17 | Reservation expiry sweeper instances (two replicas) | Both expire same rows | `FOR UPDATE SKIP LOCKED` + conditional update → each row processed once; idempotent if repeated |
| R18 | Tariff activation while entries are in flight | Manager activates tariff v3; concurrent entries use v2 or v3 | Activation transaction retires v2 and activates v3 atomically; an entry reads the active tariff under `READ COMMITTED` before snapshot write: it sees either v2 (fully loaded, snapshot v2) or v3 (snapshot v3). If v2 retires between reading header and rules, rules are read in the same transaction statement/`REPEATABLE READ`? **Implementation rule:** tariff header + rules are read in one SQL statement (join/aggregate or `jsonb_agg`), so the snapshot is internally consistent; otherwise the entry retries on mismatch (`TARIFF_CHANGED`, one retry) |
| R19 | Two tariff activations / activate vs retire | Both attempt | `uq_tariffs_one_active` partial unique index permits exactly one `ACTIVE`; second fails with unique violation → `409 TARIFF_STATE_CONFLICT`; activation wraps retire + activate in one transaction |
| R20 | Two relay workers poll the outbox | Both select same pending rows | `FOR UPDATE SKIP LOCKED` gives each worker a disjoint batch; rows are marked `PUBLISHED` after publish; if a worker crashes after publish before marking, the event is republished — at-least-once; consumers dedupe by `eventId` |
| R21 | Relay publishes an event twice (crash between publish and mark) | Duplicate `EntryConfirmed`/`ExitConfirmed` | Gate consumer dedupes by `commandId`/`eventId`; `gate_events` unique on `(command_id, event_type)` prevents duplicate opens; notifications dedupe by `eventId` |
| R22 | Idempotency purge deletes a key concurrently with a late retry | Purge vs request claim | Purge deletes only rows with `expires_at < now()`; a request with an old key after 24 h is a new request by contract. Business unique keys (session/payment idempotency keys are permanent columns) still prevent duplicate effects for entries/payments if the same key is somehow replayed later |
| R23 | Outbox event insert vs failed transaction | Business update + outbox insert | Same transaction: crash/rollback removes both; commit persists both. Relay can only see committed rows |
| R24 | Two entries for the same plate at different gates at the same instant | Both pre-check "no active session" → none; both allocate different slots | Both insert sessions; `uq_sessions_open_vehicle` allows only one to commit; the other gets unique violation mapped to `409 VEHICLE_ALREADY_INSIDE` and releases its slot in the rollback |

## 12.6 Transactional Outbox

**Problem.** Writing database state and publishing to a broker/gate in two separate operations creates a dual-write failure: commit succeeds and publish fails (barrier never opens), or publish succeeds and commit fails (barrier opens for a non-existent session).

**Solution.** Domain events are rows in `outbox_events` inserted in the same database transaction as the state change. A separate relay publishes them at-least-once.

| Aspect | Design |
|--------|--------|
| Event row | `id bigserial`, `aggregate_type`, `aggregate_id`, `event_type`, `payload jsonb`, `status` (`PENDING`/`PUBLISHED`/`FAILED`), `attempts`, `available_at`, `created_at`, `published_at` |
| Event types | `EntryConfirmed`, `PaymentCaptured`, `ExitConfirmed`, `ReservationExpired`, `PaymentFailed`, `ReceiptIssued` (derived) |
| Envelope | `{ eventId (UUIDv7 = deterministic commandId seed), eventType, aggregateType, aggregateId, occurredAt, correlationId, causationId, version: 1, payload }` |
| Claim | `SELECT … WHERE status='PENDING' AND available_at <= now() ORDER BY id LIMIT 100 FOR UPDATE SKIP LOCKED` inside a short relay transaction; rows locked per batch |
| Publish | For each row: hand off to transport (broker topic / gate consumer). Gate commands are sent with `commandId` derived from `eventId`; the consumer retries opening the barrier until the device ACKs and records `gate_events` |
| Mark | After transport accepts (or consumer ACKs): `UPDATE outbox_events SET status='PUBLISHED', published_at=now() WHERE id = ANY($ids)` |
| Failure/retry | On publish failure: `attempts = attempts + 1`, `available_at = now() + LEAST(30s, 0.5s × 2^attempts) × jitter`; after 20 attempts mark `FAILED` and raise a high-severity alert; operations can requeue via admin tool |
| Ordering | Global order by `id` within a batch; per-aggregate order preserved because each aggregate's events are appended sequentially and the relay claims in `id` order. Consumers must still treat events as at-least-once and idempotent |
| Delivery semantics | At-least-once from outbox to transport; effectively-once business effect via consumer dedupe on `eventId` and device dedupe on `commandId` |
| Lag monitoring | `oldest_pending_age_seconds` metric; alert page if > 30 s; dashboard if > 5 s |
| Cleanup | Weekly batched delete of `PUBLISHED` rows older than 30 days |

**Why not listen/notify or change data capture only?** `LISTEN/NOTIFY` is not durable and loses notifications on disconnect; logical decoding adds operational complexity. The outbox table is simple, transactional, observable, and works for both broker fan-out and direct gate commands. The relay is stateless and horizontally scalable thanks to `SKIP LOCKED`.

**Gate-open command flow.** `EntryConfirmed`/`ExitConfirmed` carry the target gate. The gate consumer (or relay adapter) sends `{commandId, gateId, deviceId, action: "OPEN", ticketCode, issuedAt}`. The device dedupes on `commandId`, opens the barrier, and reports an event (`BARRIER_OPENED`). If no ack arrives within the configured timeout, the consumer retries with backoff; failures are recorded in `gate_events`. After N failures the exception surfaces in the attendant console (UC-18) where staff can retry, investigate, or force-open with a reason. All attempts carry the same `commandId`, so a late ack from an earlier attempt is still recognised and no duplicate open pulse is issued.

## 12.7 Read Models, Caching, and Eventual Consistency

- **Source of truth:** all writes and all correctness checks (allocation, payment, exit, tariffs) read PostgreSQL tables directly. Caches and projections are never consulted for entry/exit/payment correctness.
- **Occupancy projection:** updated asynchronously from session/slot events (or recomputed periodically) into `occupancy_projection`. The dashboard endpoint reads the projection; freshness target ≤ 5 s. If the projection lags or is lost, it is rebuilt from `parking_slots` without affecting live allocation.
- **Redis:** optional cache-aside for occupancy responses and rate-limit counters. On Redis outage, reads fall back to PostgreSQL and rate limits degrade per configured policy (fail-open for non-security-critical routes, local in-memory fallback for abuse protection); Redis loss cannot cause double allocation or double charge.
- **Cache invalidation:** occupancy cache keys are versioned by lot and invalidated on session events; short TTL (2 s) bounds staleness even if invalidation is missed.
- **Read replicas:** reporting queries use a replica with asynchronous replication lag; the API flags/rejects reads that require read-your-writes (ticket, quote, payment, exit) from a replica. Entry/exit/payment always use the primary.

## 12.8 Time, Clocks, and Expiry

| Concern | Rule |
|---------|------|
| Authoritative time | Database `now()` (transaction start timestamp `now()` / `clock_timestamp()` as appropriate) for `entry_at`, `exit_at`, `captured_at`, `expires_at` comparisons, outbox `available_at`. Application `Clock` is only for tests and non-authoritative UI metadata |
| Clock skew between replicas | Irrelevant for correctness: timestamps and comparisons come from the database. Device timestamps in `gate_events` are treated as device-reported and stored alongside server `occurred_at`/`received_at` |
| Reservation expiry | `expires_at` stored as absolute `timestamptz`; entry checks `now() < expires_at` under lock. Sweeper runs every 15–30 s, claims due holds with `FOR UPDATE SKIP LOCKED` (`WHERE status IN ('HELD','CONFIRMED') AND expires_at < now()`), marks `EXPIRED`, and optionally appends `ReservationExpired` outbox events. The exclusion constraint only indexes `HELD`/`CONFIRMED`, so a hold stops blocking as soon as status changes; expired-but-not-yet-swept holds are still rejected at entry by the `now()` check (never falsely honoured) |
| Early arrival | Entry with a reservation is accepted from `starts_at − earlyWindow` (default 15 min); the hold still protects until `expires_at` |
| Lost/duplicate gate events | Gate events are deduped on `(gate_id, device_event_id)` where available; delayed events are stored with both device and server timestamps and never used to price a session (pricing uses session `entry_at`/`exit_at`) |
| DST / timezones | Billing day boundaries use the lot's IANA timezone at the session's instants; durations are elapsed UTC seconds |

## 12.9 Database Error Handling and Retry Policy

| SQLSTATE / condition | Meaning | Handling |
|----------------------|---------|----------|
| `23505` unique_violation on `uq_sessions_open_slot` | Lost race for slot at commit | Roll back; map to `409 SLOT_CONTENTION` (retry) — should be unreachable after locking; counts as an invariant-defence metric |
| `23505` on `uq_sessions_open_vehicle` | Vehicle already has open session | `409 VEHICLE_ALREADY_INSIDE` |
| `23505` on `uq_payments_one_captured` | Concurrent capture | Treat as idempotent conflict; return existing captured payment; queue refund for extra PSP charge |
| `23505` on idempotency keys / payment idempotency key | Duplicate claim | Re-read row; replay or `IDEMPOTENCY_IN_PROGRESS`/`MISMATCH` |
| `23P01` exclusion_violation (reservations) | Overlapping hold | `409 SLOT_UNAVAILABLE` (or one re-selection attempt when slot not explicitly requested) |
| `40P01` deadlock_detected | Residual deadlock | Retry whole transaction up to 3 times with jittered backoff; alert if rate rises |
| `40001` serialization_failure | If `REPEATABLE READ`/`SERIALIZABLE` is used for a specific job | Retry same as deadlock |
| `55P03` lock_not_available (`NOWAIT`/`lock_timeout`) | Row locked beyond tolerance | Candidate locking uses `SKIP LOCKED`, not this; for specific-row waits map to `409 SLOT_CONTENTION`/`503` with `Retry-After` |
| `57014` query_canceled (statement_timeout) | Query too slow | Abort transaction; `503` with `Retry-After`; investigate missing index or load |
| Connection errors / failover | Primary unavailable | Fail fast after connect timeout; `503 SERVICE_UNAVAILABLE` with `Retry-After`; clients retry with same idempotency key |

Retries are always **outside** the failed transaction (new transaction with same idempotency key), have a hard cap, and are only applied to operations that are safe to repeat. Non-idempotent operations (none in the entry/exit path) are never auto-retried.

## 12.10 Concurrency Test Plan

Concurrency behaviour is verified against a real PostgreSQL 16 instance (Testcontainers or Docker Compose) — never against mocks. Tests use `Promise.allSettled` with separate connections and, where necessary, `pg_advisory_lock` test-only barriers or transaction delays to widen race windows.

| Test ID | Scenario | Setup and injection | Expected assertion |
|---------|----------|---------------------|--------------------|
| CT-01 | 50 concurrent entries, 1 free slot | Lot with one `AVAILABLE` CAR slot; 50 distinct vehicles/keys fired simultaneously | Exactly 1 × `201`, 49 × `409` (`NO_VACANCY` or `SLOT_CONTENTION`); exactly 1 session, 1 slot `OCCUPIED`, 1 `EntryConfirmed` outbox row |
| CT-02 | 50 concurrent entries, 25 free slots | 50 distinct vehicles, 25 compatible slots | Exactly 25 × `201`, 25 × `409`; 25 distinct occupied slots; zero duplicates |
| CT-03 | Same idempotency key × 10 concurrent | Identical entry request replayed concurrently | All responses either identical `201` (one with `Idempotent-Replayed: false`, rest `true`) or `409 IDEMPOTENCY_IN_PROGRESS`; server ends with exactly 1 session/outbox row |
| CT-04 | Idempotency key mismatch | Same key, two different plates concurrently / sequentially | One `201`; the mismatching request `422 IDEMPOTENCY_MISMATCH`; no second session |
| CT-05 | Same vehicle, two gates, different keys | Concurrent entries same plate | Exactly 1 × `201`; other `409 VEHICLE_ALREADY_INSIDE`; exactly 1 open session |
| CT-06 | Reservation vs drive-in | Hold on slot X; 20 drive-in entries with other slots full | Drive-ins never receive X; they get `NO_VACANCY`/`SLOT_CONTENTION`; reserved entry succeeds with X |
| CT-07 | Overlapping reservations | 20 concurrent reservation creates for same slot, overlapping windows | Exactly 1 × `201`; 19 × `409 SLOT_UNAVAILABLE`; no overlapping active holds in DB |
| CT-08 | Reservation expiry vs entry | Expire hold at T; fire sweeper and entry at T+ | Entry either succeeds (`201`, hold `FULFILLED`) or fails `410 HOLD_EXPIRED`; never a session with an `EXPIRED` hold; no stuck `HELD` |
| CT-09 | Double payment, different keys | Two payments for same ticket fired together, PSP stub delays 100 ms | One payment `CAPTURED`; for the other PSP charge a void/refund is recorded; session `PAYMENT_PENDING`; single receipt; `uq_payments_one_captured` holds |
| CT-10 | Same payment key × 10 | Same payment request concurrently | One PSP call (PSP stub counts requests by idempotency key), identical `201` or `409 IDEMPOTENCY_IN_PROGRESS`; one payment row, one capture |
| CT-11 | PSP webhook duplicate | Same signed event delivered 5× concurrently | One capture/receipt; all `200`; no duplicate outbox events |
| CT-12 | Payment capture vs exit | Exit request fired while capture transaction is delayed after slot lock | Exit either waits then succeeds (`200`) if capture committed first, or returns `409 PAYMENT_REQUIRED` if it ran first; never `CLOSED` without captured payment; never `PAYMENT_PENDING` with zero captured payments |
| CT-13 | Double exit, different keys | 20 concurrent `POST /v1/exits` with distinct keys on `PAYMENT_PENDING` session | Exactly 1 × `200` with close; 19 × `409 SESSION_ALREADY_CLOSED`; slot `AVAILABLE` once, 1 `ExitConfirmed` outbox row |
| CT-14 | Double exit, same key | 10 concurrent exits, same key | One executes; rest replay `200` (`Idempotent-Replayed: true`) or `409 IDEMPOTENCY_IN_PROGRESS`; one outbox row |
| CT-15 | Entry into slot freed by exit | Slot X is only free slot; exit closes X concurrently with entry | Entry either gets `SLOT_CONTENTION`/`NO_VACANCY` (retry succeeds) or succeeds after exit commits; never two open sessions; deadlock/lock wait counters clean |
| CT-16 | Admin block vs entry | Block slot X while entry attempts to lock X (forced interleaving) | Either entry gets X then block fails `409 SLOT_OCCUPIED`, or block wins and entry skips X (allocates another or 409) |
| CT-17 | Mixed deadlock stress | 500 concurrent random ops (entry, payment, exit, reservation, block, tariff activation) on small lot | Zero invariant violations; all deadlock retries eventually succeed or return mapped 409/503; deadlock rate below threshold |
| CT-18 | Outbox relay multi-worker | 4 relay workers, 1,000 outbox rows, random crashes (abort mid-batch) | Every event published at least once; no row stuck `PENDING`; consumers observe duplicates only (handled by dedupe); lag converges to < 5 s |
| CT-19 | Crash after commit before response | Kill API process after DB commit, before HTTP response; client retries same key | Retry replays stored `201`; one session and one outbox row |
| CT-20 | Tariff activation during entry | Activate v3 concurrently with 100 entries | Every session snapshot is internally consistent (all rules from one version); sessions entered before/after use v2/v3 respectively; later quotes unaffected by switch |
| CT-21 | Idempotency purge vs retry | Purge job and requests with aged keys | No errors; expired keys treated as new (contract); no duplicate sessions due to business unique keys |
| CT-22 | Load test (k6) | 50 req/s sustained entry/exit mix, 1 h | p95 entry ≤ 400 ms, p99 ≤ 800 ms; no double allocations; outbox lag p95 ≤ 5 s; DB connection pool saturation handled with 503 backpressure not timeouts cascade |

Each CT test runs in CI on every pull request touching domain/SQL code; CT-17 and CT-22 run nightly or pre-release.

## 12.11 Observability and Alerts for Concurrency

| Signal | Type | Threshold / alert |
|--------|------|-------------------|
| `allocation_attempts` histogram + exhausted counter | Metric | Exhausted ratio > 2% for 5 min (contention rising) |
| `slot_contention_total`, `no_vacancy_total` | Counter | Per-lot anomaly vs same hour last week |
| `db_deadlock_total` | Counter | Any sustained > 0.1/min pages; single digits investigated weekly |
| `db_lock_wait_seconds` histogram | Metric | p99 > 500 ms for 5 min |
| `idempotency_replayed_total`, `idempotency_mismatch_total`, `idempotency_in_progress_total` | Counter | Client bug detection; mismatch spike > 10/min |
| `outbox_pending_rows`, `outbox_oldest_pending_age_seconds` | Gauge | Oldest > 30 s pages; > 5 s warns |
| `outbox_failed_total` | Counter | Any increment pages |
| `gate_open_unacked_total`, `gate_open_latency_seconds` | Counter/Histogram | Unacked > 60 s alerts attendant console + on-call |
| `payment_capture_conflicts_total` | Counter | Spikes indicate client double-submit behaviour; auto-refund job backlog alert |
| `uq_sessions_open_slot_violation_total` | Counter | Any occurrence is an invariant breach signal (should be 0) and pages immediately |
| HTTP `5xx` rate, p95 latency per endpoint | Metric | Error budget burn alerts |

Structured logs include `correlationId`, `requestId`, `ticketCode`, `paymentId`, `slotId`, `idempotencyKeyHash` (never the raw key or plate), `eventId`, and `commandId`, enabling end-to-end reconstruction of any race from logs, traces, and table audit.

## 12.12 Operational Playbook for Stuck States

| Situation | Detection | Safe manual action |
|-----------|-----------|--------------------|
| Session stuck `ACTIVE` after successful PSP charge (capture failed) | Reconciliation report daily/hourly; PSP settlement unmatched | Re-run capture transaction with original PSP reference after verifying not already captured; idempotent thanks to payment guards |
| Session `PAYMENT_PENDING` but driver never exited | Age > `PAYMENT_PENDING_GRACE` (30 min) | Attendant verifies lane/camera; either close session if vehicle confirmed gone (with audit) or refund + reopen `ACTIVE` if still parked |
| Outbox `FAILED` rows | Alert on `outbox_failed_total` | Inspect error, fix transport/device, requeue (`status='PENDING', attempts=0, available_at=now()`) — consumers dedupe, so replay is safe |
| Slot `OCCUPIED` with `current_session_id` pointing to closed/missing session | Nightly consistency job | Job repairs slot from open session truth (`release()` or re-link) and emits audit event; never during active allocation without row lock |
| Suspicious double payment for same session | `uq_payments_one_captured` keeps only one captured; extra PSP charge exists | Automatic void/refund queue; Finance verifies refund settled; receipts unchanged |
| Gate does not open after command | Attendant console exception | Retry command (same `commandId`), then force-open with mandatory reason; audit recorded and gate event reconciled |
