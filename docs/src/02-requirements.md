# 2. Functional and Non-Functional Requirements

## 2.1 Actors and External Systems

| Actor / system | Type | Responsibilities in the system |
|----------------|------|--------------------------------|
| **Driver** | Human (primary) | Enters and exits the facility, optionally reserves a slot in advance, requests a fee quote, pays for parking, and requests help when a ticket is lost. Interacts through the kiosk, mobile app, or QR code. |
| **Parking Attendant** | Human (staff) | Handles gate exceptions and lost-ticket verification, reprints replacement tickets, blocks or releases slots manually, and force-opens a barrier when needed. |
| **Facility Manager** | Human (staff) | Configures tariffs and slot inventory, monitors occupancy and zone health, and views operational dashboards. |
| **Finance Admin** | Human (staff) | Reconciles PSP settlements against captured payments, generates revenue and GST reports, and processes approved refunds. |
| **Payment Gateway (PSP)** | External system | Authorises and captures card, UPI, and net-banking payments; sends signed webhooks for asynchronous outcomes; provides settlement files for reconciliation. |
| **Gate Device** | External system (edge) | ANPR camera, ticket kiosk, and barrier controller at entry/exit lanes. Sends plate and gate events; receives idempotent `open` commands; acknowledges barrier state. |
| **Notification Provider** | External system | Delivers SMS, email, and push notifications (tickets, receipts, reservation reminders). |
| **Identity Provider** | External system | Issues OIDC/OAuth 2.0 tokens for staff, drivers, devices, and partner clients. |
| **ERP / Accounting** | External system | Receives daily revenue journals and GST summaries exported by the Finance module. |

## 2.2 Functional Requirements

Priority uses MoSCoW: **M** = must for Phase 2, **S** = should, **C** = could. Every requirement is traceable to a use case (Section 3), API endpoint (Section 8) or algorithm (Sections 9–10).

### Entry, ticket, and allocation

| ID | Requirement | Priority | Trace |
|----|-------------|----------|-------|
| FR-01 | The system shall register a vehicle entry given a normalised plate number, entry gate, and optional reservation code, and shall return a unique `ticketCode`, allocated `slotCode`, and entry timestamp. | M | UC-01, UC-06, UC-07, UC-08 |
| FR-02 | The system shall accept `vehicleType` (`CAR`, `MOTORCYCLE`, `LARGE`) and `powerType` (`ICE`, `ELECTRIC`); if omitted, it shall default to `CAR`/`ICE` and record the declared values. | M | UC-06 |
| FR-03 | The system shall allocate only a **compatible** slot: `MOTORCYCLE → MOTORCYCLE`, `LARGE → LARGE`, `CAR + ICE → CAR`, `CAR + ELECTRIC → EV (preferred) or CAR`. | M | UC-07, §9 |
| FR-04 | Slot allocation shall be race-free: under any number of concurrent entry requests, at most one active session may reference a slot at a time. | M | §9, §12 |
| FR-05 | When no compatible slot is available, the API shall return `409 NO_VACANCY`, leave the barrier closed, and write no session or slot change. | M | UC-01, §8 |
| FR-06 | Entry requests shall require an `Idempotency-Key`; replaying the same key with the same payload shall return the original response without allocating a second slot or issuing a second ticket. | M | §8, §12 |
| FR-07 | A vehicle with an existing `ACTIVE` or `PAYMENT_PENDING` session shall not be admitted again; the request shall fail with `409 VEHICLE_ALREADY_INSIDE`. | M | UC-06 |
| FR-08 | The system shall expose a ticket lookup (`GET /v1/tickets/{ticketCode}`) returning session state, slot, entry time, tariff snapshot reference, and amount status. | M | UC-08 |
| FR-09 | Entry shall record the applicable tariff snapshot on the session, immutable for the session lifetime. | M | FR-30, §10 |

### Reservations

| ID | Requirement | Priority | Trace |
|----|-------------|----------|-------|
| FR-10 | A driver shall be able to create a reservation for a slot type or a specific slot for a time window `[startsAt, expiresAt)` with a bounded hold period (default 15 minutes from `startsAt`). | M | UC-02 |
| FR-11 | Overlapping `HELD`/`CONFIRMED` reservations for the same slot shall be rejected with `409 SLOT_UNAVAILABLE`, enforced by a database exclusion constraint. | M | §7, §12 |
| FR-12 | A reservation shall be `HELD` until the vehicle enters (then `FULFILLED`), is cancelled (`CANCELLED`), or expires (`EXPIRED` via a sweeper job). | M | UC-02, §12 |
| FR-13 | Entry with a valid reservation code shall use the reserved slot without running the drive-in scoring path; an invalid or expired code shall return `422 RESERVATION_INVALID` or `410 HOLD_EXPIRED`. | M | UC-01, §9 |

