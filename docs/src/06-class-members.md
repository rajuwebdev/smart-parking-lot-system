# 6. Class Attributes and Methods

This section is the complete catalogue of domain class members. Types use TypeScript notation: `UUID = string`, `Instant = Date` (UTC), `Minor = bigint` (integer minor currency units, paise for INR). Properties marked `readonly` are set at construction and never mutated. Database column mappings are shown in Section 7.

## 6.1 Entity Classes

### 6.1.1 ParkingLot

| Attribute | Type | Req. | Description | Column |
|-----------|------|------|-------------|--------|
| `id` | `UUID` (readonly) | Yes | Primary identifier | `parking_lots.id` |
| `name` | `string` | Yes | Display name | `parking_lots.name` |
| `timezone` | `string` | Yes | IANA timezone used for day boundaries and tariff windows | `parking_lots.timezone` |
| `currency` | `Currency` | Yes | ISO-4217 code, `INR` in the reference deployment | `parking_lots.currency` |
| `opensAt` | `LocalTime` | Yes | Daily opening time (`HH:mm`) | `parking_lots.opens_at` |
| `closesAt` | `LocalTime` | Yes | Daily closing time (`HH:mm`); `24:00` allowed | `parking_lots.closes_at` |

| Method | Signature | Behaviour |
|--------|-----------|-----------|
| `isOpen` | `isOpen(at: Instant): boolean` | Converts `at` to the lot timezone and checks `[opensAt, closesAt)`; a 24-hour lot is expressed as `00:00–24:00` |
| `occupancy` | `occupancy(at: Instant): Occupancy` | Returns counts of slots by status and zone from the read model; never used for allocation |
| `localDate` | `localDate(at: Instant): LocalDate` | Returns the calendar date in the lot's timezone, used for day splitting and reporting |

### 6.1.2 Floor

| Attribute | Type | Req. | Description |
|-----------|------|------|-------------|
| `id` | `UUID` (readonly) | Yes | Primary identifier |
| `lotId` | `UUID` | Yes | Parent lot |
| `level` | `number` (integer) | Yes | `-5 … 50`, unique within the lot; basement levels are negative |
| `name` | `string` | Yes | Display label (`"Basement 1"`, `"Level 2"`) |
| `isOpen` | `boolean` | Yes | Closed floors are excluded from allocation but keep existing sessions |

Methods: `zones(): Zone[]` returns zones in code order; `isOpen(): boolean`; `contains(slot: ParkingSlot): boolean`.

### 6.1.3 Zone

| Attribute | Type | Req. | Description |
|-----------|------|------|-------------|
| `id` | `UUID` (readonly) | Yes | Primary identifier |
| `floorId` | `UUID` | Yes | Parent floor |
| `code` | `string` | Yes | Short code unique within the floor (`A`, `EV-1`, `M-2`) |
| `purpose` | `ZonePurpose` | Yes | `GENERAL`, `EV_CHARGING`, `COMPACT`, `LARGE_VEHICLE`, `MOTORCYCLE`, `VIP`, `STAFF` |
| `centroidX`, `centroidY` | `number` | No | Optional plan coordinates used to compute walking distance when no per-gate distance exists |
| `distanceToGateM` | `Record<GateId, number>` (JSONB) | No | Precomputed walking distance in metres per gate; falls back to Euclidean × detour factor |

| Method | Signature | Behaviour |
|--------|-----------|-----------|
| `slots` | `slots(): ParkingSlot[]` | Slots ordered by `code` |
| `distanceToGate` | `distanceToGate(gateId: UUID): number` | Returns stored distance or computed fallback; never throws for unknown gate (returns `Infinity` so the candidate sorts last) |

### 6.1.4 ParkingSlot

