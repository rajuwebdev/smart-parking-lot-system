# 13. Appendices

## Appendix A — Design Decision Log

| ID | Decision | Alternatives considered | Rationale | Consequences |
|----|----------|-------------------------|-----------|--------------|
| D-01 | **Modular monolith** (single codebase, API process + worker process) with strict module boundaries and outbox events | Microservices per bounded context; serverless functions per endpoint | Entry, allocation, session, tariff snapshot, and outbox must commit in one ACID transaction; team size and ≤ 50 req/s target do not justify distributed transactions | One deployable and one primary database; module seams and events allow later extraction (Section 4.3, 4.8) |
| D-02 | **PostgreSQL 16 as the sole correctness arbiter**, accessed via `pg` and explicit SQL | ORM (Prisma/TypeORM); Redis/Redlock distributed locks; application mutexes | `FOR UPDATE SKIP LOCKED`, partial unique indexes, GiST exclusion constraints, and guarded updates directly encode invariants; raw SQL keeps lock behaviour visible and reviewable | More SQL to maintain and test; database-specific migrations; no hidden magic |
| D-03 | **Money as integer minor units** (`bigint` paise), tax once with half-up rounding | Floating point / decimal.js everywhere; storing rupees as numeric | Eliminates floating-point drift and ambiguity; integer math is portable and auditable; formatting only at the edge | Every amount API field is integer + currency; clients must not convert with floats |
| D-04 | **Tariff snapshot as JSONB on `parking_sessions`** captured at entry | Foreign-key lookup to live tariff at exit; versioned tariff tables joined at billing | Billing must be stable for in-flight sessions and reproducible years later even if configuration changes or rules are archived | Slight data duplication per session; snapshot schema versioned (`v: 1`); tariff edits never touch in-flight sessions |
| D-05 | **Two-phase exit**: `POST /v1/payments` freezes billing and marks `PAYMENT_PENDING`; `POST /v1/exits` closes and frees the slot | Single `POST /exit` that charges and opens the barrier; releasing slot on payment | Drivers can pay before reaching the lane; PSP latency is isolated from the exit-lane critical path; paying must stop the billing clock but must not free a physically occupied slot | Extra API call and state; `PAYMENT_PENDING` sessions need stale-payment handling |
| D-06 | **Session statuses** `ACTIVE`, `PAYMENT_PENDING`, `CLOSED`, `EXCEPTION` (no `CANCELLED`) | Treating cancelled reservations as sessions; `VOIDED` state | Sessions represent real vehicles that entered; once entered they end by exit or manual exception; reservations have their own lifecycle | Every session ends `CLOSED` or `EXCEPTION`; void scenarios are handled by `EXCEPTION` with audit |
| D-07 | **Reservation statuses** `HELD`, `CONFIRMED`, `EXPIRED`, `CANCELLED`, `FULFILLED` | `ACTIVE`/`USED`; hard-deleting reservations | Distinct physical meanings; partial GiST index references only `HELD`/`CONFIRMED`; historical states preserved | Reservation rows accumulate (retention policy needed) |
| D-08 | **Reservations hold via exclusion constraint, not slot status**; slots remain `AVAILABLE` until occupied | Marking reserved slots `RESERVED` | Keeps slot status machine simple (one open session per slot), avoids a sweeper that must restore slot status, and lets drive-ins use a slot outside the hold window | Candidate query must exclude active/imminent holds; drive-in vs held-slot race still serialises on slot row |
| D-09 | **`SELECT … FOR UPDATE SKIP LOCKED` with 3 lock attempts** and fast-fail `409 SLOT_CONTENTION` | Blocking `FOR UPDATE` queue; Redis lock; retry loop until success | Non-blocking, deadlock-free contention handling; bounded tail latency; fail-fast is retryable and safe with idempotency | Some requests fail under extreme contention and rely on client retry; `SLOT_CONTENTION` added to error catalogue |
| D-10 | **Database-backed idempotency store** with claims completed in the business transaction | Client-side dedupe only; Redis `SETNX` keys | Must survive crashes and multiple replicas; response and effect must commit atomically; durable replay after failover | Extra table and write per mutating request; TTL purge job |
| D-11 | **PSP called outside database locks**, with durable `PENDING` payment and idempotent PSP keys | Holding session lock during PSP call; charge-then-insert | Holding locks across 250 ms–8 s external calls collapses throughput and risks deadlocks; durable attempt enables reconciliation after crashes | Concurrent payments for one session are possible; the loser's PSP charge is auto-voided/refunded and only one `CAPTURED` row is allowed |
| D-12 | **Two distinct idempotency verdicts**: `IDEMPOTENCY_IN_PROGRESS` (409, retry) and `IDEMPOTENCY_MISMATCH` (422, bug) | Single generic 409 | Clients need to distinguish transient overlap from a programming error; retry behaviour differs | Error catalogue and SDKs must handle both codes |
| D-13 | **Error format RFC 9457 Problem Details** with stable `code` + `meta` | Custom `{error: {...}}` envelope | Standard, extensible, tooling-friendly; `code` supports machine handling; `meta.quote` carries fresh quotes for `QUOTE_CHANGED`/`PAYMENT_REQUIRED` | Content type `application/problem+json`; clients must read `code`, not parse `detail` |
| D-14 | **Local calendar days in lot timezone** for caps, day types, and rule windows; per-segment rounding | Rolling 24-hour periods from entry; rounding per day | Tariff windows and day types are expressed in local wall-clock terms; caps naturally reset at midnight; matches customer expectation and published tariffs | Stays crossing midnight split into two segments/days; disclosed in tariff preview; DST-safe via IANA tz |
| D-15 | **Grace period is whole-stay, all-or-nothing, inclusive ≤ 15 min**; minimum charge not applied when in grace | Deducting grace minutes from billable time; per-day grace | Simple, predictable customer promise; avoids free-ride exploitation (per-day grace would make multi-day stays partially free) | A stay just over grace pays from entry; boundary defined at second precision |
| D-16 | **Daily cap applies to time charges only; surcharges added after cap; minimum applied after caps and surcharges** | Cap on all-in total; minimum before cap | Cap protects against runaway time charges while EV charging cost and minimum revenue remain real; ordering is fixed and documented with worked examples | More line items (cap adjustment, surcharge, minimum adjustment) but fully transparent |
| D-17 | **Lost-ticket flat charge replaces time-based pricing** (₹500 fee + ₹200 penalty, taxable ₹700) and precedes grace | Adding penalty on top of time charges; charging normal time + fee | Deters ticket loss, removes disputes about stay duration when ticket is lost, simple to explain and audit | Driver can revert before payment if ticket is found (audited); after capture final |
| D-18 | **EV allocation preference by fit tier** (EV slot tier 0, CAR slot tier 1 for electric cars; ICE cars never in EV slots) with tier weight dominating all other terms | Pure distance scoring; allowing ICE cars in EV slots | Protects EV charging infrastructure and driver expectation while still using spare capacity; deterministic and testable | Weight magnitudes must respect bounds (documented in §5.5, §9.6) |
| D-19 | **Lost-ticket and tariff snapshot rules stored in the snapshot**, not live config | Reading constants at exit | In-flight consistency; changing lost-ticket fees or holiday calendars never reprices a stay already started | Snapshot schema must include holiday list and lost-ticket constants (`v: 1`) |
| D-20 | **Transactional outbox + polling relay with `SKIP LOCKED`**; gate commands carry deterministic `commandId` and retry until device ACK | Direct publish after commit; DB triggers calling HTTP; LISTEN/NOTIFY | Guarantees state + event atomicity and crash recovery; relay scales horizontally; gate retries are safe because the device dedupes | At-least-once delivery requires consumer dedupe; relay lag is a monitored SLO |
| D-21 | **Occupancy projection and Redis are never authoritative** | Using projection for allocation candidates | Projection lag must never cause double allocation or false no-vacancy; allocation reads `parking_slots` directly | Projection is eventually consistent (≤ 5 s target); Redis failure degrades latency only |
| D-22 | **Balanced-lock order `slots → sessions → payments`** for all multi-row transactions, with bounded retries on residual deadlocks | Relying on PostgreSQL deadlock detection only | Deterministic order eliminates the known entry/payment/exit cycle; retries cover residual cases | Code review and tests must enforce the order; new features must follow it |
| D-23 | **Documentation as code**: diagrams in draw.io, PDF built by Puppeteer from Markdown, OpenAPI 3.1 contract | Binary-only Word/Visio docs | Reviewable diffs, reproducible output, single source of truth | Requires Node build tooling and draw.io Desktop CLI to regenerate |

