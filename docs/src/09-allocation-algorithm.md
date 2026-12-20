# 9. Parking Allocation Algorithm

## 9.1 Objectives

The allocator answers one question inside the entry transaction: **which `AVAILABLE` slot should this vehicle occupy right now, such that the choice is correct, explainable, and impossible to double-book?** Its design objectives, in priority order:

1. **Safety** — never allocate a slot that is occupied, blocked, out of service, closed, incompatible, or held by a competing reservation; never let two concurrent sessions (or two different entry requests for the same vehicle) claim the same slot.
2. **Compatibility and preference** — allocate only slots that physically and electrically fit the vehicle; for an electric car, prefer `EV` slots over `CAR` slots.
3. **Deterministic quality** — among equally good candidates the result is reproducible (stable tie-break on `slot.id`), so tests and incident replays can reproduce the exact allocation.
4. **Low latency under contention** — avoid lock queues and table scans; the hot path is a bounded index scan plus a short `FOR UPDATE SKIP LOCKED` loop.
5. **Reservation honouring** — a valid reservation bypasses scoring and receives its held slot; drive-ins never take a slot that is currently or imminently reserved.

The algorithm is implemented by `AllocationService` with an injected `AllocationPolicy` (Section 5.5) and runs **inside the entry database transaction** started by `EntryService`.

## 9.2 Compatibility Matrix

| Vehicle | Declared type / power | Tier 0 — exact fit | Tier 1 — flexible fallback | Never allocated |
|---------|-----------------------|--------------------|----------------------------|-----------------|
| Car (petrol/diesel/CNG/hybrid) | `CAR` / `ICE` | `CAR` | — | `EV`, `MOTORCYCLE`, `LARGE` |
| Electric car | `CAR` / `ELECTRIC` | `EV` | `CAR` | `MOTORCYCLE`, `LARGE` |
| Motorcycle / scooter (any power) | `MOTORCYCLE` / any | `MOTORCYCLE` | — | `CAR`, `EV`, `LARGE` |
| Large vehicle (van, SUV, tempo, bus) | `LARGE` / any | `LARGE` | — | `CAR`, `EV`, `MOTORCYCLE` |

Rules derived from the matrix:

- **Tier 0** slots (`fitPenalty = 0`) are always ranked before **tier 1** slots (`fitPenalty = 1`). An electric car takes any free reachable `EV` slot before any `CAR` slot; it falls back to `CAR` only when no `EV` slot is allocatable.
- An ICE car is **never** placed in an `EV` slot because it would waste charging capacity (FR-03). If only `EV` slots remain free, an ICE car receives `409 NO_VACANCY`.
- `MOTORCYCLE` and `LARGE` are strict single-type mappings; if none is free, the request fails with `409 NO_VACANCY` even if other slot types are free.
- `vehicleType` defaults to `CAR` and `powerType` to `ICE` when the client omits them. If the vehicle already exists in `vehicles` with different declared attributes, the request proceeds with the **newly declared** attributes (the driver or ANPR is the freshest evidence) and updates `vehicles`; a mismatch never silently overrides an explicit declaration in the entry request.

## 9.3 Inputs and Allocation Context

| Input | Source | Notes |
|-------|--------|-------|
| `lotId` | Resolved from `gateCode` | Entry gate must exist, be of kind `ENTRY`, and belong to an open lot |
| `gateId` | `gates` | Walking distance references this gate's key in `zones.distance_to_gate_m`; entry lanes are at ground level (`floorDelta = |slot.floor.level|`) |
| `vehicleType`, `powerType`, `plate` | Request after validation/normalisation | Defaults `CAR` / `ICE`; vehicle upserted in the same transaction |
| `reservationCode?` | Request | If present, the reservation path in §9.7 is taken; invalid values fail before scoring |
| `now` | PostgreSQL `now()` | Single timestamp used for hold checks and `entry_at` |
| `blockHorizonMinutes` | Config, default 30 | Future holds starting within this horizon also exclude a slot from drive-in allocation |
| `policy` | Config, default `NearestSlotPolicy` | Weights from Section 5.5 |

`AllocationContext` carries these fields, the list of compatible `SlotType`s (tier-ordered), the preferred (tier 0) types, and the weights. The context is immutable.

## 9.4 Algorithm Flow