| Attribute | Type | Req. | Description | Column |
|-----------|------|------|-------------|--------|
| `id` | `UUID` (readonly) | Yes | Primary identifier | `parking_slots.id` |
| `zoneId` | `UUID` (readonly) | Yes | Owning zone | `parking_slots.zone_id` |
| `code` | `string` (readonly) | Yes | Human-readable code (`A-01-03`), unique in zone | `parking_slots.code` |
| `slotType` | `SlotType` (readonly) | Yes | `CAR`, `EV`, `MOTORCYCLE`, `LARGE` | `parking_slots.slot_type` |
| `status` | `SlotStatus` | Yes | `AVAILABLE`, `OCCUPIED`, `BLOCKED`, `OUT_OF_SERVICE` | `parking_slots.status` |
| `currentSessionId` | `UUID \| null` | No | Open session holding the slot | `parking_slots.current_session_id` |
| `version` | `number` (integer) | Yes | Optimistic-lock counter incremented on every transition | `parking_slots.version` |

| Method | Signature | Preconditions → Effect |
|--------|-----------|------------------------|
| `occupy` | `occupy(sessionId: UUID): void` | `status = AVAILABLE`, `currentSessionId = null` → `status = OCCUPIED`, `currentSessionId = sessionId`, `version++` |
| `release` | `release(): void` | `status = OCCUPIED` → `status = AVAILABLE`, `currentSessionId = null`, `version++` |
| `block` | `block(reason: BlockReason, actorId: UUID): void` | `status = AVAILABLE` → `BLOCKED`; `OCCUPIED` raises `SLOT_OCCUPIED` |
| `markOutOfService` | `markOutOfService(reason: string, actorId: UUID): void` | `status ∈ {AVAILABLE, BLOCKED}` → `OUT_OF_SERVICE` |
| `restore` | `restore(): void` | `status ∈ {BLOCKED, OUT_OF_SERVICE}` → `AVAILABLE` |
| `isAllocatable` | `isAllocatable(): boolean` | True only when `status = AVAILABLE` and `currentSessionId = null` |

`status` is not changed through plain property assignment: the class exposes the transition methods and the repository persists the whole aggregate with `UPDATE parking_slots SET … WHERE id = $1 AND version = $2` after locking.

### 6.1.5 Vehicle

| Attribute | Type | Req. | Description | Column |
|-----------|------|------|-------------|--------|
| `id` | `UUID` (readonly) | Yes | Primary identifier | `vehicles.id` |
| `plate` | `PlateNumber` (readonly) | Yes | Normalised plate (`KA01AB1234`) | `vehicles.plate` |
| `vehicleType` | `VehicleType` | Yes | `CAR`, `MOTORCYCLE`, `LARGE` | `vehicles.vehicle_type` |
| `powerType` | `PowerType` | Yes | `ICE`, `ELECTRIC` | `vehicles.power_type` |
| `createdAt` | `Instant` (readonly) | Yes | First seen timestamp | `vehicles.created_at` |

| Method | Signature | Behaviour |
|--------|-----------|-----------|
| `normalizePlate` | `static normalizePlate(raw: string): PlateNumber` | Trims, upper-cases, removes spaces and hyphens, validates against `^[A-Z]{2}[0-9]{2}[A-Z]{1,3}[0-9]{4}$` (configurable per region); throws `INVALID_PLATE` otherwise |
| `isCompatibleWith` | `isCompatibleWith(slotType: SlotType): Compatibility` | `EXACT` / `FLEXIBLE` / `INCOMPATIBLE` per the matrix in Section 9.2 |
| `matches` | `matches(declared: { vehicleType?: VehicleType; powerType?: PowerType }): boolean` | True when omitted fields or identical values; detects mismatches for `422 VEHICLE_TYPE_MISMATCH` |
| `updateDeclared` | `updateDeclared(type: VehicleType, power: PowerType): void` | Updates type/power when re-declared at a later entry; recorded in audit |

### 6.1.6 ParkingSession

