# 1. Introduction and Problem Statement

## 1.1 Purpose and Audience

This document is the **Low-Level Design (LLD)** of the **Smart Parking Lot System (SPLS)** — a multi-tenant-ready platform for operating multi-floor, multi-zone parking facilities. It translates the product goals into concrete engineering artefacts: requirements with traceable identifiers, a use case model, a high-level architecture, a UML class model, a physical database design, a versioned REST API contract, the exact allocation and fee algorithms, end-to-end sequence flows, and the concurrency strategy that makes the system safe under real load.

The document is written for:

- **Backend and platform engineers** who will implement Phase 2 (Node.js 22, TypeScript 5, Express 5, PostgreSQL 16) and need unambiguous rules, schemas, and lock protocols.
- **Frontend, mobile, kiosk, and integration engineers** who consume the REST API and need request/response examples, error codes, idempotency semantics, and state transitions.
- **QA and site-reliability engineers** who derive test cases from the worked examples, state machines, failure matrices, and concurrency test plan.
- **Architects and reviewers** who evaluate the design decisions, trade-offs, and the evolution path from a modular monolith to independently deployable services.

Every diagram in this document was authored in **draw.io** (sources in `docs/diagrams/`). The generated PDF, the Markdown sources, and the OpenAPI 3.1 contract are the single source of truth for the design.

## 1.2 Problem Statement

A modern parking facility of 300–2,000 slots, spread across several floors and zones, cannot be run reliably with paper tickets, standalone barrier controllers, and disconnected spreadsheets. Operators consistently report the same six problems:

| # | Problem | Observable symptom | Business impact |
|---|---------|--------------------|----------------|
| P1 | **Unreliable slot occupancy** | Two vehicles sent to the same slot, or vehicles circling a full floor | Driver frustration, blocked aisles, throughput collapse at peak hours |
| P2 | **Revenue leakage** | Manual overrides, unrecorded exits, inconsistent tariff application | 5–15% revenue loss; disputes with drivers |
| P3 | **Slow entry and exit** | Each lane takes 30–60 seconds during peaks | Queues spill onto access roads; lost customers |
| P4 | **Pricing disputes** | "I was charged for 61 minutes although I stayed one hour" | Refund handling cost; erosion of trust |
| P5 | **No operational visibility** | Occupancy, revenue, and zone usage reported next morning | Poor decisions on staffing, pricing, and capacity |
| P6 | **Weak failure handling** | Power or network blip duplicates charges or strands a vehicle inside | Safety incidents, manual cash handling, reconciliation errors |

The core engineering difficulty is **P1**: slot assignment is a classic *double-allocation* race. A naive `SELECT` of a free slot followed by an `UPDATE` lets two concurrent entry requests select and occupy the same slot, or overbook a slot that a reservation already holds. Fixing this in application code (mutexes in one process, Redis locks) fails as soon as the API runs on several replicas or a lock expires mid-flight. The same class of problem recurs at payment capture, exit confirmation, and barrier release.

The Smart Parking Lot System solves these problems with a **single transactional source of truth (PostgreSQL)** for anything that must never be double-assigned, a **modular monolith** that keeps transactions short and local, an **idempotent REST API**, **immutable tariff snapshots** for fair billing, and a **transactional outbox** so that side effects such as opening a barrier survive crashes.

## 1.3 Goals and Success Metrics

| Goal | Metric (target, production) | Where addressed |
|------|-----------------------------|-----------------|
| G1 Accurate, race-free allocation | Zero double allocations per 1M entries | Sections 9, 12 |
| G2 Fast entry | Entry API p95 ≤ 400 ms, p99 ≤ 800 ms; lane total ≤ 3 s | Sections 2, 4, 9 |
| G3 Transparent pricing | 100% of sessions priced from the tariff snapshot captured at entry | Sections 10, 7 |
| G4 Reliable payment & exit | Exit flow p95 ≤ 1.2 s excluding PSP latency; zero lost barrier commands | Sections 8, 11, 12 |
| G5 Resilient integration | At-least-once events; no duplicate charge on retries | Sections 8, 12 |
| G6 Observability | Every state change traceable by `ticketCode`, `paymentId`, `correlationId` | Sections 2, 4, 12 |
| G7 Clean evolution | Modules extracted into services without changing the API contract | Sections 4, 13 |

## 1.4 Scope

### In scope (Phase 1 design and Phase 2 implementation)

- Vehicle entry and ticket issuance, including automatic number-plate recognition (ANPR) and QR ticket input.
- Reservation-based entry, drive-in entry, and reservation holds with expiry.
- Slot allocation across lots, floors, zones, and slot types (car, EV, motorcycle, large vehicle).
- Exit, fee calculation from an immutable tariff snapshot, GST-compliant tax computation, payment capture through a payment service provider (PSP), cash settlement at the attendant terminal, receipt generation, and barrier release.
- Lost-ticket handling (flat charge + penalty, replacement ticket printing).
- Tariff configuration (draft, activate, retire) and read-only occupancy/revenue views for operators.
- REST API, data model, concurrency controls, events, and operational requirements.

