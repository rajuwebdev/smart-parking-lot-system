# 4. High-Level Architecture

## 4.1 Architectural Drivers

The architecture is shaped by five drivers, in priority order:

1. **Correctness under concurrency** — slot occupancy, payment capture, and exit must be linearisable per slot and per session. This forces a single strongly consistent store for transactional state and short, explicitly locked transactions.
2. **Bursty, latency-sensitive edge traffic** — morning and evening peaks produce bursts of entry/exit calls from kiosks and gate devices. The API tier must be stateless and horizontally scalable, and external calls (PSP, gate devices) must never be made while holding database locks.
3. **Integration with unreliable external systems** — PSPs time out, webhooks arrive twice, barriers jam. Every side effect is driven from a committed state change through the transactional outbox and is idempotent.
4. **Evolvability with a small team** — a **modular monolith** gives one deployable, one database, and ACID transactions across modules today, while module boundaries and events provide clean seams for future extraction.
5. **Auditability and fair billing** — immutable tariff snapshots, append-only financial records, integer money, and structured audit events make every charge explainable months later.

## 4.2 Architecture Diagram

[[figure:02-architecture|Figure 4.1 — High-level architecture: layered modular monolith (Node.js + TypeScript + Express), data stores, asynchronous workers and external systems.|wide]]

## 4.3 Architectural Style: Modular Monolith

The application is a single TypeScript codebase deployed as a stateless HTTP process and a background-worker process. Modules are organised by bounded context; each owns its tables, domain model, and service interface, and no module reads or writes another module's tables directly. Cross-module collaboration happens through in-process service calls inside one database transaction (for synchronous invariants) or through outbox events (for everything else).

| Module | Responsibilities | Owns tables | Key collaborators |
|--------|------------------|-------------|-------------------|
| **Entry & Exit** | Orchestrates vehicle entry (`EntryService`) and exit confirmation (`ExitService`); enforces session state machine and ticket lifecycle | `parking_sessions`, `gates`, `gate_events` | Allocation, Session & Ticket, Fee & Billing, Payment, Outbox |
| **Allocation** | Candidate filtering, scoring policies (`AllocationPolicy`, `NearestSlotPolicy`, `LoadBalancedPolicy`), locking loop, reservation-aware selection | Reads `parking_slots`, `reservations`; writes via Session module | Session & Ticket, Reservation |
| **Session & Ticket** | `ParkingSession` aggregate, `ParkingSlot` occupancy transitions, ticket codes, session lookup | `parking_sessions`, `parking_slots`, `vehicles` | All modules (within their transactions) |
| **Fee & Billing** | Tariff management (`DRAFT → ACTIVE → RETIRED`), tariff snapshots, `FeeCalculator`, quotes, receipts numbering | `tariffs`, `tariff_rules`, `receipts` | Entry & Exit, Payment |
| **Payment** | Payment intents, PSP adapter, idempotency, webhook verification, capture/refund, reconciliation feed | `payments` | Fee & Billing, Outbox, PSP |
| **Reservation** | Reservation holds, overlap prevention, confirm/cancel/expire, sweeper job | `reservations` | Allocation, Entry & Exit |
| **Occupancy** | Read-model projections (counts by status and zone), dashboard API, caching | `occupancy_projection` (derived), Redis cache | Consumes session/slot events |
| **Admin & Tariff API** | Staff-facing endpoints for lots, floors, zones, slots, tariffs, reports, gate exceptions | Writes via owning modules | All modules |
| **Shared kernel** | `Money`, `TimeRange`, `MinuteRange`, `Clock`, `ProblemDetails`, `IdempotencyGuard`, `UnitOfWork`, `OutboxWriter`, `Logger`, `Tracer` | `idempotency_keys`, `outbox_events` | Used by every module |

**Dependency rule.** Dependencies point inward: HTTP controllers → application services → domain model → repositories (interfaces) → PostgreSQL adapters. A module may call another module's public application service interface or subscribe to its events, but never import its repositories or SQL.

**Why not microservices now?** Entry, allocation, session creation, and outbox insertion must commit atomically; payments and exit confirmation share the session aggregate. Splitting these into services in Phase 2 would introduce distributed transactions (sagas) or force a coarse orchestrator that re-implements the same locks, for no scaling benefit at the target load (≤ 50 requests/second). The outbox events and module-owned schemas make later extraction mechanical: move a module's tables and service behind an API/consumer, and replace in-process calls with RPC or events.

