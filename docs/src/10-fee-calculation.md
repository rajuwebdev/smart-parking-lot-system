# 10. Fee Calculation Logic

## 10.1 Principles

Parking fees are computed by a single pure domain service, `FeeCalculator`, from three inputs: the session's **immutable `TariffSnapshot`** (captured at entry), the billing interval `[entryAt, exitAt]`, and the `lostTicket` flag. It never reads live tariff tables, the system clock, or configuration that is not part of the snapshot. This makes every charge reproducible months later and guarantees that activating a new tariff never reprices an in-flight stay (FR-25).

The rules in this section are the specification the implementation and its tests must satisfy:

1. **Money is integer minor units** (paise for INR). No floating point is used for any monetary amount; percentages and weights are integers or exact decimals applied with integer arithmetic.
2. **Taxable value first, tax once.** Time charges, caps, surcharges, minimum charge, and the lost-ticket flat charge determine the taxable value. Tax is computed once on the final taxable value and rounded half-up to the minor unit.
3. **Round per segment, cap per day, tax on the total.** Blocks are rounded up per priced segment (rule × day); caps apply per local calendar day and slot type; tax applies to the whole taxable total.
4. **Deterministic output.** The same inputs always produce the same `FeeQuote`, including lines, days, and `quoteHash`.
5. **Transparent breakdown.** Every adjustment (cap, surcharge, minimum, lost-ticket components) appears as an explicit line with a label, quantity, and unit amount.

## 10.2 Inputs and Tariff Snapshot

| Input | Source | Notes |
|-------|--------|-------|
| `entryAt` | `parking_sessions.entry_at` | Set from database time at entry |
| `exitAt` | Requested `at` (quote) or capture time (payment) | For `PAYMENT_PENDING`/`CLOSED` sessions the stored `exit_at` is used |
| `lostTicket` | `parking_sessions.lost_ticket` | If true, time pricing is replaced by the flat lost-ticket charge |
| `lotTimezone` | `parking_lots.timezone` | IANA zone (`Asia/Kolkata`) used for calendar days, weekends, and windows |
| `holidays` | Lot configuration (`LOT_HOLIDAYS` ISO dates) | Determines `HOLIDAY` day type; part of snapshot context at entry |
| `snapshot.tariffId`, `name` | Tariff header | For display and audit |
| `snapshot.currency` | Tariff | All amounts in this currency |
| `snapshot.taxRateBps` | Tariff | Total tax rate in basis points (1800 = 18% GST) |
| `snapshot.graceMinutes` | Tariff | Free period (default 15) |
| `snapshot.minChargeMinor` | Tariff | Minimum taxable amount (default 2000 = ₹20) |
| `snapshot.rules[]` | Tariff rules | `slotType`, `dayType`, `startMinute`, `endMinute`, `blockMinutes`, `pricePerBlockMinor`, `dailyCapMinor`, `surchargeMinor` |
| `snapshot.lostTicketFeeMinor`, `snapshot.lostTicketPenaltyMinor` | Copied into the snapshot at entry from deployment constants (`LOST_TICKET_FEE_MINOR` default 50000, `LOST_TICKET_PENALTY_MINOR` default 20000) | Flat lost-ticket components (₹500 + ₹200); no tariff table columns are needed, and later constant changes never affect in-flight sessions |

The snapshot is a deep copy taken inside the entry transaction and serialised into `parking_sessions.tariff_snapshot`. Rules are sorted by `(slotType, dayType, startMinute)` in the snapshot for deterministic iteration.

**Pricing slot type.** Fees use the `slot_type` of the **allocated slot** (`parking_sessions.slot_id → parking_slots.slot_type`), which is also recorded in the snapshot context. An electric car that had to be parked in a `CAR` slot is therefore billed at `CAR` rates, not `EV` rates.

**Tariff validation invariants** (enforced at `POST /v1/admin/tariffs` and on activation):