| Attribute | Type | Req. | Description | Column |
|-----------|------|------|-------------|--------|
| `id` | `UUID` (readonly) | Yes | Primary identifier | `parking_sessions.id` |
| `ticketCode` | `string` (readonly) | Yes | URL-safe code (Crockford Base32, 12 chars + check digit) printed as QR | `parking_sessions.ticket_code` |
| `vehicleId` | `UUID` (readonly) | Yes | Vehicle inside | `parking_sessions.vehicle_id` |
| `slotId` | `UUID` (readonly) | Yes | Allocated slot | `parking_sessions.slot_id` |
| `reservationId` | `UUID \| null` (readonly) | No | Fulfilled reservation, if any | `parking_sessions.reservation_id` |
| `tariffId` | `UUID` (readonly) | Yes | Tariff version used for the snapshot | `parking_sessions.tariff_id` |
| `entryGateId` | `UUID` (readonly) | Yes | Entry gate | `parking_sessions.entry_gate_id` |
| `exitGateId` | `UUID \| null` | No | Exit gate once confirmed | `parking_sessions.exit_gate_id` |
| `status` | `SessionStatus` | Yes | `ACTIVE`, `PAYMENT_PENDING`, `CLOSED`, `EXCEPTION` | `parking_sessions.status` |
| `lostTicket` | `boolean` | Yes | Set when the attendant applies the lost-ticket tariff | `parking_sessions.lost_ticket` |
| `entryAt` | `Instant` (readonly) | Yes | Billing start, from database transaction time | `parking_sessions.entry_at` |
| `exitAt` | `Instant \| null` | No | Billing cut-off set at capture | `parking_sessions.exit_at` |
| `tariffSnapshot` | `TariffSnapshot` (readonly) | Yes | Frozen copy of tariff + rules | `parking_sessions.tariff_snapshot` (JSONB) |
| `amountMinor` | `Minor \| null` | No | Total captured (tax inclusive) | `parking_sessions.amount_minor` |
| `currency` | `Currency` (readonly) | Yes | `INR` | `parking_sessions.currency` |
| `idempotencyKey` | `string` (readonly) | Yes | Key of the creating entry/payment request | `parking_sessions.idempotency_key` |

| Method | Signature | Behaviour |
|--------|-----------|-----------|
| `markPaymentPending` | `markPaymentPending(at: Instant, totalMinor: Minor): void` | `ACTIVE → PAYMENT_PENDING`; sets `exitAt = at`, `amountMinor = totalMinor`; rejects `at < entryAt` |
| `close` | `close(exitGateId: UUID, at: Instant): void` | `PAYMENT_PENDING → CLOSED`; sets `exitGateId`; a second close is rejected in domain code |
| `markException` | `markException(reason: string, actorId: UUID): void` | `ACTIVE → EXCEPTION` by authorised staff; writes audit log |
| `isActive` | `isActive(): boolean` | `status = ACTIVE` |
| `isOpen` | `isOpen(): boolean` | `status ∈ {ACTIVE, PAYMENT_PENDING}` |
| `isBillable` | `isBillable(): boolean` | `ACTIVE` (quote at `now`) or `PAYMENT_PENDING` (frozen `exitAt`/`amountMinor`) |
| `applyLostTicket` | `applyLostTicket(actorId: UUID): void` | Allowed only in `ACTIVE`; sets `lostTicket = true`; idempotent if already set |
| `billableSeconds` | `billableEnd(at: Instant): Instant` | Returns `exitAt` when `PAYMENT_PENDING`, otherwise `at`; never earlier than `entryAt` |

### 6.1.7 Reservation

| Attribute | Type | Req. | Description | Column |
|-----------|------|------|-------------|--------|
| `id` | `UUID` (readonly) | Yes | Primary identifier | `reservations.id` |
| `slotId` | `UUID` | Yes | Reserved slot (chosen from requested slot or allocation policy) | `reservations.slot_id` |
| `vehicleId` | `UUID` | Yes | Vehicle expected | `reservations.vehicle_id` |
| `status` | `ReservationStatus` | Yes | `HELD`, `CONFIRMED`, `EXPIRED`, `CANCELLED`, `FULFILLED` | `reservations.status` |
| `startsAt` | `Instant` (readonly) | Yes | Start of the reserved arrival window | `reservations.starts_at` |
| `expiresAt` | `Instant` (readonly) | Yes | End of hold window; default `startsAt + holdMinutes` (15 min) | `reservations.expires_at` |
| `idempotencyKey` | `string` (readonly) | Yes | Creation request key | `reservations.idempotency_key` |