## Appendix B — Error Code Catalogue

| `code` | HTTP | Retryable | Typical `Retry-After` | Description | Typical endpoints |
|--------|------|-----------|-----------------------|-------------|-------------------|
| `VALIDATION_ERROR` | 400 | No | — | Request body/query failed Zod validation (`errors[]` lists fields) | All |
| `INVALID_JSON` | 400 | No | — | Malformed JSON body | All POST/PATCH |
| `IDEMPOTENCY_KEY_REQUIRED` | 400 | No | — | Required `Idempotency-Key` header missing or invalid format | entries, payments, exits, reservations |
| `UNAUTHORIZED` | 401 | No | — | Missing, expired, or invalid bearer token | Protected endpoints |
| `INVALID_WEBHOOK_SIGNATURE` | 401 | No | — | Webhook HMAC/timestamp verification failed | PSP webhooks |
| `FORBIDDEN` | 403 | No | — | Role/scope/lot access denied | Admin, occupancy, receipts |
| `TICKET_NOT_FOUND` | 404 | No | — | Unknown `ticketCode` | tickets, quote, lost-ticket |
| `PAYMENT_NOT_FOUND` | 404 | No | — | Unknown `paymentId` (or webhook references unknown payment) | payments, webhooks |
| `RESERVATION_NOT_FOUND` | 404 | No | — | Unknown reservation | reservations |
| `TARIFF_NOT_FOUND` | 404 | No | — | Unknown tariff | admin tariffs |
| `GATE_NOT_FOUND` | 404 | No | — | Unknown gate code | entries, exits, admin gates |
| `NO_VACANCY` | 409 | Conditional | — | No compatible `AVAILABLE` slot (after filtering) | `POST /v1/entries` |
| `SLOT_CONTENTION` | 409 | Yes | 1 s | Candidates existed but all lock attempts lost races; retry | `POST /v1/entries`, reservation path |
| `VEHICLE_ALREADY_INSIDE` | 409 | No | — | Vehicle has an open (`ACTIVE`/`PAYMENT_PENDING`) session | `POST /v1/entries` |
| `SLOT_UNAVAILABLE` | 409 | Conditional | — | Requested/reserved slot occupied, blocked, or held by overlapping reservation | reservations, reservation entry |
| `SLOT_OCCUPIED` | 409 | No | — | Cannot block/change an occupied slot | slot status PATCH |
| `INVALID_SLOT_TRANSITION` | 409 | No | — | Disallowed slot status transition | slot status PATCH |
| `QUOTE_CHANGED` | 409 | Yes (after reading new quote) | — | `amountMinor`/`quoteHash` stale; fresh quote in `meta.quote` | `POST /v1/payments` |
| `PAYMENT_REQUIRED` | 409 | After payment | — | Session `ACTIVE` (unpaid); current quote in `meta.quote` | `POST /v1/exits` |
| `PAYMENT_PENDING` | 409 | Yes | 2 s | Payment not yet confirmed by PSP | `POST /v1/exits`, card payment on pending session |
| `SESSION_ALREADY_CLOSED` | 409 | No | — | Session already `CLOSED` under a different request | payments, exits |
| `SESSION_CLOSED` | 409 | No | — | Quote requested for closed session (use receipt) | quote |
| `SESSION_EXCEPTION` | 409 | No | — | Session in `EXCEPTION`; requires staff resolution | payments, exits |
| `PAYMENT_ALREADY_CAPTURED` | 409 | No | — | Lost-ticket marking attempted after capture; existing payment returned in `meta` | lost-ticket |
| `RESERVATION_NOT_ACTIVE` | 409 | No | — | Cancel attempted on non-`HELD`/`CONFIRMED` reservation | reservation cancel |
| `TARIFF_NOT_DRAFT` | 409 | No | — | Activation attempted on non-draft tariff | tariff activate |
| `TARIFF_NOT_ACTIVE` | 409 | No | — | Retirement attempted on non-active tariff | tariff retire |
| `NO_OTHER_ACTIVE_TARIFF` | 409 | No | — | Retiring the only active tariff without force | tariff retire |
| `TARIFF_STATE_CONFLICT` | 409 | Yes | — | Concurrent activation/retire conflict | tariff activate/retire |
| `GATE_OFFLINE` | 409 | Yes | 5 s | Gate device not reachable for a manual command | admin gate commands |
| `IDEMPOTENCY_IN_PROGRESS` | 409 | Yes | 1 s | Same key currently executing; wait and retry | All idempotent POSTs |
| `HOLD_EXPIRED` | 410 | No (use drive-in) | — | Reservation hold expired | `POST /v1/entries` with reservation |
| `PAYMENT_DECLINED` | 402 | Conditional (new attempt) | — | PSP declined the charge; `meta.pspReason` | `POST /v1/payments` |
| `IDEMPOTENCY_MISMATCH` | 422 | No | — | Same key reused with different request body | All idempotent POSTs |
| `RESERVATION_INVALID` | 422 | No | — | Hold malformed, wrong vehicle/lot, or already fulfilled/cancelled | `POST /v1/entries` |
| `PLATE_MISMATCH` | 422 | No | — | Plate supplied does not match session vehicle | lost-ticket |
| `INVALID_PLATE` | 422 | No | — | Plate fails normalisation format | entries, reservations |
| `TARIFF_INVALID` | 422 | No | — | Rules fail coverage/overlap/price validation (`errors[]`) | tariff create/activate |
| `INVALID_TIME_RANGE` | 422 | No | — | `startsAt ≥ expiresAt` or window in the past | reservations |
| `NO_COMPATIBLE_SLOT` | 422 | No | — | Requested slot type not usable for vehicle or slot type unavailable | reservations |
| `INVALID_SLOT_REQUEST` | 422 | No | — | Explicit `slotId` is incompatible, closed, or in another lot | reservations |
| `INVALID_QUOTE_TIME` | 422 | No | — | Quote `at` before entry or too far in future | quote |
| `GATE_KIND_MISMATCH` | 422 | No | — | Entry gate used for exit or vice versa | entries, exits |
| `VEHICLE_TYPE_MISMATCH` | 422 | No | — | Declared type conflicts with selected slot/request option | entries |
| `REASON_REQUIRED` | 422 | No | — | Mandatory reason missing for block/force-open/lost-ticket | admin slot, gate, lost-ticket |
| `INVALID_REPORT_RANGE` | 422 | No | — | Report date range invalid or exceeds limit | admin reports |
| `RATE_LIMITED` | 429 | Yes | varies | Too many requests for subject/route class | All |
| `INTERNAL_ERROR` | 500 | Yes (same key) | — | Unexpected error; safe to retry idempotent request | All |
| `INVALID_TARIFF_SNAPSHOT` | 500 | No | — | Stored snapshot failed validation (data corruption); payment blocked | payments, quote |
| `TARIFF_NOT_CONFIGURED` | 503 | Yes (after config) | — | Lot has no active tariff | entries |
| `SERVICE_UNAVAILABLE` | 503 | Yes | varies | Database/dependency unavailable or overloaded | All |
| `PSP_TIMEOUT` | 504 | Yes | — | PSP did not respond within budget; attempt may still settle | `POST /v1/payments` |
| `GATE_TIMEOUT` | 504 | Yes | — | Gate device did not acknowledge in time | admin gate commands |

