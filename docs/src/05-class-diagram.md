# 5. UML Class Diagram

## 5.1 Purpose and Modelling Approach

The class model describes the **domain layer** of the modular monolith: the entities an entry, reservation, payment, or exit transaction manipulates, the value objects that make invalid states unrepresentable, and the strategy objects that encapsulate allocation and fee rules. It intentionally omits transport and persistence types (Express `Request`/`Response`, SQL rows) so that the same model can be unit-tested without a database or HTTP server.

The model follows these conventions:

- **Entities** are identified by a `UUID` and own their lifecycle (`ParkingLot`, `Floor`, `Zone`, `ParkingSlot`, `Vehicle`, `ParkingSession`, `Reservation`, `Gate`, `Tariff`, `TariffRule`, `Payment`, `Receipt`). They are mutated only through methods that enforce their invariants.
- **Value objects** are immutable and compared by value (`Money`, `TimeRange`, `MinuteRange`, `TariffSnapshot`, `FeeQuote`, `PlateNumber`). They have no identity of their own and are persisted inline (columns or JSONB).
- **Strategy objects** (`AllocationPolicy` implementations, `FeeCalculator`) hold no mutable state and can be shared across requests.
- **Composition** (filled diamond) means the part cannot exist without the whole. **Association** (plain line) means the entity references another aggregate by ID.
- Only the most important attributes and methods are shown in Figure 5.1; Sections 6.1–6.4 contain the complete catalogue.

## 5.2 Class Diagram

[[figure:03-class-diagram|Figure 5.1 — UML class diagram: domain entities, aggregates, value objects, allocation policy strategies and the fee calculator.|wide]]

## 5.3 Class Catalogue and Responsibilities

| Class | Kind | Aggregate root | Responsibility | Key invariants |
|-------|------|----------------|----------------|----------------|
| `ParkingLot` | Entity | Yes | Root of the facility hierarchy; defines timezone, currency and opening hours | `timezone` is a valid IANA zone; `currency` is an ISO-4217 code; `opensAt < closesAt` |
| `Floor` | Entity | No (inside `ParkingLot`) | Physical level containing zones | `level` unique within a lot |
| `Zone` | Entity | No (inside `ParkingLot`) | Named area with a purpose (`GENERAL`, `EV_CHARGING`, `COMPACT`, `LARGE_VEHICLE`, `MOTORCYCLE`, `VIP`); carries walking-distance metadata to gates | `code` unique within a floor |
| `ParkingSlot` | Entity | Yes | The allocatable resource; tracks status and the current session | At most one `ACTIVE`/`PAYMENT_PENDING` session; `occupy` only from `AVAILABLE`; `release` only from `OCCUPIED` |
| `Vehicle` | Entity | Yes | A vehicle identified by normalised plate; stores declared type and power type | `plate` unique after normalisation; `type` and `powerType` immutable for the session |
| `ParkingSession` | Entity | Yes | The ticket/stay record from entry to exit; owns the tariff snapshot and billing cut-off | Status transitions per Figure 5.2 state machine; `tariffSnapshot` never changes after creation; `exitAt ≥ entryAt` |
| `Reservation` | Entity | Yes | A time-bounded hold on a slot for a vehicle | `startsAt < expiresAt`; active holds never overlap on the same slot; terminal states are final |
| `Gate` | Entity | Yes | Entry or exit lane with its device registration | `deviceId` unique; `kind` fixed at registration |
| `Tariff` | Entity | Yes | Versioned pricing configuration for a lot | Only one `ACTIVE` tariff per lot at a time; `ACTIVE` tariffs are immutable |
| `TariffRule` | Entity | No (inside `Tariff`) | Pricing row for a slot type, day type, and minute window | `0 ≤ startMinute < endMinute ≤ 1440`; positive block size and price; non-negative cap and surcharge; no overlapping windows for the same `(slotType, dayType)` |
| `Payment` | Entity | Yes | A payment attempt against a session with a PSP | `amountMinor > 0`; `CAPTURED` is terminal for the attempt; `idempotencyKey` unique |
| `Receipt` | Entity | Yes | Immutable evidence of a captured payment | One per captured payment; `receiptNumber` unique and gap-free per financial year; `totalMinor = taxable + tax` |
| `AllocationPolicy` | Interface | — | Strategy for eligibility and ranking of candidate slots | Deterministic given the same context; side-effect free |
| `NearestSlotPolicy` | Strategy | — | Ranks by slot-type fit then walking distance, with a floor-change penalty | Never returns an ineligible slot |
| `LoadBalancedPolicy` | Strategy | — | Penalises zones/floors above their target load so traffic spreads | Score is bounded and monotonic in distance and load |
| `FeeCalculator` | Domain service | — | Computes a `FeeQuote` from a session's tariff snapshot at a given time | Pure function of `(session, snapshot, at)`; integer arithmetic only; half-up rounding once at tax |