| Method | Signature | Behaviour |
|--------|-----------|-----------|
| `confirm` | `confirm(): void` | `HELD → CONFIRMED` after a successful notification/acknowledgement (optional; `CONFIRMED` still blocks the slot) |
| `cancel` | `cancel(actorId: UUID): void` | `HELD`/`CONFIRMED → CANCELLED`; releases the hold immediately |
| `expire` | `expire(now: Instant): void` | `HELD`/`CONFIRMED → EXPIRED` only if `now ≥ expiresAt` |
| `fulfill` | `fulfill(sessionId: UUID): void` | `HELD`/`CONFIRMED → FULFILLED` when the entry transaction attaches it to a session |
| `isExpired` | `isExpired(now: Instant): boolean` | `now ≥ expiresAt` and status in `{HELD, CONFIRMED}` |
| `canEnterAt` | `canEnterAt(now: Instant): boolean` | `status ∈ {HELD, CONFIRMED}` and `now < expiresAt` and `now ≥ startsAt − earlyWindow` (default 15 min) |

### 6.1.8 Gate

| Attribute | Type | Req. | Description | Column |
|-----------|------|------|-------------|--------|
| `id` | `UUID` (readonly) | Yes | Primary identifier | `gates.id` |
| `lotId` | `UUID` (readonly) | Yes | Owning lot | `gates.lot_id` |
| `code` | `string` (readonly) | Yes | Lane code (`ENTRY-1`, `EXIT-2`) | `gates.code` |
| `kind` | `GateKind` (readonly) | Yes | `ENTRY` or `EXIT` | `gates.kind` |
| `deviceId` | `string` | Yes | Device credential subject / MQTT client ID | `gates.device_id` |
| `lastSeenAt` | `Instant \| null` | No | Last heartbeat or event | `gates.last_seen_at` |

| Method | Signature | Behaviour |
|--------|-----------|-----------|
| `open` | `open(ticketCode: string, commandId: UUID): BarrierCommand` | Builds an idempotent command `{commandId, gateId, deviceId, action: "OPEN", ticketCode, issuedAt}`; the device dedupes on `commandId` |
| `reportFault` | `reportFault(err: DeviceError): GateEvent` | Records a `gate_events` row and raises an attendant alert if severity is high |
| `heartbeat` | `heartbeat(at: Instant): void` | Updates `lastSeenAt` |

### 6.1.9 Tariff

| Attribute | Type | Req. | Description | Column |
|-----------|------|------|-------------|--------|
| `id` | `UUID` (readonly) | Yes | Primary identifier | `tariffs.id` |
| `lotId` | `UUID` (readonly) | Yes | Owning lot | `tariffs.lot_id` |
| `name` | `string` | Yes | Version label (e.g. `STD-2026`) | `tariffs.name` |
| `currency` | `Currency` | Yes | Currency of all amounts | `tariffs.currency` |
| `taxRateBps` | `number` (0–10000) | Yes | Total tax rate in basis points (1800 = 18% GST) | `tariffs.tax_rate_bps` |
| `graceMinutes` | `number` (0–120) | Yes | Free period before any charge applies | `tariffs.grace_minutes` |
| `minChargeMinor` | `Minor` | Yes | Minimum taxable amount (applied after caps, before tax) | `tariffs.min_charge_minor` |
| `status` | `TariffStatus` | Yes | `DRAFT`, `ACTIVE`, `RETIRED` | `tariffs.status` |
| `effectiveFrom` | `Instant` | Yes | Start of validity | `tariffs.effective_from` |
| `effectiveTo` | `Instant \| null` | No | End of validity, set when retired | `tariffs.effective_to` |
| `rules` | `TariffRule[]` | Yes (≥1) | Pricing rules | `tariff_rules` |