- For every slot type used by the lot, rules must cover the full day without gaps: the union of `[startMinute, endMinute)` windows applicable to each resolved day type (`WEEKDAY`, `WEEKEND`, `HOLIDAY`) must equal `[0, 1440)`.
- Within a `(slotType, resolvedDayType)`, matching rules (specific `dayType` plus `ALL`) must not overlap. A more specific rule may override an `ALL` rule only if the `ALL` rule excludes that window or the specific rule is the only one covering it.
- All rules of a slot type carry the same `dailyCapMinor` and the same `surchargeMinor`; validation rejects inconsistency.
- `blockMinutes` is 5–1440, `pricePerBlockMinor > 0`, `dailyCapMinor ≥ 0` (`0` = uncapped), `surchargeMinor ≥ 0`, `taxRateBps` 0–10000, `graceMinutes` 0–120, `minChargeMinor ≥ 0`.

## 10.3 Billable Duration, Grace Period, and Lost Ticket

**Order of decisions** (matching Figure 10.1):

1. **Lost ticket.** If `lostTicket = true`, the fee is the flat lost-ticket charge, independent of stay duration, grace period, caps, and minimum:
   - `LOST_TICKET_FEE = 50000` (₹500.00) — line kind `LOST_TICKET_FEE`
   - `LOST_TICKET_PENALTY = 20000` (₹200.00) — line kind `LOST_TICKET_PENALTY`
   - `taxableMinor = 70000`; `days = []`; `subtotalMinor = 70000`; `minimumAdjustmentMinor = 0`.
2. **Duration.** `durationSeconds = max(0, floor((exitAt − entryAt) / 1000))`. If `exitAt < entryAt` (clock skew or bad request), the difference is clamped to 0 (quote at requested time cannot precede entry; API rejects `at < entryAt` with `422 INVALID_QUOTE_TIME`).
3. **Grace.** If `durationSeconds ≤ graceMinutes × 60` (inclusive), the quote is **zero**:
   `graceApplied = true`, `lines = []`, `days = []`, `subtotalMinor = 0`, `minimumAdjustmentMinor = 0`, `taxableMinor = 0`, `taxMinor = 0`, `totalMinor = 0`.
   The minimum charge is **not** applied during grace. Grace is measured on the **whole stay**, not per day, and is all-or-nothing: once the stay exceeds grace, the full duration from `entryAt` is billed (grace minutes are not deducted from the first block). The 500-ms truncation to `durationSeconds` is deliberate: the boundary is `entryAt + graceMinutes`, checked with second precision.

## 10.4 Day Splitting and Rule Matching

A stay is split at **local midnight boundaries in the lot's timezone** into per-day segments:

- For each local calendar day `d` intersecting `[entryAt, exitAt)` (half-open: a day is included only if the overlap is at least 1 second), compute `dayStart = d 00:00` and `dayEnd = (d + 1) 00:00` in the lot timezone, then `overlap = [max(entryAt, dayStart), min(exitAt, dayEnd))`.
- Days are processed in ascending order. DST transitions (not applicable to `Asia/Kolkata`, but required for correctness in other zones) are handled by converting local boundaries through the IANA database rules (a 23- or 25-hour day yields 23 or 25 hours of real time).
- **Day type** is resolved once per local calendar day, with precedence **`HOLIDAY` > `WEEKEND` > `WEEKDAY`**: `HOLIDAY` if the local date is in the lot's holiday list; otherwise `WEEKEND` if the local day of week is Saturday or Sunday; otherwise `WEEKDAY`.
- Within a day, the overlap is split into **rule segments** at every `startMinute`/`endMinute` boundary of the rules matching `(slotType, resolvedDayType)` (rules with `dayType = resolvedDayType` or `dayType = ALL`), capped at local midnight. Each segment `[segStart, segEnd)` inherits the single rule whose window covers it. Validation guarantees exactly one rule covers each instant.

Example: with a `CAR`/`WEEKDAY` day rule `[07:00, 22:00)` and a night rule `[22:00, 07:00)` (expressed as two rules `[00:00, 07:00)` and `[22:00, 24:00)` or handled by explicit window splitting), a stay from 21:30 to 22:15 produces two segments: 21:30–22:00 under the day rule and 22:00–22:15 under the night rule. Window rules never wrap past midnight; the tariff editor represents overnight pricing as two windows on the same day type.

## 10.5 Block Rounding per Segment

For each segment with duration `segSeconds` and rule `R`:

```
blocks     = ceil(segSeconds / (R.blockMinutes × 60))
segMinor   = blocks × R.pricePerBlockMinor
```

Rounding is **up to the next started block, per segment**. A 61-minute stay under a 60-minute block rule is billed 2 blocks; a 70-minute stay that crosses a rule or midnight boundary is split first, and each part rounds up separately. Partial seconds are rounded up by using `segSeconds = floor(milliseconds / 1000)` or exact millisecond comparison `blocks = ceil(segMs / (blockMinutes × 60000))`; the reference implementation computes from milliseconds to avoid a 59.999 s segment being billed as 1 block when it is exactly 60 s. The worked examples use whole seconds.

Fee lines are emitted per segment as kind `TIME_BLOCK`:

```json
{
  "kind": "TIME_BLOCK",
  "day": "2026-12-20",
  "label": "EV · WEEKEND · 10:00–12:30 · 60-min blocks × 3 @ ₹50.00",
  "quantity": 3,
  "unitMinor": 5000,
  "amountMinor": 15000
}
```

Labels are informational; the priced fields are `quantity`, `unitMinor`, `amountMinor`, `day`, and the rule identity in the internal breakdown.

## 10.6 Daily Caps, Surcharges, and Minimum Charge

Processing each day `d`:

1. `timeRaw(d) = Σ segMinor` over all segments of the day.
2. `cap(d) = dailyCapMinor` for the slot type (`0` means no cap).
3. `timeCapped(d) = cap(d) > 0 ? min(timeRaw(d), cap(d)) : timeRaw(d)`.
   If `timeCapped(d) < timeRaw(d)`, append a `DAILY_CAP_ADJUSTMENT` line with `amountMinor = timeCapped(d) − timeRaw(d)` (negative) and label naming the cap. The cap applies **only to time charges**, never to surcharges, the minimum-charge top-up, or lost-ticket fees.
