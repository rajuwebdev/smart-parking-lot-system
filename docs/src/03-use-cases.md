# 3. Use Case Diagram

## 3.1 Actors and System Boundary

The system boundary encloses the behaviour owned by the Smart Parking Lot System. Human actors (**Driver**, **Parking Attendant**, **Facility Manager**, **Finance Admin**) and external systems (**Payment Gateway**, **Gate Device**) interact with 19 use cases. External systems are modelled as actors rather than as internal components because they are outside the trust boundary and may fail independently.

| Actor | Use cases | Interaction channel |
|-------|-----------|---------------------|
| Driver | UC-01, UC-02, UC-03, UC-04, UC-05 | Mobile app, entry kiosk, QR code, exit kiosk |
| Parking Attendant | UC-16, UC-18 | Attendant console (reconciliation of gate events, lost tickets, slot overrides) |
| Facility Manager | UC-14, UC-15, UC-16 | Operations dashboard, tariff and inventory administration |
| Finance Admin | UC-17, UC-19 | Finance console, PSP settlement import, report exports |
| Payment Gateway | UC-12 | PSP REST API and signed webhooks |
| Gate Device | UC-13, UC-18 | ANPR camera, ticket kiosk, barrier controller (HTTPS/MQTT) |

Relationships in the diagram follow UML 2.5: a solid line is an actor–use case association, a dashed arrow labelled «include» is mandatory included behaviour, and a dashed arrow labelled «extend» is optional extension behaviour. `UC-18 Handle Gate Exception` extends `UC-13 Open Barrier` because the exception handler is invoked only when normal barrier opening fails or needs manual override.

## 3.2 Use Case Diagram

[[figure:01-use-case|Figure 3.1 — Use case diagram of the Smart Parking Lot System: four human actors, two external systems, and 19 use cases.|wide]]

## 3.3 Use Case Catalogue

| ID | Use case | Trigger | Successful outcome |
|----|----------|---------|--------------------|
| UC-01 | Enter Facility | Vehicle arrives at an entry lane (ANPR, kiosk, or reservation QR) | Active session, allocated slot, ticket issued, entry barrier opened |
| UC-02 | Reserve Parking Slot | Driver requests a hold from the app/web | Reservation `HELD` on a compatible slot for the requested window |
| UC-03 | Pay Parking Fee | Driver requests to settle an active session | Payment captured, receipt issued, session moves to `PAYMENT_PENDING` |
| UC-04 | Exit Facility | Vehicle (or paid driver) requests exit | Session `CLOSED`, slot released, exit barrier opened |
| UC-05 | Request Lost Ticket Assistance | Driver cannot present the ticket at exit | Identity/plate verified, flat lost-ticket charge applied, replacement ticket issued |
| UC-06 | Validate Vehicle | Included by UC-01 | Plate normalised, vehicle type/power type recorded, no duplicate active session |
| UC-07 | Allocate Parking Slot | Included by UC-01 (drive-in) and UC-02 | Compatible slot locked and marked allocated, or a structured no-vacancy error |
| UC-08 | Issue Parking Ticket | Included by UC-01 | Unique `ticketCode` (QR + human-readable code) returned to kiosk/app |
| UC-09 | Calculate Parking Fee | Included by UC-03 and UC-04 | Immutable, itemised `FeeQuote` in integer paise |
| UC-10 | Release Parking Slot | Included by UC-04 | Slot returns to `AVAILABLE`, `current_session_id` cleared, version incremented |
| UC-11 | Issue Replacement Ticket | Included by UC-05 | Duplicate ticket printed for the same `ticketCode`, marked REPLACEMENT |
| UC-12 | Process Payment | Included by UC-03; connects to Payment Gateway | Charge authorised/captured (or declined), PSP reference stored, webhook verified |
| UC-13 | Open Barrier | Included by UC-04; connects to Gate Device | Idempotent open command acknowledged; barrier opens and closes safely |
| UC-14 | View Occupancy Dashboard | Manager opens live dashboard | Current occupancy by lot/floor/zone within 5 seconds of commit |
| UC-15 | Configure Tariffs | Manager creates or edits pricing rules | Validated tariff becomes `ACTIVE`; previous tariff retired |
| UC-16 | Manage Parking Slots | Manager or attendant blocks/restores a slot | Slot status transitions `AVAILABLE ↔ BLOCKED ↔ OUT_OF_SERVICE` with audit note |
| UC-17 | Reconcile Payments | Finance imports PSP settlement file or runs reconciliation | Matched, missing, and mismatched payments identified and queued for action |
| UC-18 | Handle Gate Exception | Barrier command fails, loop detector mismatch, or unreadable ticket | Attendant resolves via retry, force-open, or manual override with audit trail |
| UC-19 | Generate Reports | Finance requests revenue/GST/utilisation report | Report generated and downloadable; daily journal delivered to ERP |

## 3.4 Key Narrative — UC-01 Enter Facility