## 4.4 Runtime Topology

| Component | Instances | Responsibility | Scaling signal |
|-----------|-----------|----------------|----------------|
| **API Gateway / Load Balancer** | Managed, ≥ 2 AZs | TLS termination, routing, WAF, global rate limits, request IDs | Requests/s, connection count |
| **Express API (modular monolith)** | ≥ 2 stateless replicas | REST endpoints, authentication/authorisation, validation, domain logic, outbox writes | CPU, p95 latency, event-loop lag |
| **Outbox Relay Worker** | ≥ 2 replicas (competing consumers) | Polls `outbox_events` with `FOR UPDATE SKIP LOCKED`, publishes to broker/gate/notification adapters, marks `PUBLISHED` | Outbox backlog, publish latency |
| **Scheduled Jobs** | Leader-elected worker | Reservation expiry sweeper, idempotency-key purge, reconciliation, report generation, projection recomputation | Schedule + job duration |
| **PostgreSQL 16** | Primary + synchronous standby (or streaming replica) | Source of truth: transactional tables, constraints, outbox, idempotency store | Write IOPS, connections, lock waits |
| **Redis** | Managed, with replica | Occupancy/dashboard cache, rate-limit counters, short-lived PSP charge status cache — **never** the authority for occupancy or locks | Memory, command rate |
| **Message Broker** | Managed (Redis Streams for Phase 2; SQS/Kafka-compatible as volume grows) | Durable transport for domain events and gate commands | Consumer lag, throughput |
| **Object Storage** | Managed bucket | Receipt PDFs, report exports, settlement archives | Storage volume |
| **Observability stack** | Managed / self-hosted | OpenTelemetry Collector, Prometheus, Grafana, Loki, alert manager | — |
| **Secrets Manager + IdP** | External managed | OIDC tokens, PSP keys, DB credentials, webhook secrets | — |

The API tier keeps **no authoritative state in memory**. In-process caches (for example compiled tariff snapshots or Zod schemas) are immutable or invalidated by events, so a request can be served by any replica behind the load balancer.

## 4.5 Technology Stack and Rationale

| Concern | Choice | Rationale |
|---------|--------|-----------|
| Runtime | Node.js 22 LTS, TypeScript 5 (strict) | Mature I/O concurrency for many concurrent HTTP/DB calls; shared types between API and tooling |
| HTTP framework | Express 5 | Minimal, well-understood routing and middleware; controllers stay thin so domain logic is testable without HTTP |
| Database access | PostgreSQL 16 via `pg` with explicit SQL | Locking-sensitive paths need readable SQL (`FOR UPDATE SKIP LOCKED`, partial indexes, exclusion constraints); no ORM abstraction hiding lock behaviour |
| Validation | Zod schemas at HTTP, device, and webhook boundaries | Single source for runtime validation and TypeScript types; errors map to Problem Details |
| Migrations | Forward-only SQL migrations checked into the repository | Reviewable DDL, deterministic CI, expand/contract deployments |
| API contract | OpenAPI 3.1 (`docs/api/openapi.yaml`) | Generated clients, contract tests, human-readable reference |
| Tests | Vitest (unit, domain), Supertest (HTTP), Testcontainers (real PostgreSQL concurrency tests) | Fast feedback plus high-fidelity concurrency verification |
| Async transport | Transactional outbox + relay → Redis Streams (Phase 2) | At-least-once delivery without dual writes; Redis already needed for caching/rate limits |
| Cache | Redis 7 | Dashboard/occupancy caching and rate limiting only |
| Observability | OpenTelemetry, Prometheus, Grafana, Loki | Vendor-neutral traces, RED metrics, structured logs with correlation IDs |
| Local environment | Docker Compose (postgres:16, redis:7, app, worker) | One-command reproducible development and CI parity |
| Documentation | Markdown sources, draw.io diagrams, Puppeteer PDF pipeline | Docs-as-code; diagrams reviewed in pull requests |

## 4.6 Primary Data Flows

**Entry.** Kiosk/ANPR → API Gateway → Express (`POST /v1/entries`) → Idempotency guard → `EntryService` transaction: vehicles upsert → `AllocationService` ranks candidates and locks the winning slot (`FOR UPDATE SKIP LOCKED`) → slot `OCCUPIED` → session `ACTIVE` with tariff snapshot → outbox `EntryConfirmed` → commit → `201 Created`. The Outbox Relay later publishes `EntryConfirmed`; the gate consumer sends `open(commandId)` to the barrier controller and records `BARRIER_OPENED`.