## 5.4 Relationships and Multiplicities

| Relationship | From → To | Multiplicity | Type | Notes |
|--------------|-----------|--------------|------|-------|
| `ParkingLot ◆— Floor` | Lot → Floor | 1 → 0..* | Composition | A floor belongs to exactly one lot; deleting a lot is forbidden while it has history |
| `Floor ◆— Zone` | Floor → Zone | 1 → 0..* | Composition | Zones are ordered by `code` for display |
| `Zone ◆— ParkingSlot` | Zone → Slot | 1 → 0..* | Composition | Slots are created per zone; `(zoneId, code)` is unique |
| `ParkingLots — Tariff` | Lot → Tariff | 1 → 0..* | Association | Historical versions retained; at most one `ACTIVE` |
| `Tariff ◆— TariffRule` | Tariff → Rule | 1 → 1..* | Composition | An active tariff must contain at least one rule for every enabled slot type |
| `ParkingLots — Gate` | Lot → Gate | 1 → 0..* | Association | At least one `ENTRY` and one `EXIT` recommended for operation |
| `ParkingSlot ⇄ ParkingSession` | Slot ↔ Session | 0..1 ↔ 0..* | Association | `currentSessionId` points to the open session; history keeps all past sessions |
| `Vehicle — ParkingSession` | Vehicle → Session | 1 → 0..* | Association | At most one open session per vehicle at a time |
| `Reservation — ParkingSlot` | Reservation → Slot | 0..* → 1 | Association | A reservation targets one specific slot (selected at creation) |
| `ParkingSession — Reservation` | Session → Reservation | 0..* → 0..1 | Association | Set when the session fulfilled a hold; `NULL` for drive-in |
| `ParkingSession ◆— FeeQuote (snapshot)` | Session → TariffSnapshot | 1 → 1 | Composition (inline) | Snapshot embedded at entry; frozen forever |
| `ParkingSession ◆— Payment` | Session → Payment | 1 → 0..* | Composition | Failed attempts retained; at most one `CAPTURED` |
| `Payment ◆— Receipt` | Payment → Receipt | 1 → 0..1 | Composition | Created in the capture transaction |

## 5.5 Strategy Pattern for Allocation

`AllocationService` builds an `AllocationContext` from the entry request (vehicle, entry gate, lot, time window) and asks an injected `AllocationPolicy` to rank eligible candidates. Two policies are included in Phase 2:

```ts
export interface AllocationPolicy {
  /** Hard constraints: usable, compatible, and not blocked for this context. */
  eligible(slot: SlotCandidate, ctx: AllocationContext): boolean;
  /** Lower score wins; must be deterministic and total for tie-breaking. */
  score(slot: SlotCandidate, ctx: AllocationContext): number;
  /** Convenience: eligible candidates sorted by score with id tie-break. */
  rank(candidates: SlotCandidate[], ctx: AllocationContext): SlotCandidate[];
}
```

**`NearestSlotPolicy`** (default) minimises a weighted sum:

```
score = typeFitWeight      × fitPenalty        // 0 exact fit, 1 flexible fallback; incompatible = excluded
      + distanceWeight     × walkingMeters     // zone centroid / slot → entry gate
      + floorWeight        × floorDelta        // |slot.floor.level − 0| (floors from ground-level lanes)
      + zoneLoadWeight     × zoneOccupancyPct  // light balancing
```

Default weights: `typeFitWeight = 500_000`, `distanceWeight = 1`, `floorWeight = 500`, `zoneLoadWeight = 500`. The tier gap is chosen so that a flexible fallback (`fitPenalty = 1`) can never outrank an exact fit: the non-tier terms are bounded by `2,000 m × 1 + 5 floors × 500 + 100% × 500 = 55,500`, well below `500,000`. Fit tiers come first: for an electric car, an `EV` slot is an exact fit (`fitPenalty = 0`) and a `CAR` slot is a flexible fallback (`fitPenalty = 1`), so any eligible `EV` slot outranks any `CAR` slot even if farther away. An ICE car can use only `CAR` slots (exact fit); `EV` slots are incompatible and removed by `eligible()`. Within the same tier, walking distance dominates floor changes and light load balancing. Ties break deterministically by `slot.id` ascending.