| Method | Signature | Behaviour |
|--------|-----------|-----------|
| `validate` | `validate(): ValidationResult` | Checks rule shapes, positive prices, unique `(slotType, dayType, day-bucket)` windows, slot-type coverage for enabled types, `graceMinutes` and `taxRateBps` bounds; returns field-level errors |
| `activate` | `activate(at: Instant): void` | `DRAFT → ACTIVE`; previous `ACTIVE` tariff for the lot becomes `RETIRED` with `effectiveTo = at` in the same transaction |
| `retire` | `retire(at: Instant): void` | `ACTIVE → RETIRED`; only allowed if another tariff is activated first |
| `snapshot` | `snapshot(at: Instant): TariffSnapshot` | Deep copy of tariff metadata and resolved rules; refuses when not `ACTIVE` at `at` |
| `rules` | `rules(): TariffRule[]` | Returns rules in deterministic order |

### 6.1.10 TariffRule

| Attribute | Type | Req. | Description | Column |
|-----------|------|------|-------------|--------|
| `id` | `UUID` (readonly) | Yes | Primary identifier | `tariff_rules.id` |
| `tariffId` | `UUID` (readonly) | Yes | Owning tariff | `tariff_rules.tariff_id` |
| `slotType` | `SlotType` | Yes | Slot type this rule prices | `tariff_rules.slot_type` |
| `dayType` | `DayType` | Yes | `WEEKDAY`, `WEEKEND`, `HOLIDAY`, `ALL`; more specific types win when overlapping (see §10.4) | `tariff_rules.day_type` |
| `startMinute` | `number` (0–1439) | Yes | Window start, minutes from local midnight | `tariff_rules.start_minute` |
| `endMinute` | `number` (1–1440) | Yes | Window end (exclusive) | `tariff_rules.end_minute` |
| `blockMinutes` | `number` (5–1440) | Yes | Billing block size | `tariff_rules.block_minutes` |
| `pricePerBlockMinor` | `Minor` | Yes | Price per started block | `tariff_rules.price_per_block_minor` |
| `dailyCapMinor` | `Minor` | Yes | Maximum time-based charge per calendar day for this slot type (`0` = no cap) | `tariff_rules.daily_cap_minor` |
| `surchargeMinor` | `Minor` | Yes | Flat per-day surcharge for matching rules (EV charging, premium zone); `0` if none | `tariff_rules.surcharge_minor` |

| Method | Signature | Behaviour |
|--------|-----------|-----------|
| `appliesTo` | `appliesTo(slotType: SlotType, minuteOfDay: number, dayType: DayType): boolean` | True when slot type and day type match (or rule day type is `ALL`) and `startMinute ≤ minute < endMinute` |
| `priceFor` | `priceFor(seconds: number): Minor` | `ceil(seconds / (blockMinutes × 60)) × pricePerBlockMinor`; `0` when `seconds ≤ 0` |
| `overlaps` | `overlaps(other: TariffRule): boolean` | Same slot type and day type and intersecting `[startMinute, endMinute)` |

### 6.1.11 Payment

| Attribute | Type | Req. | Description | Column |
|-----------|------|------|-------------|--------|
| `id` | `UUID` (readonly) | Yes | Primary identifier | `payments.id` |
| `sessionId` | `UUID` (readonly) | Yes | Session being paid | `payments.session_id` |
| `amountMinor` | `Minor` | Yes | Amount in minor units (tax inclusive) | `payments.amount_minor` |
| `currency` | `Currency` | Yes | `INR` | `payments.currency` |
| `method` | `PaymentMethod` | Yes | `CARD`, `UPI`, `NETBANKING`, `CASH` | `payments.method` |
| `status` | `PaymentStatus` | Yes | `PENDING`, `CAPTURED`, `FAILED`, `REFUNDED` | `payments.status` |
| `pspProvider` | `string` | Yes | `razorpay`, `cash`, etc. | `payments.psp_provider` |
| `pspReference` | `string \| null` | No | Provider charge/payment ID or cash receipt reference | `payments.psp_reference` |
| `idempotencyKey` | `string` (readonly) | Yes | Unique client key for the payment request | `payments.idempotency_key` |
| `capturedAt` | `Instant \| null` | No | Capture timestamp | `payments.captured_at` |