[[figure:07-allocation-flow|Figure 9.1 — Allocation algorithm: reservation fast path, candidate filtering, scoring, and the SKIP LOCKED retry loop inside the entry transaction.|tall]]

The flow has two entry paths that converge on the same atomic "occupy + create session + outbox" step:

1. **Reservation path** (fast path): validate the hold, lock its slot, skip scoring.
2. **Drive-in path**: filter candidates, score and rank, then lock and occupy the best candidate with bounded retries.

## 9.5 Step-by-Step Walkthrough (Drive-In)

### Step 0 — Validate gate, vehicle, and existing session

The entry handler has already authenticated the device, checked the `Idempotency-Key`, and validated the body with Zod. Inside the transaction, `EntryService`:

```sql
SELECT g.id, g.lot_id, g.kind, l.timezone, l.opens_at, l.closes_at
FROM gates g JOIN parking_lots l ON l.id = g.lot_id
WHERE g.code = $1 AND g.kind = 'ENTRY';

INSERT INTO vehicles (id, plate, vehicle_type, power_type, created_at)
VALUES ($1, $2, $3, $4, now())
ON CONFLICT (plate) DO UPDATE
  SET vehicle_type = EXCLUDED.vehicle_type,
      power_type   = EXCLUDED.power_type
RETURNING id;

SELECT id, ticket_code FROM parking_sessions
WHERE vehicle_id = $1 AND status IN ('ACTIVE', 'PAYMENT_PENDING');
```

If the gate is unknown or is not an `ENTRY` gate the request fails with `404 GATE_NOT_FOUND` / `422 GATE_KIND_MISMATCH`. If an open session exists for the vehicle the transaction aborts with `409 VEHICLE_ALREADY_INSIDE` (a second car with the same plate is not admitted; ANPR misreads are resolved by the attendant through UC-18 with an audit trail).

### Step 1 — Choose active tariff and freeze snapshot

```sql
SELECT id, name, currency, tax_rate_bps, grace_minutes, min_charge_minor, effective_from
FROM tariffs
WHERE lot_id = $1 AND status = 'ACTIVE'
  AND effective_from <= now()
  AND (effective_to IS NULL OR effective_to > now());

SELECT slot_type, day_type, start_minute, end_minute, block_minutes,
       price_per_block_minor, daily_cap_minor, surcharge_minor
FROM tariff_rules WHERE tariff_id = $1
ORDER BY slot_type, day_type, start_minute;
```

Both are loaded and serialised into the `TariffSnapshot` that is written into `parking_sessions.tariff_snapshot`. If no active tariff exists the request fails with `503 TARIFF_NOT_CONFIGURED` (nothing is written; the lot should not accept entries without a price).

### Step 2 — Filter, score, and rank candidates

The candidate query is a single SQL statement whose result is already ordered by score. It performs filtering (open floor, `AVAILABLE`, compatible type, no overlapping active hold) and scoring in the database so that only the top 64 candidates cross the network.

```sql
WITH params AS (
  SELECT $1::uuid  AS lot_id,
         $2::uuid  AS gate_id,
         $3::slot_type[] AS compatible_types,   -- e.g. {EV,CAR}
         $4::slot_type[] AS preferred_types,    -- e.g. {EV}
         $5::int   AS ground_level,             -- 0 for ground-level entry lanes
         now()     AS now_ts,
         ($6::int * interval '1 minute') AS horizon
),
zone_load AS (
  SELECT zone_id,
         AVG(CASE WHEN status = 'AVAILABLE' THEN 0.0 ELSE 100.0 END) AS occupancy_pct
  FROM parking_slots
  GROUP BY zone_id
),
scored AS (
  SELECT s.id, s.code, s.zone_id, s.slot_type, s.version,
         z.code AS zone_code, f.id AS floor_id, f.level AS floor_level, f.name AS floor_name,
         CASE WHEN s.slot_type = ANY(p.preferred_types) THEN 0 ELSE 1 END AS fit_penalty,
         COALESCE((z.distance_to_gate_m ->> p.gate_id::text)::numeric, 9999) AS distance_m,
         ABS(f.level - p.ground_level) AS floor_delta,
         ROUND(COALESCE(zl.occupancy_pct, 0), 2) AS zone_occupancy_pct,
         ROUND(
           CASE WHEN s.slot_type = ANY(p.preferred_types) THEN 0 ELSE 500000 END
           + COALESCE((z.distance_to_gate_m ->> p.gate_id::text)::numeric, 9999) * 1
           + ABS(f.level - p.ground_level) * 500
           + COALESCE(zl.occupancy_pct, 0) * 500,
           2) AS score
  FROM params p
  JOIN floors f ON f.lot_id = p.lot_id AND f.is_open
  JOIN zones  z ON z.floor_id = f.id
  JOIN parking_slots s ON s.zone_id = z.id
  LEFT JOIN zone_load zl ON zl.zone_id = z.id
  WHERE s.status = 'AVAILABLE'
    AND s.slot_type = ANY(p.compatible_types)
    AND NOT EXISTS (
      SELECT 1 FROM reservations r
      WHERE r.slot_id = s.id
        AND r.status IN ('HELD', 'CONFIRMED')
        AND r.expires_at > p.now_ts
        AND r.starts_at < p.now_ts + p.horizon
    )
)
SELECT * FROM scored
ORDER BY score ASC, id ASC
LIMIT 64;
```