Resource-specific 404s for inventory follow the same pattern: `LOT_NOT_FOUND`, `FLOOR_NOT_FOUND`, `ZONE_NOT_FOUND`, and `SLOT_NOT_FOUND`. Type URIs use `https://errors.smartparking.example/<kebab-case-of-code>`.

## Appendix C — Glossary

| Term | Definition |
|------|------------|
| **ANPR** | Automatic Number Plate Recognition; camera-based plate capture at a lane |
| **Allocation** | Choosing and atomically reserving/occupying a compatible slot for an entering vehicle |
| **Basis point (bps)** | One hundredth of a percent; 1800 bps = 18.00% |
| **Block** | Billing unit of `blockMinutes`; any started block is charged in full |
| **Capture (payment)** | Confirming the PSP authorisation and recording the payment as settled in our ledger |
| **CGST / SGST** | Central / State GST components of intra-state GST; here 9% + 9% of taxable value, summing to 18% |
| **Command ID (`commandId`)** | Deterministic UUID derived from an outbox event, used by gate devices to dedupe open commands |
| **Crow's-foot notation** | ER notation showing cardinality with ticks/circles/feet (IE style) |
| **Drive-in** | Entry without a reservation, allocated by scoring among eligible slots |
| **Exclusion constraint** | PostgreSQL constraint (GiST) forbidding overlapping values, used to prevent overlapping holds |
| **Fee quote** | Deterministic breakdown of taxable value, tax, and total for a stay at a given instant |
| **Grace period** | Free stay duration (`graceMinutes`, default 15) measured on the whole stay; at or under it the fee is zero |
| **Idempotency key** | Client-generated key (header `Idempotency-Key`) letting retries of the same request return the original result without repeating the effect |
| **Minor units** | Integer units of 1/100 of the currency (paise for INR) |
| **Modular monolith** | Single deployable with strongly separated, event-aware modules and clear ownership boundaries |
| **Outbox (transactional)** | Table where domain events are written in the same transaction as state changes, then relayed asynchronously |
| **PAYMENT_PENDING** | Session state after payment capture, with billing cut-off `exitAt` frozen; vehicle is still parked |
| **Projection / read model** | Derived, eventually consistent tables (occupancy counts) optimised for dashboards |
| **PSP** | Payment Service Provider; external gateway handling card/UPI/net-banking authorisation, capture, settlement, and webhooks |
| **Problem Details (RFC 9457)** | Standard JSON error format (`type`, `title`, `status`, `detail`, `instance`) extended with `code`, `traceId`, `meta` |
| **Quote hash** | SHA-256 over the priced outcome of a quote; used to detect stale client quotes without depending on timestamps |
| **Reservation hold** | Time-bounded claim on a slot (`HELD`/`CONFIRMED`) that excludes drive-ins for the overlapping window |
| **SKIP LOCKED** | PostgreSQL row-locking clause that returns only unlocked rows, avoiding blocking queues |
| **Snapshot (tariff)** | Frozen copy of the active tariff header, rules, lost-ticket constants, and holiday calendar stored with a session at entry |
| **Surcharge** | Flat per-day charge added after the daily cap for rules that declare one (for example EV charging ₹20/day) |
| **Ticket code** | Opaque human/QR identifier of a parking session |
| **Transactional outbox** | See Outbox |