**`LoadBalancedPolicy`** is used for lots configured with high contention or a dedicated `OVERFLOW` zone: it increases `zoneLoadWeight` so that once a zone exceeds 75% occupancy its slots receive an additional penalty. The selection of policy is configuration, not code: `LOT_ALLOCATION_POLICY=nearest|load_balanced`.

## 5.6 Session Lifecycle (State Machine)

```
            entry (slot locked)                    payment captured
  [none] ───────────────────────▶ ACTIVE ─────────────────────────────▶ PAYMENT_PENDING
                                   │  ▲                                    │
                    payment failed │  │ retry payment                      │ exit confirmed
                    (no change)    │  │                                    ▼
                                   │  └────────────────────────────────  CLOSED
                                   │
                                   └── attendant void / reconciliation ──▶ EXCEPTION
```

| State | Meaning | Allowed commands | Slot state |
|-------|---------|------------------|------------|
| `ACTIVE` | Vehicle is parked; billing clock runs | `POST /v1/payments`, lost-ticket marking, attendant void to `EXCEPTION` | `OCCUPIED` (or `PAYMENT_PENDING` flow below) |
| `PAYMENT_PENDING` | Full fee has been captured and `exit_at` is frozen; the driver has not yet passed the exit lane | `POST /v1/exits`, refund (finance) | `OCCUPIED` |
| `CLOSED` | Exit confirmed; slot released | none (read-only, receipts and refunds allowed) | `AVAILABLE` |
| `EXCEPTION` | Session frozen for manual investigation (chargeback, gate incident, data mismatch) | resolution by attendant/finance only | `OCCUPIED` |

Why `PAYMENT_PENDING` is separate from `CLOSED`: a driver can pay in the app while walking to the car or while the car is queued at the exit lane. Payment must stop the billing clock (`exit_at` becomes the capture time) without releasing the physical slot, because the vehicle is still parked. Releasing the slot only at successful exit confirmation (`POST /v1/exits`) keeps occupancy accurate and prevents a second car from being allocated the slot before the first has left. If the driver pays and then cannot exit within the configured tolerance (for example 30 minutes), a configured `PAYMENT_PENDING_GRACE` handler may void the payment and return the session to `ACTIVE` from `PAYMENT_PENDING`; in the reference configuration this is an attendant action with audit.

**Reservation state machine:** `HELD → CONFIRMED → FULFILLED`, `HELD/CONFIRMED → CANCELLED`, `HELD/CONFIRMED → EXPIRED`. Expiry is set by the sweeper when `expires_at < now()` and the status is still `HELD`; the exclusion constraint then stops counting the row, so the slot becomes allocatable to drive-ins immediately.

## 5.7 Key Domain Operations

| Operation | Receiver | Preconditions | Effect |
|-----------|----------|---------------|--------|
| `occupy(sessionId)` | `ParkingSlot` | `status = AVAILABLE`; `currentSessionId IS NULL` | Sets `status = OCCUPIED`, `currentSessionId = sessionId`, `version++` |
| `release()` | `ParkingSlot` | `status = OCCUPIED` | Sets `status = AVAILABLE`, clears `currentSessionId`, `version++` |
| `markPaymentPending(at)` | `ParkingSession` | `status = ACTIVE`; `at ≥ entryAt`; `lostTicket` may be set | `status = PAYMENT_PENDING`, `exitAt = at` |
| `close(at)` | `ParkingSession` | `status = PAYMENT_PENDING` (or attendant close from `ACTIVE`) | `status = CLOSED` |
| `snapshot(at)` | `Tariff` | `status = ACTIVE` | Returns deep-copied `TariffSnapshot` with rules, tax rate, grace, minimum, effective time |
| `quote(session, tariff, at)` | `FeeCalculator` | Session has a snapshot | Returns `FeeQuote` with lines, subtotal, tax, total (see Section 10) |
| `capture(pspRef)` | `Payment` | `status = PENDING` | `status = CAPTURED`, `pspReference = pspRef`, records `capturedAt` |
| `initiatePayment(cmd)` | `ExitService` | Session `ACTIVE` or `PAYMENT_PENDING` | Orchestrates quote, payment attempt, PSP call, capture transaction |

The entity methods above are implemented as pure in-memory transitions and mirrored by guarded SQL updates (`UPDATE … WHERE status = :expected`), so both the unit-test model and the database enforce the same state machine.