### Out of scope for this design

- Firmware and mechanical design of barriers, loop detectors, and ANPR cameras (treated as external `Gate Device` integrations).
- Card-network tokenisation and PCI DSS cardholder-data storage: payments are delegated to a PCI-compliant PSP; the system stores only PSP references and the last four digits if supplied (masked).
- Dynamic demand-based pricing and machine-learning occupancy forecasting (future roadmap; the rule model already supports time windows and day types).
- Mobile app and back-office UI visual design (only API behaviour and access roles are specified).
- Multi-region active-active deployment (the design documents a single primary region with a warm standby).

## 1.5 Assumptions and Constraints

| ID | Assumption / constraint |
|----|-------------------------|
| A1 | One logical deployment serves one parking operator, with one or more lots. All lots use `INR` in the reference configuration; the `currency` column and `Money` value object allow other ISO-4217 currencies. |
| A2 | Every lot has at least one `ENTRY` and one `EXIT` gate registered with a `deviceId`; devices authenticate to the API with scoped credentials (OAuth 2.0 client credentials). |
| A3 | Gate controllers can accept an "open" command and acknowledge it over HTTPS or MQTT; they expose a device-side timeout that closes the barrier safely if no vehicle passes. |
| A4 | Time is recorded in UTC (`timestamptz`); business-day boundaries and tariff windows are evaluated in the lot's IANA timezone (`Asia/Kolkata` in examples). |
| A5 | At-least-once delivery is acceptable for notifications and reports; gate commands are made idempotent by `commandId`. |
| A6 | The PSP supports an idempotent `POST /charges` endpoint and signed webhooks; UPI and net-banking may settle asynchronously. |
| A7 | The database is PostgreSQL 16 with the `btree_gist` extension available; no other extension is required. |
| A8 | Phase 2 runs as a single modular monolith process type (horizontally scalable) plus one outbox-relay worker process type, all built from the same codebase. |

## 1.6 Design Principles

1. **Database as the arbiter of correctness.** Row locks, partial unique indexes, exclusion constraints, and short transactions protect slot occupancy and money. Application locks and caches are optimisations only, never the source of truth.
2. **Make every write idempotent.** Clients and devices retry; therefore entry, reservation, payment, exit, and webhook handlers accept an `Idempotency-Key` (or provider event ID) and replay the stored response instead of repeating the effect.
3. **Capture decisions at the moment they become true.** A tariff snapshot is copied into the session at entry; the exit payment locks the fee at capture time; `exit_at` is the billing cut-off. Later configuration changes never rewrite history.
4. **Money is integer minor units.** All amounts are stored and computed in paise (`bigint`/`integer`), rounded once with an explicit half-up rule, and only formatted at the edge.
5. **Explicit state machines.** Sessions, reservations, payments, and tariff versions move through enumerated states guarded by conditional updates; illegal transitions return `409 Conflict`.
6. **No dual writes.** Database state changes and domain events commit together through the transactional outbox; external calls (PSP, gate) happen outside the critical section or through the relay.
7. **Modular monolith with seams.** Modules own their tables and expose typed service interfaces; cross-module effects travel as events. The API contract is the same whether modules run in one process or several.
8. **Observable by construction.** Every request carries `X-Request-Id`; every domain event carries `eventId`, `aggregateId`, and `correlationId`; structured logs, metrics, and traces are part of the definition of done.

## 1.7 Document Map

| Section | Content | Primary artefacts |
|---------|---------|-------------------|
| 2 | Functional and non-functional requirements | FR/NFR catalogues, KPIs, acceptance criteria |
| 3 | Use case model | Figure 3.1, UC-01…UC-19 catalogue, key narratives |
| 4 | High-level architecture | Figure 4.1, module map, runtime topology, stack, failure modes |
| 5 | UML class model | Figure 5.1, aggregates, relationships, services |
| 6 | Class attributes and methods | Complete member catalogue, value objects, invariants |
| 7 | Database design | Figure 7.1 ER diagram, table catalogue, DDL highlights |
| 8 | REST API | Conventions, endpoint catalogue, request/response examples, errors, `openapi.yaml` |
| 9 | Parking allocation algorithm | Scoring model, SQL, retries, worked example, Figure 9.1 |
| 10 | Fee calculation logic | Snapshot, algorithm, tax rounding, caps, worked examples, Figure 10.1 |
| 11 | Sequence diagrams | Entry and exit flows (Figures 11.1, 11.2), step tables, failure paths |
| 12 | Concurrency handling | Idempotency, locking, isolation, outbox, deadlock policy, test matrix |
| 13 | Appendices | Decision log, error catalogue, glossary, traceability, references |