## Appendix D — Requirements Traceability Matrix

| Requirement | Design element(s) | Verification |
|-------------|-------------------|--------------|
| FR-01 Entry + ticket + slot | §8.4.1, §9, Fig 11.1 | CT-01/02/03, contract tests |
| FR-02 Vehicle defaults/declared values | §6.1.5, §9.2, §9.3 | Unit tests, CT-05 |
| FR-03 Compatibility | §9.2, §9.5 | Unit tests per matrix cell, CT-02 |
| FR-04 Race-free allocation | §9.5, §12.4, I1 | CT-01/02/17 |
| FR-05 No vacancy 409 | §9.8, §8.4.2 | CT-01, contract test |
| FR-06 Idempotent entry | §8.7, §12.2 | CT-03/04/19 |
| FR-07 No duplicate open session per vehicle | §9.5, §12.5 R4/R24 | CT-05 |
| FR-08 Ticket lookup | §8.3, §8.4.3 | Contract tests |
| FR-09 Tariff snapshot on entry | §7.4, §10.2, §12.5 R18/R20 | Snapshot immutability test |
| FR-10 Reservation create | §8.4.9, §9.10 | Contract tests, CT-07 |
| FR-11 Overlap rejection via constraint | §7.4, §12.5 R15 | CT-07 |
| FR-12 Reservation lifecycle + sweeper | §5.6, §12.8, Fig 7.1 | CT-08, sweeper unit tests |
| FR-13 Reservation entry fast path | §9.7, §8.3 | CT-06/08, contract tests |
| FR-14 Quote endpoint | §8.4.4, §10 | Unit tests (examples 1–6) |
| FR-15 Fee rules (blocks, grace, min, caps, surcharges, GST) | §10.3–10.7 | Unit tests + property tests |
| FR-16 Payment, no double charge | §8.4.5, §12.5 R7/R8/R10 | CT-09/10/11 |
| FR-17 Capture records payment, receipt, PAYMENT_PENDING, outbox | §11.3.1 | Integration tests, CT-09 |
| FR-18 Exit verifies payment, closes, frees slot, outbox | §11.3.2 | CT-12/13/14 |
| FR-19 Unpaid exit rejected with quote; paid not recharged | §8.4.7, §11.3.2 | Contract tests, CT-12 |
| FR-20 Payment failure leaves ACTIVE/OCCUPIED | §11.3.4 | Failure-injection tests |
| FR-21 Duplicate/lost-ticket flow | §11.4, §10.3 | Contract + integration tests |
| FR-22 Reconciliation | §4.3 (Payment module), §12.12 | Job tests with PSP settlement fixture |
| FR-23 Receipt content & PDF | §6.1.12, §8.4.5 | Receipt snapshot tests |
| FR-24 Tariff lifecycle | §6.1.9, §8.4.11 | Contract tests, validation unit tests |
| FR-25 In-flight immunity | §10.1, §10.2, D-04 | Snapshot immutability test |
| FR-26 Occupancy view ≤ 5 s | §12.7, §8.4.10 | Projection lag test |
| FR-27 Slot block/out-of-service | §6.1.4, §8.4.12 | CT-16, contract tests |
| FR-28 Gate exceptions | §11.1, §12.6, §8.4.12 | Integration tests with gate stub |
| FR-29 Reports & ERP export | §8.2, §4.3 | Report job tests |
| FR-30 Reliable domain events | §12.6 | CT-18, relay tests |
| NFR-01…08 Performance/scalability | §4.4, §4.8, §9.9, §12.11 | CT-22 load test, benchmarks |
| NFR-09, NFR-10 Availability/DR | §4.4, §4.7 | Failover drill, backup/restore test |
| NFR-11, NFR-12 Correctness & crash safety | §12, D-08, D-10, D-20 | CT-01…CT-21, crash injection |
| NFR-13 Degraded operation | §4.7, §12.7 | Bulkhead/timeouts tests |
| NFR-14…21 Security & privacy | §8.2, §8.4.6, §4.7 | AuthZ tests, webhook signature tests, pen test |
| NFR-22…24 Observability | §12.11 | Metric/log/trace existence checks in staging |
| NFR-25 Quality gates | §4.5, §8.9 | CI typecheck, coverage ≥ 85%, OpenAPI contract |
| NFR-26 Migrations | §7, D-02 | Expand/contract migration reviews |
| NFR-27 GST receipts | §10.7, §6.1.12 | Receipt arithmetic tests |
| NFR-28 Accessibility/localisation | §8.1, §8.6 | Frontend audit; error catalogue localisation keys |
| NFR-29 Timestamp formats | §8.1 | Contract schema format checks |