**Reservation.** App → `POST /v1/reservations` → `ReservationService` transaction: allocation selects a compatible slot (or validates the requested slot), inserts `HELD` reservation guarded by the exclusion constraint, writes outbox → commit. A sweeper marks expired holds `EXPIRED` every 30 seconds.

**Payment.** Kiosk/App → `POST /v1/payments` → `ExitService.initiatePayment` computes the current quote from the snapshot → `PaymentService` inserts `PENDING` payment and calls the PSP outside a lock → capture transaction locks slot then session, marks payment `CAPTURED`, sets session `PAYMENT_PENDING` with `exit_at` and `amount_minor`, writes receipt and outbox `PaymentCaptured` → commit → `201`. Async PSP methods complete through the signed webhook endpoint, which runs the same capture transaction.

**Exit.** Gate kiosk → `POST /v1/exits` → `ExitService` transaction: lock slot → session, verify `PAYMENT_PENDING`, set `CLOSED`, release slot, write outbox `ExitConfirmed` → commit → `200`. Relay publishes; gate consumer opens the exit barrier idempotently.

**Read models.** Consumers of session/payment/exit events update `occupancy_projection` tables and invalidate Redis keys. The occupancy API never participates in allocation decisions, so projection lag cannot cause double allocation.

## 4.7 Failure Modes and Mitigations

| Failure | Impact if unhandled | Mitigation |
|---------|---------------------|------------|
| API replica crashes mid-request | Client sees timeout; state unknown | Transaction rolls back atomically; client retries with same `Idempotency-Key`; stored response or clean retry |
| PostgreSQL primary failover | Brief write unavailability | Managed failover; clients retry with backoff; read-only endpoints may use replica with `readOnly` flag; RPO ≤ 1 min |
| Outbox relay crash or backlog | Barrier opens late, notifications delayed, dashboards stale | Events committed with state; relay uses `SKIP LOCKED`, retries with backoff, alerts on oldest `PENDING` age > 30 s; manual "open gate" in attendant console |
| PSP timeout or duplicate webhook | Double charge or stuck session | Idempotent charge keys, `PENDING → CAPTURED` guarded update, webhook signature verification and event-ID dedupe, reconciliation job |
| Gate device offline | Barrier does not open automatically | Retry loop with capped backoff, exception in attendant console (UC-18), force-open with audit, `gate_events` reconciliation when device reconnects |
| Redis unavailable | Higher read latency; rate limits degrade | Cache-aside falls back to PostgreSQL; rate limiter fails open per endpoint policy; no correctness dependency |
| Message broker outage | Event delivery paused | Outbox backlog grows; relay resumes when broker recovers; alerts fire; no data loss |
| Clock skew between nodes | Mis-ordered timestamps or early expiry | Database `now()` is authoritative for transaction timestamps; `Clock` port allows tests; NTP on hosts; validity checks tolerate ±2 s where appropriate |
| Runaway fee / tariff bug | Incorrect charges | Tariff validation (positive prices, sanity bounds), immutable snapshots, quote always shown before payment, reconciliation and audit reports |

## 4.8 Evolution and Scaling Path

1. **Vertical first, then read replicas.** Tune PostgreSQL indexes and connection pooling (PgBouncer) before adding replicas. Occupancy/reporting queries can move to a read replica when replica lag is acceptable (dashboard tolerance 5 s).
2. **Scale API and relay horizontally.** Both are stateless; relay workers coordinate through `SKIP LOCKED`. Cap database connections per replica; back-pressure via connection-pool limits and 429/503 responses.
3. **Extract high-fan-out consumers.** Notifications, report generation, and ERP exports move to separate event consumers first because they are already event-driven and do not participate in entry transactions.
4. **Extract Payment or Occupancy as services if needed.** Payment already talks to an external PSP and communicates via events; Occupancy is a pure read model. Entry + Allocation + Session stay together as long as the single-slot linearisability requirement benefits from local ACID transactions.
5. **Sharding by `lot_id` (only if capacity demands).** Lot data is naturally partitioned; moving a lot's rows to another database is possible because no transaction touches two lots. IDs are globally unique (UUID), and money is per lot.