Filtering notes:

- **Closed floors** (`floors.is_open = false`) are skipped, but their existing occupants keep their sessions; only new allocations are prevented.
- **Zone purpose is informational**; compatibility is decided solely by `parking_slots.slot_type`. A `CAR` slot inside a zone named `EV-A` still has `slot_type = 'CAR'` and therefore is not offered to an EV as tier 0.
- **Holds**: a slot is excluded from drive-in allocation when a `HELD` or `CONFIRMED` reservation overlaps `[now, now + blockHorizon]`. A reservation for tomorrow does not block today's drive-ins by default; a reservation starting in 10 minutes does, so the slot is kept free for the reservation.
- **Load** is computed from the authoritative `parking_slots` table inside the statement, not from `occupancy_projection` or Redis, so it is consistent with the snapshot that sees `status = 'AVAILABLE'`. Loading is a soft preference only and does not affect correctness.
- **Missing distance** (`9999`) pushes a candidate behind every candidate with a known distance in the same tier; it is never excluded on that basis.

### Step 3 — Score, rank, and lock with `FOR UPDATE SKIP LOCKED`

`AllocationService.lockBestCandidate` walks the ranked list in order and tries to lock each candidate until one succeeds or the attempt budget (default 3) is exhausted.

```sql
-- repeated for candidate_i, up to maxAttempts = 3
SELECT id, code, zone_id, slot_type, status, version
FROM parking_slots
WHERE id = $1
  AND status = 'AVAILABLE'
FOR UPDATE SKIP LOCKED;
```

- If a row is returned, the transaction holds the row lock on that slot and re-validates it (the `WHERE status = 'AVAILABLE'` re-check is part of the locking read). The candidate is accepted.
- If **no row** is returned, another transaction holds the lock or has already occupied/blocked the slot. The loop moves to the next candidate; the attempt counter increments.
- After 3 failed attempts the transaction rolls back and returns `409 SLOT_CONTENTION` with `Retry-After: 1` (the client retries the request with the same `Idempotency-Key`; the idempotency row is released because no success was stored). If the initial ranked list was empty, the error is `409 NO_VACANCY` instead.
- `SKIP LOCKED` is what prevents a convoy: concurrent entry transactions never queue behind each other on a contested slot; each immediately moves to the next candidate or fails fast.

**Why 3 attempts?** Under normal contention the probability that three consecutive top candidates are all locked by competing transactions at the same instant is tiny, and each additional attempt adds latency and lock footprints. Three bounds tail latency while giving contention bursts a good chance to succeed; healthy lots rarely use more than the first attempt.

### Step 4 — Occupy slot, create session, append outbox (one transaction)

With the slot row locked and re-verified, the remainder of the entry is a single atomic unit:

```sql
-- 1. Create the session (id generated by the application as UUIDv7)
INSERT INTO parking_sessions (
  id, ticket_code, vehicle_id, slot_id, reservation_id, tariff_id,
  entry_gate_id, exit_gate_id, status, lost_ticket, entry_at,
  exit_at, tariff_snapshot, amount_minor, currency, idempotency_key
) VALUES (
  $session_id, $ticket_code, $vehicle_id, $slot_id, $reservation_id, $tariff_id,
  $gate_id, NULL, 'ACTIVE', false, now(),
  NULL, $tariff_snapshot::jsonb, NULL, $currency, $idempotency_key
);

-- 2. Occupy the slot (guarded by the lock and by status)
UPDATE parking_slots
SET status = 'OCCUPIED',
    current_session_id = $session_id,
    version = version + 1
WHERE id = $slot_id
  AND status = 'AVAILABLE'
  AND version = $version
RETURNING version;

-- 3. Append the domain event in the same transaction
INSERT INTO outbox_events (
  aggregate_type, aggregate_id, event_type, payload, status, attempts, available_at
) VALUES (
  'PARKING_SESSION', $session_id, 'EntryConfirmed',
  jsonb_build_object(
    'eventId', $event_id, 'sessionId', $session_id, 'ticketCode', $ticket_code,
    'slotId', $slot_id, 'slotCode', $slot_code, 'gateId', $gate_id,
    'commandId', $command_id, 'occurredAt', now()),
  'PENDING', 0, now()
);

-- 4. Complete the idempotency record in the same transaction
UPDATE idempotency_keys
SET status_code = 201, response_body = $response::jsonb, completed_at = now()
WHERE key = $idem_pk AND request_hash = $request_hash;
```

If the `UPDATE parking_slots` affects 0 rows (impossible while the row lock is held unless the row was changed by the same transaction), the transaction rolls back with an internal error. The partial unique index `uq_sessions_open_slot` is the final safety net: even a logic bug that skipped locking cannot commit two open sessions on the same slot. The transaction commits, returning `201 Created`; the barrier opens asynchronously after `EntryConfirmed` is relayed (Section 11.4).

## 9.6 Worked Scoring Example

Entry gate `ENTRY-1` is on the Ground floor (level 0) of a two-level lot. An **electric car** arrives. Four candidates survive filtering:

| Rank | Slot | Type | Tier / `fitPenalty` | Walking m | Floor Δ | Zone load | Score computation | Score |
|------|------|------|---------------------|-----------|---------|-----------|-------------------|-------|
| 1 | `EV-A-01` | EV | 0 | 85 | 0 | 60% | `0 + 85×1 + 0×500 + 60×500` | **30,085** |
| 2 | `EV-A-02` | EV | 0 | 140 | 0 | 60% | `0 + 140 + 0 + 30,000` | 30,140 |
| 3 | `CAR-B-01` | CAR | 1 (500,000) | 30 | 1 | 40% | `500,000 + 30 + 500 + 20,000` | 520,530 |
| 4 | `CAR-B-02` | CAR | 1 (500,000) | 35 | 1 | 40% | `500,000 + 35 + 500 + 20,000` | 520,535 |

Tier 0 (`EV-A-*`) always wins while any EV slot is eligible, because the 500,000 tier gap exceeds the maximum possible non-tier contribution (55,500). Within tier 0, `EV-A-01` wins on walking distance; `CAR-B-*` is used only when all EV candidates are gone. The weights used here (`typeFitWeight = 500,000`, `distanceWeight = 1`, `floorWeight = 500`, `zoneLoadWeight = 500`) are the defaults in Section 5.5 and the SQL in §9.5.

## 9.7 Reservation Fast Path

When `reservationCode` is supplied (decoded to `reservationId`), scoring is skipped:

1. Load the reservation (`FOR UPDATE` not required yet; it will be re-checked under the slot lock): must exist, belong to the gate's lot (through its slot's zone/floor/lot), have status `HELD` or `CONFIRMED`, satisfy `starts_at − earlyWindow ≤ now < expires_at` (early window default 15 min), and the vehicle must match the normalised plate. Violations return `422 RESERVATION_INVALID`; an expired hold returns `410 HOLD_EXPIRED`.
2. Lock the reserved slot with `SELECT … FROM parking_slots WHERE id = $slotId AND status = 'AVAILABLE' FOR UPDATE SKIP LOCKED`. If the lock is not acquired → `409 SLOT_CONTENTION` (`Retry-After: 1`). If the slot is not `AVAILABLE` (for example blocked by a manager after the hold was created) → `409 SLOT_UNAVAILABLE`.
3. Re-validate the hold and slot under the lock, then execute Step 4 of §9.5 with `reservation_id` set and `slot_id` = reserved slot, and finish by updating the hold:

```sql
UPDATE reservations
SET status = 'FULFILLED'
WHERE id = $reservation_id
  AND status IN ('HELD', 'CONFIRMED');
```

4. Append `EntryConfirmed` and commit. The linkage is stored on the session (`parking_sessions.reservation_id`), so no extra column is needed on `reservations`. The reserved slot was never offered to drive-ins because the candidate filter excluded active holds, so this path normally wins its lock immediately.

## 9.8 Error and Edge-Case Matrix

| Condition | Result | Side effects |
|-----------|--------|--------------|
| No compatible `AVAILABLE` slot (including EV-only remaining for an ICE car) | `409 NO_VACANCY` | Rollback; barrier stays closed |
| Candidates exist but 3 lock attempts all lost the race | `409 SLOT_CONTENTION`, `Retry-After: 1` | Rollback; client retries same key |
| Vehicle already has `ACTIVE` or `PAYMENT_PENDING` session | `409 VEHICLE_ALREADY_INSIDE` | Rollback |
| Same `Idempotency-Key` + same body as a completed entry | `201` replay, `Idempotent-Replayed: true` | None |
| Same `Idempotency-Key` + different body | `422 IDEMPOTENCY_MISMATCH` | None |
| Concurrent identical request while first in flight | `409 IDEMPOTENCY_IN_PROGRESS`, `Retry-After: 1` | None |
| Reservation code malformed, wrong vehicle, wrong lot, already `FULFILLED`/`CANCELLED` | `422 RESERVATION_INVALID` | Rollback |
| Reservation `HELD` but `now ≥ expires_at` | `410 HOLD_EXPIRED` | Rollback; drive-in without code may still succeed |
| Reserved slot blocked after hold creation | `409 SLOT_UNAVAILABLE` | Rollback; reservation remains for cancellation/expiry |
| No active tariff configured | `503 TARIFF_NOT_CONFIGURED` | Rollback |
| Database unique violation `uq_sessions_open_slot` / `uq_sessions_open_vehicle` (defence in depth) | Mapped to `409 SLOT_CONTENTION` / `409 VEHICLE_ALREADY_INSIDE` | Rollback |

## 9.9 Complexity and Performance

- **Candidate query:** index scan on `idx_slots_allocatable (slot_type, zone_id) WHERE status = 'AVAILABLE'`, joins to zones/floors by primary key, one aggregate over `parking_slots` grouped by zone. Cost grows with the number of `AVAILABLE` compatible slots, typically hundreds to low thousands; `ORDER BY score LIMIT 64` keeps sorting bounded. At 100k slots per lot the query stays in the low milliseconds on the primary.
- **Lock loop:** at most 3 primary-key lookups with row locks, each O(1).
- **Transaction duration:** the entry transaction holds locks only for the duration of Steps 2–4 (single-digit to low tens of milliseconds); no PSP, device, or HTTP call happens inside it.
- **Scalability of contention:** `SKIP LOCKED` converts contention into immediate fallback or fast failure instead of lock waits; the partial unique indexes keep the guarantee even across multiple API replicas.
- **Observability:** each entry emits metrics `allocation_attempts` (histogram 1–3, plus exhausted counter), `allocation_policy_score` (sampled for the chosen slot), `no_vacancy_total`, `slot_contention_total`, and a debug log with the ranked candidate codes and scores (feature-flagged; plate masked).

## 9.10 Reservation Allocation at Creation Time

`POST /v1/reservations` uses the same scoring machinery to pick a slot when `slotId` is omitted: candidates must be compatible with the requested `slotType`, `AVAILABLE` (not blocked/out of service), and have no overlapping `HELD`/`CONFIRMED` reservation for `[startsAt, expiresAt)`. Scoring uses the same policy with the lot's primary entry gate as reference. The insert into `reservations` is protected by `ex_reservations_slot_window`: if another reservation wins an overlapping window concurrently, PostgreSQL raises exclusion violation `23P01`, which is mapped to `409 SLOT_UNAVAILABLE` (or triggers one re-selection attempt when `slotId` was not explicitly requested). The reservation does **not** change the slot's status — the partial unique indexes on `parking_sessions` still allow at most one open session per slot, and holds are enforced by the exclusion constraint and the candidate filter.