**Primary actor:** Driver. **Supporting actors:** Gate Device, Outbox Relay worker. **Priority:** Must.
**Preconditions:** The lot is open; the entry gate device is registered and authenticated; PostgreSQL is reachable.
**Trigger:** A vehicle arrives at an entry lane; ANPR reads the plate or the driver scans a reservation QR code at the kiosk.
**Postconditions (success):** Exactly one `ACTIVE` session exists for the vehicle and slot; slot is `OCCUPIED` with `current_session_id` set; ticket code returned; `EntryConfirmed` committed to the outbox.

**Main success scenario**

1. The kiosk/gate client sends `POST /v1/entries` with `plateNumber`, `gateCode`, optional `vehicleType` and `powerType`, optional `reservationCode`, and an `Idempotency-Key` header.
2. Express middleware authenticates the device/client token, enforces role scope, and validates the body with Zod. The plate is normalised (trimmed, upper-cased, separators removed).
3. The idempotency guard claims the key scoped to the operation and hashes the canonical request body. If the key already has a completed response with the same hash, the stored response is replayed (step 8) with `Idempotent-Replayed: true`.
4. `EntryService` opens a transaction, verifies the gate is an `ENTRY` gate of an open lot, upserts the `vehicles` row by normalised plate, and rejects the request with `409 VEHICLE_ALREADY_INSIDE` if an `ACTIVE` or `PAYMENT_PENDING` session already exists for that vehicle.
5. If `reservationCode` is present, `EntryService` validates the hold (`HELD`, not expired, vehicle matches) and uses the reserved slot; allocation scoring is skipped. Otherwise `AllocationService` filters compatible `AVAILABLE` slots, scores and ranks them, and attempts to lock the best candidate with `SELECT … FOR UPDATE SKIP LOCKED`, retrying with the next candidate up to three times (Section 9).
6. In the same transaction, the slot is updated to `OCCUPIED` (`current_session_id`, `version = version + 1`), and a `parking_sessions` row is inserted with status `ACTIVE`, a new `ticketCode`, `entry_at = now()`, and the active tariff's immutable snapshot. An `EntryConfirmed` row is appended to `outbox_events`.
7. The idempotency record is completed with the `201` status and response body; the transaction commits.
8. The API returns `201 Created` with `ticketCode`, `slotCode`, `entryAt`, `gateCode`, and the slot's zone. The kiosk prints the QR ticket.
9. Asynchronously, the Outbox Relay publishes `EntryConfirmed`; the Gate Controller consumer sends an idempotent `open` command to the barrier device, records the acknowledgement in `gate_events`, and the barrier closes after the vehicle passes.

**Alternate and exception flows**

- **3a — Same key, different payload:** the guard returns `422 IDEMPOTENCY_MISMATCH` and performs no write.
- **3b — Concurrent duplicate request:** while the first request is in progress, a second with the same key waits briefly; if still in progress it receives `409 IDEMPOTENCY_IN_PROGRESS` with `Retry-After: 1`, and retries safely.
- **4a — Vehicle already inside:** `409 VEHICLE_ALREADY_INSIDE`; an attendant may resolve via UC-18 if ANPR misread the plate.
- **5a — No compatible slot or retries exhausted:** the transaction rolls back and returns `409 NO_VACANCY`; the barrier is never commanded to open.
- **5b — Reservation invalid or expired:** `422 RESERVATION_INVALID` or `410 HOLD_EXPIRED`; the driver may re-submit as a drive-in entry (without `reservationCode`).
- **6a — Database failure or serialisation error:** the transaction rolls back; the API returns a `5xx` Problem Details with `Retry-After`; the client retries with the same `Idempotency-Key`.
- **9a — Barrier fails to open:** the relay retries with exponential backoff; `gate_events` records the failure and the attendant is alerted (UC-18). The session remains valid because the vehicle is already recorded as entered.

## 3.5 Key Narrative — UC-04 Exit Facility

**Primary actor:** Driver. **Supporting actors:** Payment Gateway, Gate Device. **Priority:** Must.
**Preconditions:** The vehicle has a session in `ACTIVE` or `PAYMENT_PENDING`; the lot is open.
**Trigger:** The driver requests to leave: calculates the fee and pays in the app/kiosk, then drives to the exit lane (or pays directly at the exit kiosk).
**Postconditions (success):** Payment is `CAPTURED` and a receipt exists; session is `CLOSED` with `exit_at`; slot is `AVAILABLE`; `ExitConfirmed` is committed to the outbox; exit barrier opens.

**Main success scenario**