| Method | Signature | Behaviour |
|--------|-----------|-----------|
| `markAuthorized` | `markAuthorized(pspRef: string): void` | Stores `pspReference` on the pending attempt (no status change until capture transaction) |
| `capture` | `capture(pspRef: string, at: Instant): void` | `PENDING → CAPTURED`; sets `pspReference`, `capturedAt`; rejects any other source state |
| `fail` | `fail(reason: string): void` | `PENDING → FAILED`; stores reason in audit event; amount remains for reconciliation |
| `refund` | `refund(amountMinor: Minor, actorId: UUID): Refund` | `CAPTURED → REFUNDED` (full refund in Phase 2); creates refund record and audit |
| `isCaptured` | `isCaptured(): boolean` | `status = CAPTURED` |

### 6.1.12 Receipt

| Attribute | Type | Req. | Description | Column |
|-----------|------|------|-------------|--------|
| `id` | `UUID` (readonly) | Yes | Primary identifier | `receipts.id` |
| `paymentId` | `UUID` (readonly) | Yes | Captured payment | `receipts.payment_id` |
| `receiptNumber` | `string` (readonly) | Yes | Sequential per financial year (`RCPT/2026-27/000123`) | `receipts.receipt_number` |
| `totalMinor` | `Minor` (readonly) | Yes | Total collected (tax inclusive) | `receipts.total_minor` |
| `taxMinor` | `Minor` (readonly) | Yes | Tax component | `receipts.tax_minor` |
| `taxableMinor` | `Minor` (readonly) | Yes | Taxable value (`total − tax`, derived and stored in the JSON document) | `receipts` snapshot |
| `issuedAt` | `Instant` (readonly) | Yes | Issue timestamp | `receipts.issued_at` |
| `pdfUrl` | `string \| undefined` | No | Object-storage location of the rendered PDF | `receipts.pdf_url` |
| `lines` | `FeeLine[]` (readonly) | Yes | Immutable itemisation copied from the captured quote | receipt document |

Methods: `render(): ReceiptDocument` builds the printable document (seller legal name, GSTIN placeholder, receipt number, masked PSP reference, vehicle plate masked except last 4, itemised lines, tax split, QR verification URL); `maskedPspRef(): string` returns only the last 4 characters.

## 6.2 Value Objects

| Value object | Fields | Validation / factory | Notes |
|--------------|--------|----------------------|-------|
| `Money` | `amountMinor: Minor`, `currency: Currency` | `Money.of(amountMinor, currency)`; arithmetic (`add`, `subtract`, `min`, `max`) requires equal currencies and returns new instances | Never floats; formatting only at the presentation edge |
| `PlateNumber` | `value: string` | Created only via `Vehicle.normalizePlate` | Comparable by value |
| `TimeRange` | `start: Instant`, `end: Instant` | `start < end` | Used by reservations and session stays |
| `MinuteRange` | `startMinute`, `endMinute` | `0 ≤ startMinute < endMinute ≤ 1440` | Tariff windows; `endMinute` exclusive |
| `TariffSnapshot` | `v`, `tariffId`, `name`, `currency`, `taxRateBps`, `graceMinutes`, `minChargeMinor`, `effectiveFrom`, `lostTicketFeeMinor`, `lostTicketPenaltyMinor`, `holidays: string[]`, `rules: SnapshotRule[]`, `capturedAt` | Built by `Tariff.snapshot(at)`; serialised to JSONB; schema-versioned (`v: 1`) | Immutable; rules sorted by `slotType`, `dayType`, `startMinute`; lost-ticket constants and the lot holiday calendar are copied into the snapshot at entry so later configuration changes never affect in-flight stays |
| `FeeLine` | `kind` (`TIME_BLOCK`, `DAILY_CAP_ADJUSTMENT`, `SURCHARGE`, `LOST_TICKET_FEE`, `LOST_TICKET_PENALTY`, `MINIMUM_CHARGE_ADJUSTMENT`, `CAP`), `label`, `quantity`, `unitMinor`, `amountMinor`, `day?` | Computed by `FeeCalculator` | Negative adjustment lines are allowed for caps; total per day never below zero |
| `DayBreakdown` | `localDate`, `timeMinor`, `surchargeMinor`, `capApplied`, `dayTaxableMinor` | One per calendar day touched by the stay | Included in `FeeQuote.days` |
| `FeeQuote` | `sessionId`, `computedAt`, `entryAt`, `exitAt`, `durationSeconds`, `graceApplied`, `lostTicket`, `taxableMinor`, `taxRateBps`, `taxMinor`, `totalMinor`, `currency`, `lines`, `days`, `quoteHash` | `quoteHash = SHA-256(canonical JSON of priced fields)` | `quoteHash` lets the client echo the quoted price and lets the server detect `QUOTE_CHANGED` |
| `Refund` | `id`, `paymentId`, `amountMinor`, `reason`, `actorId`, `createdAt` | Full refund of captured amount | Finance-only operation |
| `BarrierCommand` | `commandId`, `gateId`, `deviceId`, `action`, `ticketCode`, `issuedAt` | `commandId` is deterministic (UUIDv7 of outbox event id) | Device dedupe key |