### Exit, fee, and payment

| ID | Requirement | Priority | Trace |
|----|-------------|----------|-------|
| FR-14 | The system shall quote the parking fee for a ticket at a requested time (`GET /v1/tickets/{ticketCode}/quote`) with a full, reproducible breakdown. | M | UC-09, §10 |
| FR-15 | Fees shall be computed from the session's tariff snapshot using block rounding, a grace period, minimum charge, per-day caps, surcharges, and the configured GST rate, with all amounts in integer paise. | M | UC-09, §10 |
| FR-16 | The system shall accept payment for a ticket through card, UPI, net banking, or cash (attendant terminal) and shall never charge twice for the same `Idempotency-Key`. | M | UC-03, UC-12, §8 |
| FR-17 | On successful capture, the system shall record the payment, receipt, and `exit_at` cut-off, mark the session `PAYMENT_PENDING`, and emit a `PaymentCaptured` event. | M | §11, §12 |
| FR-18 | Exit confirmation (`POST /v1/exits`) shall verify that payment is captured, close the session, release the slot to `AVAILABLE`, and emit `ExitConfirmed` for barrier release. | M | UC-04, UC-10, UC-13 |
| FR-19 | Unpaid sessions shall not be allowed to exit: the API shall respond `409 PAYMENT_REQUIRED` with the current quote. A paid session shall not be charged again. | M | UC-04 |
| FR-20 | Payment failures shall leave the session `ACTIVE` and the slot occupied; the driver may retry with a new attempt or the same idempotency key. | M | §11 |
| FR-21 | A replacement (duplicate) ticket shall be printable by an attendant for the same `ticketCode`; an explicit `lost-ticket` settlement shall apply the flat lost-ticket charge instead of time charges. | M | UC-05, UC-11, §10 |
| FR-22 | The system shall reconcile captured payments against PSP settlement reports and expose unmatched or mismatched items to Finance Admin. | S | UC-17 |
| FR-23 | Receipts shall carry the legal entity, GSTIN placeholder, receipt number, tax breakdown, payment method, and masked PSP reference, and shall be retrievable as PDF. | M | UC-03 |

### Tariffs, operations, and reporting

| ID | Requirement | Priority | Trace |
|----|-------------|----------|-------|
| FR-24 | Facility Managers shall create tariffs in `DRAFT`, validate rules (unique slot type + day type + non-overlapping windows, positive prices, block sizes 5–1440 minutes), then `ACTIVATE` or `RETIRE` them. | M | UC-15, §8 |
| FR-25 | Tariff changes shall never alter the fee of a session already in flight; new entries receive a snapshot of the active tariff. | M | §10 |
| FR-26 | Staff shall view live occupancy by lot, floor, zone, and slot status, refreshed within 5 seconds of a state change. | M | UC-14 |
| FR-27 | Managers and attendants shall set a slot to `BLOCKED` or `OUT_OF_SERVICE` (with reason) and return it to `AVAILABLE` once released; occupied slots cannot be blocked until the session ends. | M | UC-16 |
| FR-28 | The system shall handle gate exceptions (barrier not opening/closing, loop-detector mismatch, unreadable ticket) through attendant-assisted commands and an audit trail. | M | UC-18, UC-13 |
| FR-29 | Finance Admin shall generate daily revenue, tax, payment-method, and zone-utilisation reports, exportable as CSV/JSON, and deliver daily journals to ERP. | S | UC-19, UC-17 |
| FR-30 | All domain events (entry, payment, exit, reservation expiry) shall be published reliably from the database transaction via an outbox; consumers dedupe by `eventId`. | M | §12 |

## 2.3 Use Case Summary