4. `surcharge(d) = max(R.surchargeMinor)` over rules that matched at least one segment on day `d` (all rules of the slot type carry the same value, so this is simply the slot type's surcharge). If `surcharge(d) > 0`, append a `SURCHARGE` line with `quantity = 1`, `unitMinor = surcharge(d)`, `amountMinor = surcharge(d)`. Surcharge accrues on every calendar day on which the vehicle occupies the slot (subject to the stay exceeding grace), including partial days.
5. `dayTaxable(d) = timeCapped(d) + surcharge(d)`; record a `DayBreakdown`.

After all days:

```
subtotalMinor            = Σ dayTaxable(d)                        // Σ timeCapped + Σ surcharge
minimumAdjustmentMinor   = max(0, minChargeMinor − subtotalMinor)  // skipped when graceApplied
taxableMinor             = subtotalMinor + minimumAdjustmentMinor  // = max(subtotalMinor, minChargeMinor)
```

If `minimumAdjustmentMinor > 0`, append a `MINIMUM_CHARGE_ADJUSTMENT` line with that amount and a label such as `"Minimum charge top-up (min ₹20.00)"`. The minimum compares against `subtotalMinor` **after** daily caps and **including** surcharges; caps can therefore reduce the taxable value below the minimum, and the minimum top-up restores it. The minimum is never applied to a grace-period stay (`graceApplied = true` keeps taxable at 0) and never to a lost-ticket charge.

## 10.7 Tax Calculation and Rounding

Tax is computed once on the final taxable value:

```
taxMinor = floor((taxableMinor × taxRateBps + 5000) / 10000)     // half-up, integer arithmetic
totalMinor = taxableMinor + taxMinor
```

`+ 5000` implements round-half-up of the division by 10 000 for non-negative amounts: `tax = (taxable × bps) / 10000`, with 0.5 minor units rounding upward. For 18% GST (`taxRateBps = 1800`), on taxable ₹80.00 (`8000` paise): `8000 × 1800 = 14,400,000`; `+ 5000 = 14,405,000`; `÷ 10000 = 1440.5`; floor = `1440` paise (`₹14.40`). Total = `9440` (`₹94.40`).

For GST-compliant receipts (intra-state supply) the tax is split into equal CGST and SGST halves: `cgstMinor = taxMinor ÷ 2` (integer division) and `sgstMinor = taxMinor − cgstMinor`, so the two always sum back to `taxMinor`. The split is a presentation concern on the receipt; the canonical quote exposes only `taxMinor` and `taxRateBps`.

## 10.8 Quote Determinism and `quoteHash`

`FeeQuote` includes everything needed to audit the charge: inputs (`entryAt`, `exitAt`, `durationSeconds`, `lostTicket`), flags (`graceApplied`), line items, per-day breakdown, totals, and `quoteHash`.

```
quoteHash = SHA-256 hex of UTF-8:
  "SPLS-FEE-V1|" + ticketCode + "|" + entryAt(ISO-8601 UTC) + "|" +
  (lostTicket ? "LOST" : "TIME") + "|" + taxableMinor + "|" + taxMinor + "|" +
  totalMinor + "|" + currency + "|" + taxRateBps
```

`quoteHash` deliberately excludes `computedAt` and `exitAt`, and covers only the priced outcome. A client that quotes at 10:59:58 and pays at 11:00:02 in the same billing block gets the same totals and the same hash, so its payment is accepted; if the extra time crosses a block, rule, day, or cap boundary and changes any amount, the hash changes and `POST /v1/payments` returns `409 QUOTE_CHANGED` with the fresh quote. The hash is a change detector, not a signature or secret (integrity is protected by server-side recomputation and authentication).

## 10.9 Algorithm Pseudocode

```ts
function quote(session: SessionView, snapshot: TariffSnapshot, at: Instant): FeeQuote {
  const exitAt = session.exitAt ?? at;
  const durationMs = Math.max(0, exitAt.getTime() - session.entryAt.getTime());
  const base = { sessionId: session.id, ticketCode: session.ticketCode, computedAt: at,
                 entryAt: session.entryAt, exitAt, durationMs,
                 currency: snapshot.currency, taxRateBps: snapshot.taxRateBps };

  // 1. Lost ticket replaces everything
  if (session.lostTicket) {
    const fee = snapshot.lostTicketFeeMinor;        // 50000
    const penalty = snapshot.lostTicketPenaltyMinor; // 20000
    return finalize(base, {
      lostTicket: true, graceApplied: false, days: [],
      lines: [
        line('LOST_TICKET_FEE', 'Lost ticket fee', 1, fee, fee),
        line('LOST_TICKET_PENALTY', 'Lost ticket penalty', 1, penalty, penalty),
      ],
      subtotalMinor: fee + penalty, minimumAdjustmentMinor: 0,
    });
  }

  // 2. Grace (whole stay, inclusive boundary)
  if (durationMs <= snapshot.graceMinutes * 60_000) {
    return finalize(base, { lostTicket: false, graceApplied: true, days: [], lines: [],
      subtotalMinor: 0, minimumAdjustmentMinor: 0 });   // taxable = 0, tax = 0
  }

  // 3. Split into local days, then rule segments
  const slotType = session.slotType;
  const days: DayBreakdown[] = [];
  const lines: FeeLine[] = [];
  let subtotalMinor = 0;

  for (const day of eachLocalDay(session.entryAt, exitAt, session.timezone)) {
    const dayType = resolveDayType(day.localDate, session.timezone, snapshot.holidays);
    const rules = snapshot.rulesFor(slotType, dayType);       // specific + ALL, non-overlapping, full coverage
    let timeRaw = 0;
    let surcharge = 0;

    for (const seg of splitByRuleWindows(day.overlap, rules, session.timezone)) {
      const blocks = ceilDiv(seg.durationMs, seg.rule.blockMinutes * 60_000);
      const amount = blocks * seg.rule.pricePerBlockMinor;
      timeRaw += amount;
      surcharge = Math.max(surcharge, seg.rule.surchargeMinor);
      lines.push(timeBlockLine(day.localDate, slotType, dayType, seg, blocks, amount));
    }

    const cap = snapshot.capFor(slotType);                    // 0 = uncapped
    const timeCapped = cap > 0 ? Math.min(timeRaw, cap) : timeRaw;
    if (timeCapped < timeRaw) {
      lines.push(adjustment('DAILY_CAP_ADJUSTMENT', day.localDate, timeCapped - timeRaw));
    }
    if (surcharge > 0) {
      lines.push(line('SURCHARGE', 'EV charging surcharge', 1, surcharge, surcharge, day.localDate));
    }
    const dayTaxable = timeCapped + surcharge;
    subtotalMinor += dayTaxable;
    days.push({ localDate: day.localDate, timeMinor: timeCapped, surchargeMinor: surcharge,
                capApplied: timeCapped < timeRaw, dayTaxableMinor: dayTaxable });
  }

  // 4. Minimum charge top-up (after caps and surcharges)
  const minimumAdjustmentMinor = Math.max(0, snapshot.minChargeMinor - subtotalMinor);
  if (minimumAdjustmentMinor > 0) {
    lines.push(line('MINIMUM_CHARGE_ADJUSTMENT', 'Minimum charge top-up', 1,
                    minimumAdjustmentMinor, minimumAdjustmentMinor));
  }
  return finalize(base, { lostTicket: false, graceApplied: false, days, lines,
    subtotalMinor, minimumAdjustmentMinor });
}

function finalize(base, calc): FeeQuote {
  const taxableMinor = calc.subtotalMinor + calc.minimumAdjustmentMinor;   // 0 for lost? see note
  const taxMinor = Math.floor((taxableMinor * base.taxRateBps + 5000) / 10000);
  const totalMinor = taxableMinor + taxMinor;
  const quote = { ...base, ...calc, taxableMinor, taxMinor, totalMinor };
  return { ...quote, quoteHash: quoteHash(quote) };
}
```

Note on `finalize` for the lost-ticket branch: `minimumAdjustmentMinor = 0`, `subtotalMinor = 70000`, so `taxableMinor = 70000`; the minimum-charge comparison is skipped entirely in that branch. For the grace branch, `subtotalMinor = 0` and `minimumAdjustmentMinor = 0`, so `taxableMinor = 0` even though the tariff's minimum is ₹20.

## 10.10 Fee Calculation Flow

[[figure:08-fee-calculation|Figure 10.1 — Fee calculation algorithm: lost-ticket and grace branches, local-day splitting, per-segment block rounding, daily cap, surcharges, minimum charge, and tax.|tall]]

## 10.11 Worked Examples (Reference Tariff STD-2026)

**Reference tariff STD-2026** — currency INR, `taxRateBps = 1800` (18% GST), `graceMinutes = 15`, `minChargeMinor = 2000` (₹20), lost ticket ₹500 + ₹200, `effectiveFrom 2026-04-01T00:00:00+05:30`:

| Slot type | Block | Price / block | Daily cap | Surcharge / day |
|-----------|-------|---------------|-----------|-----------------|
| `CAR` | 60 min | ₹40.00 (`4000`) | ₹400.00 (`40000`) | — |
| `EV` | 60 min | ₹50.00 (`5000`) | ₹500.00 (`50000`) | ₹20.00 (`2000`) |
| `MOTORCYCLE` | 60 min | ₹20.00 (`2000`) | ₹200.00 (`20000`) | — |
| `LARGE` | 60 min | ₹60.00 (`6000`) | ₹600.00 (`60000`) | — |

All four reference rules use `dayType = ALL`, window `[0, 1440)`; `2026-12-20` is a Sunday (weekend), `2026-12-19` a Saturday.

### Example 1 — Grace period (CAR, 12 minutes)

Entry `2026-12-20T04:30:00Z` (10:00 IST), exit `2026-12-20T04:42:00Z` (10:12 IST). `durationSeconds = 720 ≤ 900`.

| Step | Result |
|------|--------|
| Lost ticket? | No |
| Grace? | Yes (720 s ≤ 900 s) |
| Lines / days | `[]` / `[]` |
| Taxable / tax / total | `0` / `0` / `0` paise → **₹0.00** |

### Example 2 — Car parked 1 h 10 min (CAR, 70 minutes)

Entry `2026-12-20T04:30:00Z` (10:00 IST), exit `2026-12-20T05:40:00Z` (11:10 IST). `durationSeconds = 4200 > 900`, one local day (`2026-12-20`, Sunday → `WEEKEND`, matched by `dayType = ALL`), one segment 10:00–11:10.

| Step | Computation | Amount (minor) |
|------|-------------|----------------|
| Blocks | `ceil(4200 / 3600) = ceil(1.1667)` | `2` |
| Time charge | `2 × 4000` | `8000` |
| Daily cap | `min(8000, 40000)` — not reached | `8000` |
| Surcharge | none | `0` |
| Subtotal | `8000` | `8000` |
| Minimum charge | `max(8000, 2000)` — no top-up | `8000` |
| Tax (18%) | `(8000 × 1800 + 5000) ÷ 10000 = 1440` | `1440` |
| **Total** | `8000 + 1440` | **`9440` → ₹94.40** |

This matches the API examples in Section 8.4 (quote, payment, receipt).

### Example 3 — Electric car parked 2 h 30 min (EV, 150 minutes)

Entry `2026-12-20T04:30:00Z` (10:00 IST), exit `2026-12-20T07:00:00Z` (12:30 IST). `durationSeconds = 9000`, one local day, one segment 10:00–12:30.

| Step | Computation | Amount (minor) |
|------|-------------|----------------|
| Blocks | `ceil(9000 / 3600) = ceil(2.5)` | `3` |
| Time charge | `3 × 5000` | `15000` |
| Daily cap | `min(15000, 50000)` | `15000` |
| Surcharge | EV charging, per day | `2000` |
| Subtotal | `15000 + 2000` | `17000` |
| Minimum charge | `max(17000, 2000)` — no top-up | `17000` |
| Tax (18%) | `(17000 × 1800 + 5000) ÷ 10000 = 3060` | `3060` |
| **Total** | `17000 + 3060` | **`20060` → ₹200.60** |

### Example 4 — Large vehicle across two calendar days with daily cap (LARGE, 30 hours)

Entry `2026-12-19T02:30:00Z` (08:00 IST Saturday), exit `2026-12-20T08:30:00Z` (14:00 IST Sunday). `durationSeconds = 108000`. Split into two local days:

| Local day | Segment | Duration | Raw blocks | Raw time charge | Cap (`60000`) | `timeCapped` | Surcharge | `dayTaxable` |
|-----------|---------|----------|------------|-----------------|---------------|--------------|-----------|--------------|
| `2026-12-19` (Sat, WEEKEND) | 08:00–24:00 | 16 h | 16 | `16 × 6000 = 96000` | capped | `60000` | 0 | `60000` |
| `2026-12-20` (Sun, WEEKEND) | 00:00–14:00 | 14 h | 14 | `14 × 6000 = 84000` | capped | `60000` | 0 | `60000` |

Subtotal = `60000 + 60000 = 120000` (cap adjustments `−36000` and `−24000` appear as `DAILY_CAP_ADJUSTMENT` lines). Minimum charge: `max(120000, 2000)` — no top-up. Tax = `(120000 × 1800 + 5000) ÷ 10000 = 21600`. **Total = `141600` → ₹1,416.00.** Note that block rounding and caps apply per local day; the two `DAILY_CAP_ADJUSTMENT` lines keep the line sum equal to the taxable value.

### Example 5 — Lost ticket (any slot type, flat charge)

| Line kind | Label | Qty | Unit (minor) | Amount (minor) |
|-----------|-------|-----|--------------|----------------|
| `LOST_TICKET_FEE` | Lost ticket fee | 1 | 50000 | 50000 |
| `LOST_TICKET_PENALTY` | Lost ticket penalty | 1 | 20000 | 20000 |
| Subtotal = taxable | | | | `70000` |
| Tax (18%) | `(70000 × 1800 + 5000) ÷ 10000 = 12600` | | | `12600` |
| **Total** | | | | **`82600` → ₹826.00** |

Stay duration, grace, cap, and minimum charge are not applied. If the driver later produces the physical ticket before payment, an attendant can revert the lost-ticket flag (audited) and the normal time-based quote applies; after capture the charge is final.

### Example 6 — Time-window split (illustrative day/night tariff)

To show rule segmentation, consider an illustrative `CAR` tariff: day rule `[07:00, 22:00)` at ₹40 per 60-minute block, night rules `[00:00, 07:00)` and `[22:00, 24:00)` at ₹20 per 60-minute block, same cap and tax. Stay 21:30–22:15 on a weekday (`durationSeconds = 2700 > grace`):

| Segment | Matching rule | Duration | Blocks | Amount |
|---------|---------------|----------|--------|--------|
| 21:30–22:00 | day `[07:00, 22:00)` | 30 min | `ceil(30/60) = 1` | `1 × 4000 = 4000` |
| 22:00–22:15 | night `[22:00, 24:00)` | 15 min | `ceil(15/60) = 1` | `1 × 2000 = 2000` |

Subtotal = `6000`; cap not reached; minimum not triggered; tax = `(6000 × 1800 + 5000) ÷ 10000 = 1080`; **total = `7080` → ₹70.80**. Notice that rounding per segment charges two started blocks; a single all-day rule would have charged 1 block × ₹40 = ₹40.00 for the 45-minute stay. This consequence is intentional and is disclosed in the tariff preview shown to managers before activation.

## 10.12 Persistence and Lifecycle of a Quote

| Moment | Action | Stored artefact |
|--------|--------|-----------------|
| `GET …/quote` | `FeeCalculator.quote(session, snapshot, at)` computed on demand | Nothing persisted; deterministic and fast (< 1 ms CPU) |
| `POST /v1/payments` — pre-PSP | Fresh quote at `now`; compare with client's `amountMinor` and `quoteHash`; mismatch → `409 QUOTE_CHANGED` | Nothing stored on mismatch |
| Capture transaction | The fresh quote's totals are frozen into `parking_sessions.exit_at`, `amount_minor`; `payments.amount_minor`; `receipts.total_minor`, `tax_minor`; the full `FeeQuote` breakdown is rendered into the receipt document and PDF (`receipts.pdf_url`) | Session cut-off, payment, receipt, receipt PDF |
| Later retrieval | Receipt shows the captured breakdown; `GET /v1/tickets/{ticketCode}/quote` returns the frozen quote (recomputed from snapshot + stored `exit_at`, identical by determinism) | Reproducible from `tariff_snapshot` + `entry_at` + `exit_at` + `lost_ticket` |
| Audit / dispute | Reconciliation job re-runs `FeeCalculator` on stored inputs and asserts equality with `amount_minor` and `total_minor` | Discrepancy report (expected: none) |

Because `FeeCalculator` is pure and the session stores the snapshot, entry time, exit time, and lost-ticket flag, the original breakdown can always be regenerated; persisting the receipt document captures the presentation exactly as issued.

## 10.13 Edge Cases and Guarantees

| Case | Behaviour |
|------|-----------|
| Exit before entry (`at < entryAt`) | API rejects with `422 INVALID_QUOTE_TIME`; calculator clamps to zero duration |
| Exit exactly at `entryAt + graceMinutes` | Grace applies (inclusive `≤`) → ₹0.00 |
| Exit one second after grace | Full duration billed from `entryAt`; no grace deduction |
| Stay crosses midnight | Split into two local days; blocks, day type, caps, and surcharge computed per day |
| Exit exactly at local midnight | The new day has zero overlap and is not included |
| Long stay (> 24 h) | Every local day capped independently; surcharge on each occupied day |
| Cap lower than 1 block price | `timeCapped = cap`; cap adjustment line negative; minimum top-up applies afterwards if subtotal < minimum |
| Minimum greater than subtotal after caps | `MINIMUM_CHARGE_ADJUSTMENT` line brings taxable to the minimum; tax computed on topped-up value |
| Lost ticket | Flat ₹700 taxable; cap/minimum/grace ignored; no `days` |
| Lost ticket flag set, then payment attempt inside grace | Still ₹826.00 (lost-ticket branch precedes grace) |
| Tariff changed while parked | Irrelevant: snapshot captured at entry is used |
| EV parked in `CAR` slot | Billed at `CAR` rule and `CAR` cap/surcharge |
| Currency mismatch or unknown slot type | Impossible by snapshot validation; calculator throws `INVALID_TARIFF_SNAPSHOT` (500-class configuration error, payment blocked) |
| Rounding | Only block count is rounded up; tax rounded half-up once via integer arithmetic; no other rounding |