## 6.3 Enumerations

| Enum | Values | Used by | Notes |
|------|--------|---------|-------|
| `SlotType` | `CAR`, `EV`, `MOTORCYCLE`, `LARGE` | `ParkingSlot.slotType`, `TariffRule.slotType` | Compatibility matrix in §9.2 |
| `SlotStatus` | `AVAILABLE`, `OCCUPIED`, `BLOCKED`, `OUT_OF_SERVICE` | `ParkingSlot.status` | Only `AVAILABLE` is allocatable |
| `ZonePurpose` | `GENERAL`, `EV_CHARGING`, `COMPACT`, `LARGE_VEHICLE`, `MOTORCYCLE`, `VIP`, `STAFF` | `Zone.purpose` | Informational; compatibility is driven by slot type |
| `VehicleType` | `CAR`, `MOTORCYCLE`, `LARGE` | `Vehicle`, `parking_sessions` snapshot | Default `CAR` |
| `PowerType` | `ICE`, `ELECTRIC` | `Vehicle` | Default `ICE` |
| `SessionStatus` | `ACTIVE`, `PAYMENT_PENDING`, `CLOSED`, `EXCEPTION` | `ParkingSession.status` | See §5.6 |
| `ReservationStatus` | `HELD`, `CONFIRMED`, `EXPIRED`, `CANCELLED`, `FULFILLED` | `Reservation.status` | Active hold statuses: `HELD`, `CONFIRMED` |
| `GateKind` | `ENTRY`, `EXIT` | `Gate.kind` | — |
| `TariffStatus` | `DRAFT`, `ACTIVE`, `RETIRED` | `Tariff.status` | One `ACTIVE` per lot |
| `DayType` | `WEEKDAY`, `WEEKEND`, `HOLIDAY`, `ALL` | `TariffRule.dayType` | Precedence `HOLIDAY > WEEKEND > WEEKDAY > ALL` |
| `PaymentMethod` | `CARD`, `UPI`, `NETBANKING`, `CASH` | `Payment.method` | `CASH` only via attendant terminal |
| `PaymentStatus` | `PENDING`, `CAPTURED`, `FAILED`, `REFUNDED` | `Payment.status` | At most one `CAPTURED` per session |
| `OutboxStatus` | `PENDING`, `PUBLISHED`, `FAILED` | `outbox_events.status` | `FAILED` only after max attempts and alert |

## 6.4 Domain Service Interfaces