| ID | Use case | Primary actor | Priority | Included / extended by |
|----|----------|---------------|----------|------------------------|
| UC-01 | Enter Facility | Driver | M | includes UC-06, UC-07, UC-08 |
| UC-02 | Reserve Parking Slot | Driver | M | includes UC-07 |
| UC-03 | Pay Parking Fee | Driver | M | includes UC-09, UC-12 |
| UC-04 | Exit Facility | Driver | M | includes UC-03, UC-09, UC-10, UC-13 |
| UC-05 | Request Lost Ticket Assistance | Driver | M | includes UC-11 |
| UC-06 | Validate Vehicle | System | M | included by UC-01 |
| UC-07 | Allocate Parking Slot | System | M | included by UC-01, UC-02 |
| UC-08 | Issue Parking Ticket | System | M | included by UC-01 |
| UC-09 | Calculate Parking Fee | System | M | included by UC-03, UC-04 |
| UC-10 | Release Parking Slot | System | M | included by UC-04 |
| UC-11 | Issue Replacement Ticket | System | M | included by UC-05 |
| UC-12 | Process Payment | Payment Gateway | M | included by UC-03 |
| UC-13 | Open Barrier | Gate Device | M | included by UC-04; extended by UC-18 |
| UC-14 | View Occupancy Dashboard | Facility Manager | M | — |
| UC-15 | Configure Tariffs | Facility Manager | M | — |
| UC-16 | Manage Parking Slots | Facility Manager, Parking Attendant | M | — |
| UC-17 | Reconcile Payments | Finance Admin | S | — |
| UC-18 | Handle Gate Exception | Parking Attendant, Gate Device | M | extends UC-13 |
| UC-19 | Generate Reports | Finance Admin | S | — |

## 2.4 Non-Functional Requirements

### Performance and scalability

| ID | Requirement | Target | Verification |
|----|-------------|--------|--------------|
| NFR-01 | Entry endpoint latency | p95 ≤ 400 ms, p99 ≤ 800 ms at 50 req/s sustained | Load test (k6), OpenTelemetry histograms |
| NFR-02 | Fee quote latency | p95 ≤ 120 ms | Unit + load tests |
| NFR-03 | Payment capture (excluding PSP round-trip) | p95 ≤ 300 ms | Load test, PSP stub latency fixed at 250 ms |
| NFR-04 | Exit confirmation | p95 ≤ 350 ms | Load test |
| NFR-05 | Occupancy dashboard freshness | ≤ 5 s from commit | Projection lag metric |
| NFR-06 | Capacity | 200 lots, 100k slots, 1M sessions/day, 5-year retention of financial records | Capacity model, indexing review |
| NFR-07 | Outbox relay throughput | ≥ 500 events/s with ≤ 5 s p95 publish latency | Relay benchmark |
| NFR-08 | API statelessness | Any API replica can serve any request; no in-memory session affinity | Architecture review, rolling-restart test |

### Reliability and availability

| ID | Requirement | Target |
|----|-------------|--------|
| NFR-09 | API availability (monthly) | 99.9% (excluding planned maintenance) |
| NFR-10 | RPO / RTO for PostgreSQL | RPO ≤ 1 min (streaming WAL), RTO ≤ 15 min |
| NFR-11 | No double allocation, double charge, or lost committed event | Proven by constraints and concurrency tests (§12.11) |
| NFR-12 | Crash safety | A crash at any point of a request results in either full commit or full rollback; outbox events survive and are retried |
| NFR-13 | Degraded operation | If PSP or gate is slow, unrelated endpoints remain within latency SLOs (bulkheads, timeouts) |

### Security and privacy

| ID | Requirement |
|----|-------------|
| NFR-14 | All external traffic uses TLS 1.2+ (TLS 1.3 preferred); HSTS enabled at the edge. |
| NFR-15 | Authentication via OIDC/OAuth 2.0 bearer tokens (JWT, 15-minute access tokens). Roles: `DRIVER`, `ATTENDANT`, `MANAGER`, `FINANCE`, `DEVICE`, `PSP_WEBHOOK`, `ADMIN`. |
| NFR-16 | Authorisation is enforced server-side per endpoint and per lot scope; staff tokens carry `lotIds` claims. |
| NFR-17 | No raw card data, CVV, or UPI PIN ever reaches the system. PSP references are stored; only masked PAN (last 4) may be stored. |
| NFR-18 | Plate numbers are personal data: access is role-restricted; logs redact plates except for the last 4 characters where possible; audit trail records staff access to lost-ticket flows. |
| NFR-19 | PSP webhooks are verified with HMAC-SHA256 signatures and timestamp tolerance (±5 min); device commands require mTLS or signed JWTs with device scope. |
| NFR-20 | Secrets live in a secrets manager; no credentials in source. Rate limiting per token and per device at the gateway and API. |
| NFR-21 | Audit logs are append-only and retained for at least 1 year; financial records for 8 years to satisfy tax requirements. |

### Observability, maintainability, and compliance