1. The client requests a quote with `GET /v1/tickets/{ticketCode}/quote`. `FeeCalculator` prices the stay against the session's `tariff_snapshot` at the requested time (default `now`) and returns the breakdown (Section 10).
2. The driver submits `POST /v1/payments` with `ticketCode`, `method`, `amountMinor`, and a new `Idempotency-Key`.
3. `ExitService` loads the session and recomputes the quote at the current time. If the session is already `CLOSED`, it returns `409 SESSION_ALREADY_CLOSED`; if it is already `PAYMENT_PENDING`, it returns the captured payment summary. If `amountMinor` differs from the fresh quote, it returns `409 QUOTE_CHANGED` with the new quote.
4. `PaymentService` inserts a `PENDING` payment row (the unique `idempotency_key` prevents duplicates) and calls the PSP's idempotent charge API **outside** any database row lock.
5. On authorisation, a short **capture transaction** locks the slot then the session in the canonical lock order, re-validates that the session is still `ACTIVE` (or already `PAYMENT_PENDING` by a concurrent request), marks the payment `CAPTURED`, stores the PSP reference, sets `exit_at = capturedAt` and `amount_minor = totalMinor`, moves the session to `PAYMENT_PENDING`, creates the receipt, appends `PaymentCaptured` to the outbox, and commits. `201 Created` returns the payment, receipt number, and `exitAt` billing cut-off.
6. At the exit lane, the gate client sends `POST /v1/exits` with `ticketCode`, `exitGateCode`, and an `Idempotency-Key`. `ExitService` locks the slot then the session, confirms the session is `PAYMENT_PENDING` with a `CAPTURED` payment, sets status `CLOSED`, releases the slot (`AVAILABLE`, clears `current_session_id`, increments `version`), appends `ExitConfirmed`, and commits. `200 OK` returns the exit summary.
7. The Outbox Relay publishes `ExitConfirmed`; the Gate Controller opens the exit barrier, records the acknowledgement, and the driver leaves.

**Alternate and exception flows**

- **2a — PSP declines or times out:** the payment is marked `FAILED`; the session stays `ACTIVE` and the slot `OCCUPIED`; the API returns `402 PAYMENT_DECLINED` (or `504 PSP_TIMEOUT`) with a retry hint. The driver may retry with a new payment attempt or the same idempotency key.
- **2b — Asynchronous method (UPI / net banking):** the API returns `202 Accepted` with `status: PENDING`; the PSP webhook `POST /v1/webhooks/payments/{provider}` is verified and runs the same capture transaction. `POST /v1/exits` before capture returns `409 PAYMENT_PENDING` with `Retry-After`.
- **6a — Unpaid session:** `POST /v1/exits` returns `409 PAYMENT_REQUIRED` including the current quote; the barrier stays closed.
- **6b — Duplicate / concurrent exit:** the same idempotency key replays the stored `200`; a different key against an already `CLOSED` session returns `409 SESSION_ALREADY_CLOSED` without side effects.
- **7a — Barrier fails:** the relay retries idempotently by `commandId`; an attendant can force-open via UC-13/UC-18 with an audited reason.

## 3.6 Secondary Flows — Lost Ticket and Gate Exceptions

**UC-05 Request Lost Ticket Assistance (with UC-11).** When a driver cannot present the ticket, the attendant searches active sessions by plate at the exit lane and calls `POST /v1/tickets/{ticketCode}/lost-ticket` with the plate for confirmation. The service marks `lost_ticket = true` (only while the session is `ACTIVE` and unpaid) and returns the flat lost-ticket quote (₹500 fee + ₹200 penalty, taxable ₹700, GST ₹126, total ₹826 for the reference tariff). The flat charge replaces time-based pricing. The system prints a replacement ticket (same `ticketCode`, watermark REPLACEMENT) and the driver pays via card or cash at the attendant terminal; the normal payment-capture and exit flow then continues. A plate mismatch returns `422 PLATE_MISMATCH`; an already-paid session returns the existing payment summary.

**UC-18 Handle Gate Exception.** Gate devices and the outbox relay raise `gate_events` when a barrier fails to open or close, a loop detector reports a vehicle where none is expected, or a ticket cannot be read. The attendant console lists open exceptions, allows retry of the last idempotent command, force-open/close with a mandatory reason code, or conversion of a failed read into a manual ANPR-assisted entry/exit. Every manual action writes an audit record with the attendant identity and is correlated to the ticket and gate event.

## 3.7 Traceability from Use Cases to Realisation

| Use case(s) | API endpoints | Algorithm / diagram | Sequence |
|-------------|---------------|---------------------|----------|
| UC-01, UC-06, UC-07, UC-08 | `POST /v1/entries`, `GET /v1/tickets/{ticketCode}` | Figure 9.1, Section 9 | Figure 11.1 |
| UC-02 | `POST /v1/reservations`, `POST /v1/reservations/{id}/cancel` | Section 9.6, Section 12.5 | — |
| UC-03, UC-09, UC-12 | `GET /v1/tickets/{ticketCode}/quote`, `POST /v1/payments` | Figure 10.1, Section 10 | Figure 11.2 (phase 1) |
| UC-04, UC-10, UC-13 | `POST /v1/exits` | Sections 9, 10 | Figure 11.2 (phase 2) |
| UC-05, UC-11 | `POST /v1/tickets/{ticketCode}/lost-ticket` | Section 10.3 (lost-ticket override) | Section 11.3 |
| UC-14, UC-15, UC-16 | `GET /v1/occupancy`, `/v1/admin/tariffs*` | Sections 7, 8.5 | — |
| UC-17, UC-19 | Reconciliation jobs, report exports | Section 12.7 | — |
| UC-18 | Gate command channel, attendant console | Section 12.8 | Figure 11.1, Figure 11.2 |