```ts
export interface EntryService {
  registerEntry(cmd: RegisterEntryCommand): Promise<EntryResult>;
}

export interface ExitService {
  initiatePayment(cmd: InitiatePaymentCommand): Promise<PaymentResult>;
  confirmExit(cmd: ConfirmExitCommand): Promise<ExitResult>;
}

export interface AllocationService {
  /** Ranks eligible AVAILABLE slots; pure read, no locks. */
  rankCandidates(ctx: AllocationContext): Promise<SlotCandidate[]>;
  /** Locks the best candidate, re-checks eligibility, returns it or null. */
  lockBestCandidate(
    tx: Tx,
    ranked: SlotCandidate[],
    ctx: AllocationContext,
    maxAttempts: number,
  ): Promise<LockedSlot | null>;
}

export interface FeeCalculatorPort {
  quote(session: ParkingSessionView, at: Instant, options?: { lostTicket?: boolean }): FeeQuote;
}

export interface PaymentGateway {
  /** Must be idempotent by idempotencyKey. */
  charge(req: ChargeRequest): Promise<ChargeOutcome>;
  refund(req: RefundRequest): Promise<RefundOutcome>;
  verifyWebhook(headers: Headers, rawBody: Buffer): WebhookEvent;
}

export interface OutboxWriter {
  append(tx: Tx, event: DomainEvent): Promise<void>;
}

export interface Clock {
  now(): Instant;
}
```

## 6.5 Commands, Results, and Errors

| Type | Fields / variants |
|------|-------------------|
| `RegisterEntryCommand` | `plateNumber`, `gateCode`, `vehicleType?`, `powerType?`, `reservationCode?`, `idempotencyKey`, `actor` |
| `EntryResult` | `sessionId`, `ticketCode`, `slotId`, `slotCode`, `zoneCode`, `floorName`, `vehicle { plate, vehicleType, powerType }`, `entryGateCode`, `entryAt`, `status`, `currency` |
| `InitiatePaymentCommand` | `ticketCode`, `method`, `amountMinor`, `quoteHash`, `idempotencyKey`, `actor` |
| `PaymentResult` | `paymentId`, `status` (`CAPTURED` or `PENDING`), `amountMinor`, `currency`, `method`, `receiptNumber?`, `exitAt?`, `session { ticketCode, status }`, `pspReferenceMasked?` |
| `ConfirmExitCommand` | `ticketCode`, `exitGateCode`, `idempotencyKey`, `actor` |
| `ExitResult` | `ticketCode`, `sessionId`, `status: "CLOSED"`, `exitAt`, `closedAt`, `exitGateCode`, `slotCode`, `amountMinor`, `paymentId`, `receiptNumber` |
| `DomainError` | `code` (stable machine code), `httpStatus`, `title`, `detail`, `retryable`, `meta?` |

The error catalogue is in Appendix B. Domain methods throw `DomainError` subclasses; Express error middleware converts them to RFC 9457 Problem Details (Section 8.6).

## 6.6 Invariants Enforced by the Domain Model

1. **`ParkingSlot`** — `currentSessionId` is non-null if and only if `status = OCCUPIED`; `version` strictly increases on each transition.
2. **`ParkingSession`** — `tariffSnapshot` is deep-frozen at construction; `exitAt` can be set only once (on `PAYMENT_PENDING`) and is immutable thereafter; `entryAt ≤ exitAt`; `amountMinor` is null until payment clears.
3. **`Reservation`** — `startsAt < expiresAt`; terminal states are absorbing.
4. **`Tariff`** — at most one `ACTIVE` tariff per lot; `ACTIVE` tariffs have at least one rule per enabled slot type; `ACTIVE` tariff contents cannot be edited (editing clones a draft).
5. **`Payment`** — a captured payment never returns to `PENDING`; at most one `CAPTURED` payment per session; capture amounts must equal the quoted total for the frozen `exitAt`.
6. **`Receipt`** — one per captured payment; `totalMinor = taxableMinor + taxMinor`; issued in the same transaction as capture.
7. **`FeeCalculator`** — pure and deterministic; never reads the system clock (the time is passed in); all monetary results are non-negative integers.

These invariants are re-validated in the database by CHECK constraints, partial unique indexes, and the guarded updates listed in Section 7.6.