| ID | Requirement |
|----|-------------|
| NFR-22 | Structured JSON logs with `requestId`, `traceId`, `lotId`, `ticketCode`/`paymentId` (where applicable); no secrets or full plates. |
| NFR-23 | OpenTelemetry traces across HTTP handlers, SQL queries, PSP calls, and outbox relay; RED metrics per endpoint and per module. |
| NFR-24 | Health endpoints `/health/live` (process) and `/health/ready` (DB + migrations current); alerts on error rate, p95 latency, outbox lag, lock wait, no-vacancy spikes. |
| NFR-25 | TypeScript strict mode, Zod-validated boundaries, ≥ 85% line coverage on domain modules, contract tests against `openapi.yaml`. |
| NFR-26 | Forward-only, reversible database migrations; zero-downtime deploys (expand/contract pattern) for schema changes. |
| NFR-27 | GST-compliant receipts: taxable value, CGST/SGST split (9% + 9% for intra-state) derived from the 18% total, tax rate, invoice/receipt number, timestamp, currency INR. |
| NFR-28 | Accessibility of driver-facing web/kiosk screens (WCAG 2.1 AA) is a frontend requirement; APIs return clear, localisable error codes and messages. |
| NFR-29 | All timestamps in API responses are ISO 8601 with offset (`+05:30`) or `Z`; clients must not perform fee arithmetic. |

## 2.5 Constraints and Dependencies

- **C1 — Technology:** Phase 2 backend uses Node.js 22 LTS, TypeScript 5, Express 5, PostgreSQL 16 accessed through the `pg` driver with explicit SQL for locking-sensitive paths, Zod for validation, and Vitest/Supertest/Testcontainers for tests.
- **C2 — External dependencies:** PSP sandbox and production accounts, gate-controller HTTP/MQTT contract, SMS/email provider, OIDC identity provider.
- **C3 — Physical site:** Barrier controllers must fail closed when communication is lost; attendants have a mechanical override (recorded as a manual gate event when connectivity resumes).
- **C4 — Deployment:** Containers on a managed Kubernetes/ECS platform; managed PostgreSQL with synchronous or asynchronous streaming replica; Redis optional for caching/rate limits only.
- **C5 — Documentation:** diagrams are draw.io sources rendered to SVG at build time; the PDF and `docs/api/openapi.yaml` must be regenerated whenever sources change.

## 2.6 Acceptance Criteria (Representative)

1. **Race-free allocation:** Given a lot with exactly one free compatible slot, when 50 entry requests arrive concurrently with distinct idempotency keys, then exactly one returns `201 Created`, the other 49 return `409 NO_VACANCY` or `409 SLOT_CONTENTION`, and the slot has exactly one `ACTIVE` session.
2. **Idempotent entry:** Given a successful entry with key `K`, when the identical request is retried with key `K`, then the same `201 Created` body (same `ticketCode`, same `slotCode`) is returned, no new session exists, and the response carries `Idempotent-Replayed: true`.
3. **Idempotency misuse:** Given key `K` was used with payload A, when a request with key `K` and payload B arrives, then the API returns `422 IDEMPOTENCY_MISMATCH` and performs no state change.
4. **Compatibility and scoring:** For an electric car entering a lot whose nearest cabin contains only `CAR` and `EV` slots, the allocated slot is the highest-scoring compatible slot per Section 9.4; an ICE car is never allocated an `EV`-only slot when no `CAR` slot exists (it receives `409 NO_VACANCY`).
5. **Fee transparency:** Given a session entered at 10:00 and exited at 11:10 on a `CAR` slot under tariff STD-2026, when the driver requests a quote, then the response equals taxable `8000`, tax `1440`, total `9440` paise (`₹94.40`), with two 60-minute blocks itemised.
6. **Snapshot immutability:** Given a session started under tariff version 2, when an administrator activates tariff version 3 with different prices, then the session's quote at exit still uses version 2.
7. **Payment idempotency:** Given a captured payment for key `K`, when the payment request is retried with key `K`, then the stored `201` body is returned and the PSP is not called again.
8. **Exit consistency:** Given a paid (`PAYMENT_PENDING`) session, when two exit requests arrive concurrently with different keys, then exactly one transaction closes the session and releases the slot; the other observes `CLOSED` and returns `200` with the stored exit result only if it is the same idempotency key, otherwise `409 SESSION_ALREADY_CLOSED`.
9. **Unpaid exit:** Given an `ACTIVE` session, when `POST /v1/exits` is called, then the API returns `409 PAYMENT_REQUIRED` including the current quote, and the barrier is not commanded to open.
10. **Deadlock freedom:** Under a mixed workload of entries, payments, exits, and reservation expiries, no transaction fails with a deadlock beyond the configured retry budget, and injected deadlocks are retried successfully (Section 12.9).