## Appendix E — References

- UML 2.5 Specification (Object Management Group, formal/2017-12-05) — class and sequence diagram notation.
- PostgreSQL 16 Documentation — `SELECT … FOR UPDATE SKIP LOCKED`, partial indexes, exclusion constraints, `btree_gist`, transaction isolation.
- RFC 9457 — Problem Details for HTTP APIs.
- RFC 3339 / ISO 8601 — date and time representation.
- OpenAPI Specification 3.1.0 — [`docs/api/openapi.yaml`](../api/openapi.yaml).
- OWASP ASVS 4.0 / API Security Top 10 (2023) — authentication, input validation, webhook and secret handling.
- Central Goods and Services Tax Act, 2017 (India) — GST invoice/receipt contents and CGST/SGST split for intra-state supply (design assumption; legal review required before production).
- draw.io Desktop 32.x — diagram source and export tooling (`docs/diagrams/*.drawio`).
- Project sources: Markdown sections in `docs/src/`, diagram sources in `docs/diagrams/`, build tooling in `tools/docs/`.

## Appendix F — Document Control and Revision History

| Field | Value |
|-------|-------|
| Document title | Smart Parking Lot System — Low-Level Design |
| Version | 1.0 |
| Status | Draft for review (Phase 1 design deliverable) |
| Date | 20 December 2026 |
| Author / Owner | Raju Yadav |
| Classification | Public (MIT-licensed project documentation) |
| Source format | Markdown (`docs/src/`) + draw.io (`docs/diagrams/`) + OpenAPI 3.1 (`docs/api/openapi.yaml`) |
| Generated artefact | `Smart-Parking-Lot-LLD-Design.pdf` |

| Version | Date | Author | Change |
|---------|------|--------|--------|
| 0.1 | 20 Dec 2026 | Raju Yadav | Initial outline, scope, and technology selection |
| 0.9 | 20 Dec 2026 | Raju Yadav | All 12 sections + appendices drafted; 8 draw.io diagrams; OpenAPI contract; consistency review of tariff weights, lock order, and error codes |
| 1.0 | 20 Dec 2026 | Raju Yadav | First complete PDF release for review: diagrams finalised (ER zones distance, fee-flow labels, payment sequence lock-free PSP call), worked examples reconciled with integer arithmetic |

**Review and approval.** Phase 1 review covers requirements completeness, diagram/schema consistency, API examples, fee arithmetic, concurrency guarantees, and the Phase 2 implementation plan. Implementation (Phase 2) begins only after this pull request is reviewed and merged.
