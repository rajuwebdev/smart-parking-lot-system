# 8. REST API Design

## 8.1 Conventions

| Aspect | Rule |
|--------|------|
| Base URL | `https://api.smartparking.example/v1` (version in path; breaking changes require `/v2`) |
| Format | JSON UTF-8 (`application/json`), camelCase property names; errors as `application/problem+json` (RFC 9457) |
| Timestamps | ISO 8601 in UTC with `Z` suffix (`2026-12-20T05:40:00Z`); clients never send local times except when creating tariffs (minute-of-day integers) |
| Money | Integer minor units (`amountMinor`, `taxableMinor`, `taxMinor`, `totalMinor`) plus ISO-4217 `currency`; `₹94.40` is `9440` and `"INR"` |
| Durations | Integer seconds (`durationSeconds`, `holdMinutes`, `graceMinutes`) |
| Identifiers | UUIDs for internal resources; opaque `ticketCode` and `receiptNumber` for humans |
| Request tracing | Clients may send `X-Request-Id`; the API always returns `X-Request-Id` and includes it in Problem Details as `traceId` |
| Idempotency | `Idempotency-Key` header **required** on `POST /v1/entries`, `/v1/payments`, `/v1/exits`, `/v1/reservations`; optional on cancel/refund/commands. Response carries `Idempotent-Replayed: true` when replayed |
| Auth | OAuth 2.0 bearer JWT (`Authorization: Bearer …`), short-lived access tokens, scopes per role and per lot (`lotIds` claim) |
| Pagination | Cursor pagination: `?limit=50&cursor=<opaque>`; response `data[]` + `pageInfo { nextCursor, hasMore }` |
| Caching | Read endpoints return `Cache-Control: no-store` for ticket/quote/payment data; occupancy may set `max-age=2` |
| Rate limits | Per subject and route class: device 20 req/s, driver 10 req/s, staff 20 req/s; `429 RATE_LIMITED` + `Retry-After` |
| Payload limits | 64 KB request bodies; webhook bodies up to 256 KB |

## 8.2 Authentication and Authorisation Matrix

| Endpoint | Allowed roles / scopes | Notes |
|----------|------------------------|-------|
| `POST /v1/entries` | `DEVICE` (gate/kiosk) or `ATTENDANT` | Scoped to the gate's lot; a device token is bound to one gate `deviceId` |
| `GET /v1/tickets/{ticketCode}` | `DRIVER` (owner session), `DEVICE`, `ATTENDANT`, `MANAGER` | Driver tokens are bound to the session/ticket they own |
| `GET /v1/tickets/{ticketCode}/quote` | `DRIVER`, `DEVICE`, `ATTENDANT` | Quote is read-only |
| `POST /v1/tickets/{ticketCode}/lost-ticket` | `ATTENDANT` | Writes audit record with actor and reason |
| `POST /v1/payments` | `DRIVER`, `DEVICE`, `ATTENDANT` | `CASH` is accepted only from `ATTENDANT` at a terminal |
| `GET /v1/payments/{paymentId}` / `GET /v1/payments/{paymentId}/receipt` | `DRIVER` (own), `ATTENDANT`, `FINANCE` | Receipt PDF via `Accept: application/pdf` |
| `POST /v1/exits` | `DEVICE` (exit kiosk/gate) or `ATTENDANT` | Exit gate must belong to the session's lot |
| `POST /v1/webhooks/payments/{provider}` | `PSP_WEBHOOK` (HMAC signature, no bearer token) | Signature verified over raw body; replay window ±5 min |
| `POST /v1/reservations` | `DRIVER` (authenticated app user) | Reservation is linked to the driver's vehicle |
| `GET /v1/reservations/{reservationId}` / `POST …/cancel` | `DRIVER` (owner), `ATTENDANT` | — |
| `GET /v1/occupancy` | `MANAGER`, `ATTENDANT`, `FINANCE` | Read model, ≤ 5 s stale |
| `GET/POST /v1/admin/tariffs`, `GET /v1/admin/tariffs/{id}`, `POST …/activate`, `POST …/retire` | `MANAGER`, `ADMIN` | Lot-scoped |
| `PATCH /v1/admin/slots/{slotId}/status` | `MANAGER`, `ATTENDANT` | Audit reason required |
| `POST /v1/admin/gates/{gateCode}/commands`, `GET /v1/admin/gates/{gateCode}/events` | `ATTENDANT`, `MANAGER` | Force-open requires a reason; audit logged |
| `GET /v1/admin/reports/revenue`, `GET /v1/admin/reports/occupancy` | `FINANCE`, `MANAGER` | Read replica, CSV via `Accept: text/csv` |

## 8.3 Endpoint Catalogue

| # | Method & path | Purpose | Success | Principal errors |
|---|---------------|---------|---------|------------------|
| 1 | `POST /v1/entries` | Register entry, allocate slot, issue ticket | `201 Created` | `400`, `409 NO_VACANCY`, `409 SLOT_CONTENTION`, `409 VEHICLE_ALREADY_INSIDE`, `409 IDEMPOTENCY_IN_PROGRESS`, `422 IDEMPOTENCY_MISMATCH`, `422 RESERVATION_INVALID`, `409 SLOT_UNAVAILABLE`, `410 HOLD_EXPIRED` |
| 2 | `GET /v1/tickets/{ticketCode}` | Ticket and session status | `200 OK` | `404 TICKET_NOT_FOUND` |
| 3 | `GET /v1/tickets/{ticketCode}/quote` | Current or frozen fee quote | `200 OK` | `404 TICKET_NOT_FOUND`, `409 SESSION_CLOSED` (quote available from receipt instead) |
| 4 | `POST /v1/tickets/{ticketCode}/lost-ticket` | Mark lost ticket, return flat-fee quote | `200 OK` | `404`, `409 PAYMENT_ALREADY_CAPTURED`, `422 PLATE_MISMATCH` |
| 5 | `POST /v1/payments` | Pay for parking (sync capture or async pending) | `201 Created` (sync) / `202 Accepted` (async) | `402 PAYMENT_DECLINED`, `409 QUOTE_CHANGED`, `409 PAYMENT_PENDING`, `409 SESSION_ALREADY_CLOSED`, `422 IDEMPOTENCY_MISMATCH`, `504 PSP_TIMEOUT` |
| 6 | `GET /v1/payments/{paymentId}` | Payment status and receipt reference | `200 OK` | `404 PAYMENT_NOT_FOUND` |
| 7 | `GET /v1/payments/{paymentId}/receipt` | Receipt JSON or PDF | `200 OK` | `404`, `409 PAYMENT_NOT_CAPTURED` |
| 8 | `POST /v1/exits` | Confirm exit, close session, release slot | `200 OK` | `409 PAYMENT_REQUIRED` (carries quote), `409 PAYMENT_PENDING`, `409 SESSION_ALREADY_CLOSED`, `409 SESSION_EXCEPTION` |
| 9 | `POST /v1/webhooks/payments/{provider}` | PSP async outcome notification | `200 OK` | `401 INVALID_WEBHOOK_SIGNATURE`, `404 PAYMENT_NOT_FOUND` |
| 10 | `POST /v1/reservations` | Create slot hold | `201 Created` | `409 SLOT_UNAVAILABLE`, `422 INVALID_TIME_RANGE`, `422 NO_COMPATIBLE_SLOT` |
| 11 | `GET /v1/reservations/{reservationId}` | Reservation status | `200 OK` | `404 RESERVATION_NOT_FOUND` |
| 12 | `POST /v1/reservations/{reservationId}/cancel` | Cancel hold | `200 OK` | `404`, `409 RESERVATION_NOT_ACTIVE` |
| 13 | `GET /v1/occupancy` | Live occupancy by lot/floor/zone/slot type | `200 OK` | `403` |
| 14 | `GET /v1/admin/tariffs` | List tariff versions | `200 OK` | — |
| 15 | `POST /v1/admin/tariffs` | Create draft tariff with rules | `201 Created` | `422 TARIFF_INVALID`, `422 IDEMPOTENCY_MISMATCH` |
| 16 | `GET /v1/admin/tariffs/{tariffId}` | Tariff with rules | `200 OK` | `404 TARIFF_NOT_FOUND` |
| 17 | `POST /v1/admin/tariffs/{tariffId}/activate` | Validate, activate, retire previous | `200 OK` | `409 TARIFF_NOT_DRAFT`, `422 TARIFF_INVALID` |
| 18 | `POST /v1/admin/tariffs/{tariffId}/retire` | Retire an active tariff | `200 OK` | `409 TARIFF_NOT_ACTIVE`, `409 NO_OTHER_ACTIVE_TARIFF` |
| 19 | `PATCH /v1/admin/slots/{slotId}/status` | Block / out-of-service / restore a slot | `200 OK` | `409 SLOT_OCCUPIED`, `409 INVALID_SLOT_TRANSITION`, `422 REASON_REQUIRED` |
| 20 | `POST /v1/admin/gates/{gateCode}/commands` | Manual open/close or retry (UC-18) | `202 Accepted` | `409 GATE_OFFLINE`, `422 REASON_REQUIRED` |
| 21 | `GET /v1/admin/gates/{gateCode}/events` | Recent gate events for exception handling | `200 OK` | `404 GATE_NOT_FOUND` |
| 22 | `GET /v1/admin/reports/revenue` / `…/occupancy` | Finance/operations reports (JSON or CSV) | `200 OK` | `422 INVALID_REPORT_RANGE` |

The machine-readable contract is [`docs/api/openapi.yaml`](../api/openapi.yaml) (OpenAPI 3.1.0), which is validated in CI against Zod schemas and used for contract tests.

## 8.4 Request and Response Examples

All examples use the reference tariff **STD-2026** (Section 10.7) and the timezone `Asia/Kolkata`.

### 8.4.1 Register entry — `POST /v1/entries`

```http
POST /v1/entries HTTP/1.1
Host: api.smartparking.example
Authorization: Bearer eyJhbGciOiJFUzI1NiIs...
Idempotency-Key: entry-7f3c1a9e-4b2d-4c8e-9a51-0d2f6b7c8e11
Content-Type: application/json
X-Request-Id: 3f0c9a52-8c1b-4f5e-9a70-1d2e3f4a5b6c

{
  "plateNumber": "KA 01 AB 1234",
  "gateCode": "ENTRY-1",
  "vehicleType": "CAR",
  "powerType": "EV",
  "reservationCode": null
}
```

```http
HTTP/1.1 201 Created
Location: /v1/tickets/TKT7F3K9Q2M4XZ
Idempotent-Replayed: false
X-Request-Id: 3f0c9a52-8c1b-4f5e-9a70-1d2e3f4a5b6c
Content-Type: application/json

{
  "sessionId": "01933b7e-6a2f-7c3d-9b41-5f0e2d8c7a10",
  "ticketCode": "TKT7F3K9Q2M4XZ",
  "status": "ACTIVE",
  "vehicle": {
    "plateNumber": "KA01AB1234",
    "vehicleType": "CAR",
    "powerType": "EV"
  },
  "slot": {
    "slotId": "01933b7d-0c11-7a02-8e13-4b5c6d7e8f90",
    "slotCode": "EV-01-07",
    "slotType": "EV",
    "floor": "Level 1",
    "zoneCode": "EV-A"
  },
  "entryGateCode": "ENTRY-1",
  "entryAt": "2026-12-20T04:30:00Z",
  "tariff": { "tariffId": "01932f10-1111-7aaa-8bbb-ccccddddeeee", "name": "STD-2026" },
  "currency": "INR",
  "links": {
    "self": "/v1/tickets/TKT7F3K9Q2M4XZ",
    "quote": "/v1/tickets/TKT7F3K9Q2M4XZ/quote"
  }
}
```

Replaying the same request with the same `Idempotency-Key` returns the identical body and status with `Idempotent-Replayed: true`. Reusing the key with a different body returns `422 IDEMPOTENCY_MISMATCH`.

### 8.4.2 No vacancy — `POST /v1/entries`

```http
HTTP/1.1 409 Conflict
Content-Type: application/problem+json
X-Request-Id: 6b1e2d3c-4a5f-4e7d-8c9b-0a1b2c3d4e5f

{
  "type": "https://errors.smartparking.example/no-vacancy",
  "title": "No compatible slot available",
  "status": 409,
  "code": "NO_VACANCY",
  "detail": "No AVAILABLE slot of type CAR or EV in lot LOTS-01 could be locked after 3 attempts.",
  "instance": "/v1/entries",
  "traceId": "6b1e2d3c-4a5f-4e7d-8c9b-0a1b2c3d4e5f",
  "meta": { "lotId": "01932f00-aaaa-7bbb-8ccc-ddddeeeeffff", "requestedTypes": ["EV", "CAR"] }
}
```

### 8.4.3 Ticket lookup — `GET /v1/tickets/{ticketCode}`

```http
GET /v1/tickets/TKT7F3K9Q2M4XZ HTTP/1.1
Authorization: Bearer eyJhbGciOiJFUzI1NiIs...
```

```json
{
  "sessionId": "01933b7e-6a2f-7c3d-9b41-5f0e2d8c7a10",
  "ticketCode": "TKT7F3K9Q2M4XZ",
  "status": "PAYMENT_PENDING",
  "vehicle": { "plateNumber": "KA01AB1234", "vehicleType": "CAR", "powerType": "EV" },
  "slot": { "slotId": "01933b7d-0c11-7a02-8e13-4b5c6d7e8f90", "slotCode": "EV-01-07", "slotType": "EV", "floor": "Level 1", "zoneCode": "EV-A" },
  "entryGateCode": "ENTRY-1",
  "exitGateCode": null,
  "entryAt": "2026-12-20T04:30:00Z",
  "exitAt": "2026-12-20T05:41:07Z",
  "lostTicket": false,
  "tariff": { "tariffId": "01932f10-1111-7aaa-8bbb-ccccddddeeee", "name": "STD-2026", "taxRateBps": 1800 },
  "amountMinor": 9440,
  "currency": "INR",
  "payment": {
    "paymentId": "01933b80-3d4e-7f50-8a61-9b0c1d2e3f40",
    "status": "CAPTURED",
    "method": "UPI",
    "amountMinor": 9440,
    "capturedAt": "2026-12-20T05:41:07Z",
    "receiptNumber": "RCPT/2026-27/000123"
  },
  "links": { "quote": "/v1/tickets/TKT7F3K9Q2M4XZ/quote", "receipt": "/v1/payments/01933b80-3d4e-7f50-8a61-9b0c1d2e3f40/receipt" }
}
```

### 8.4.4 Fee quote — `GET /v1/tickets/{ticketCode}/quote`

Optional query parameter `at` (ISO 8601, default `now`, not before `entryAt`, not in the future beyond 5 s clock skew). For an `ACTIVE` session the quote is computed at `at`; for `PAYMENT_PENDING`/`CLOSED` the stored capture cut-off and amount are used, so the quote is stable.

```json
{
  "sessionId": "01933b7e-6a2f-7c3d-9b41-5f0e2d8c7a10",
  "ticketCode": "TKT7F3K9Q2M4XZ",
  "computedAt": "2026-12-20T05:40:00Z",
  "entryAt": "2026-12-20T04:30:00Z",
  "exitAt": "2026-12-20T05:40:00Z",
  "durationSeconds": 4200,
  "graceApplied": false,
  "lostTicket": false,
  "currency": "INR",
  "taxRateBps": 1800,
  "lines": [
    {
      "kind": "TIME_BLOCK",
      "day": "2026-12-20",
      "label": "CAR · WEEKEND · 10:00–11:10 · 60-min blocks × 2 @ ₹40.00",
      "quantity": 2,
      "unitMinor": 4000,
      "amountMinor": 8000
    }
  ],
  "days": [
    { "localDate": "2026-12-20", "timeMinor": 8000, "surchargeMinor": 0, "capApplied": false, "dayTaxableMinor": 8000 }
  ],
  "subtotalMinor": 8000,
  "minimumAdjustmentMinor": 0,
  "taxableMinor": 8000,
  "taxMinor": 1440,
  "totalMinor": 9440,
  "quoteHash": "c4f1e8d2a7b90e3f5d6c7b8a9e0f1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f"
}
```

A 12-minute stay within the 15-minute grace period returns `"graceApplied": true`, empty `lines`/`days`, and all amounts `0`. A lost-ticket session returns `"lostTicket": true` with lines `LOST_TICKET_FEE` (50000) and `LOST_TICKET_PENALTY` (20000), `taxableMinor: 70000`, `taxMinor: 12600`, `totalMinor: 82600`.

### 8.4.5 Pay for parking — `POST /v1/payments`

```http
POST /v1/payments HTTP/1.1
Authorization: Bearer eyJhbGciOiJFUzI1NiIs...
Idempotency-Key: pay-2d9b7c1e-6f3a-4b8c-9d1e-7a6b5c4d3e2f
Content-Type: application/json

{
  "ticketCode": "TKT7F3K9Q2M4XZ",
  "method": "UPI",
  "currency": "INR",
  "amountMinor": 9440,
  "quoteHash": "c4f1e8d2a7b90e3f5d6c7b8a9e0f1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f"
}
```

**Synchronous capture (card / cash):**

```http
HTTP/1.1 201 Created
Location: /v1/payments/01933b80-3d4e-7f50-8a61-9b0c1d2e3f40
Idempotent-Replayed: false
Content-Type: application/json

{
  "paymentId": "01933b80-3d4e-7f50-8a61-9b0c1d2e3f40",
  "status": "CAPTURED",
  "amountMinor": 9440,
  "currency": "INR",
  "method": "UPI",
  "pspReferenceMasked": "••••4821",
  "capturedAt": "2026-12-20T05:41:07Z",
  "receiptNumber": "RCPT/2026-27/000123",
  "receipt": {
    "receiptNumber": "RCPT/2026-27/000123",
    "taxableMinor": 8000,
    "taxMinor": 1440,
    "totalMinor": 9440,
    "issuedAt": "2026-12-20T05:41:07Z",
    "pdfUrl": "/v1/payments/01933b80-3d4e-7f50-8a61-9b0c1d2e3f40/receipt?format=pdf"
  },
  "session": {
    "ticketCode": "TKT7F3K9Q2M4XZ",
    "status": "PAYMENT_PENDING",
    "exitAt": "2026-12-20T05:41:07Z"
  }
}
```

The server always recomputes the quote at `now` using the session's tariff snapshot. If `amountMinor` or `quoteHash` does not match the fresh quote, it returns `409 QUOTE_CHANGED` with the new quote in `meta.quote` and charges nothing. Because `quoteHash` covers only the priced outcome (§10.8), a payment made seconds later in the same billing block still matches even though `exitAt` has advanced.

**Asynchronous method (UPI collect / net banking):**

```http
HTTP/1.1 202 Accepted
Content-Type: application/json

{
  "paymentId": "01933b81-5e6f-7a80-9b12-3c4d5e6f7a80",
  "status": "PENDING",
  "amountMinor": 9440,
  "currency": "INR",
  "method": "NETBANKING",
  "session": { "ticketCode": "TKT7F3K9Q2M4XZ", "status": "ACTIVE" },
  "links": {
    "payment": "/v1/payments/01933b81-5e6f-7a80-9b12-3c4d5e6f7a80",
    "authorizationUrl": "https://psp.example/pay/abc123"
  }
}
```

The session stays `ACTIVE` until the PSP webhook confirms capture. Polling `GET /v1/payments/{paymentId}` returns `PENDING`, then `CAPTURED` or `FAILED`.

**Declined payment:**

```http
HTTP/1.1 402 Payment Required
Content-Type: application/problem+json

{
  "type": "https://errors.smartparking.example/payment-declined",
  "title": "Payment declined",
  "status": 402,
  "code": "PAYMENT_DECLINED",
  "detail": "The PSP declined the charge (insufficient funds). The session remains ACTIVE and the slot remains occupied.",
  "instance": "/v1/payments",
  "traceId": "b1c2d3e4-f5a6-4b7c-8d9e-0f1a2b3c4d5e",
  "meta": { "paymentId": "01933b82-6f70-7b81-8c23-4d5e6f7a8b90", "pspReason": "insufficient_funds", "retryable": true }
}
```

### 8.4.6 PSP webhook — `POST /v1/webhooks/payments/{provider}`

```http
POST /v1/webhooks/payments/razorpay HTTP/1.1
X-PSP-Signature: t=1797745320,v1=9c1f0a7e5d3b2c4a6e8f0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d
X-PSP-Timestamp: 1797745320
Content-Type: application/json

{
  "id": "evt_20261220_9f8e7d6c",
  "type": "payment.captured",
  "createdAt": "2026-12-20T05:41:08Z",
  "data": {
    "paymentId": "01933b81-5e6f-7a80-9b12-3c4d5e6f7a80",
    "pspReference": "pay_Q9x8Y7z6W5v4",
    "amountMinor": 9440,
    "currency": "INR",
    "method": "NETBANKING",
    "status": "CAPTURED"
  }
}
```

```http
HTTP/1.1 200 OK
Content-Type: application/json

{ "received": true, "eventId": "evt_20261220_9f8e7d6c", "outcome": "CAPTURED" }
```

The handler verifies the HMAC-SHA256 signature over `${timestamp}.${rawBody}` using the provider secret, rejects timestamps older than 5 minutes or newer than 60 seconds, dedupes by provider event ID, then runs the capture transaction. Duplicate events return `200` with the original outcome; events for already-captured payments are acknowledged without re-capture; unknown payment IDs return `404` (so the PSP keeps retrying per its policy until investigation). A `payment.failed` event marks the pending payment `FAILED` and leaves the session `ACTIVE`.

### 8.4.7 Confirm exit — `POST /v1/exits`

```http
POST /v1/exits HTTP/1.1
Authorization: Bearer eyJhbGciOiJFUzI1NiIs...
Idempotency-Key: exit-8a7b6c5d-4e3f-4a2b-9c1d-0e9f8a7b6c5d
Content-Type: application/json

{
  "ticketCode": "TKT7F3K9Q2M4XZ",
  "exitGateCode": "EXIT-2"
}
```

```http
HTTP/1.1 200 OK
Idempotent-Replayed: false
Content-Type: application/json

{
  "ticketCode": "TKT7F3K9Q2M4XZ",
  "sessionId": "01933b7e-6a2f-7c3d-9b41-5f0e2d8c7a10",
  "status": "CLOSED",
  "exitAt": "2026-12-20T05:41:07Z",
  "closedAt": "2026-12-20T05:44:20Z",
  "exitGateCode": "EXIT-2",
  "slot": {
    "slotId": "01933b7d-0c11-7a02-8e13-4b5c6d7e8f90",
    "slotCode": "EV-01-07",
    "status": "AVAILABLE"
  },
  "payment": {
    "paymentId": "01933b80-3d4e-7f50-8a61-9b0c1d2e3f40",
    "status": "CAPTURED",
    "method": "UPI",
    "amountMinor": 9440
  },
  "receiptNumber": "RCPT/2026-27/000123"
}
```

`exitAt` is the billing cut-off (set when payment was captured); `closedAt` is the moment the exit was confirmed and the slot released. The barrier command is emitted asynchronously from the outbox after commit.

**Unpaid exit:**

```http
HTTP/1.1 409 Conflict
Content-Type: application/problem+json

{
  "type": "https://errors.smartparking.example/payment-required",
  "title": "Payment required before exit",
  "status": 409,
  "code": "PAYMENT_REQUIRED",
  "detail": "The session is ACTIVE and has no captured payment. Pay the current quote before requesting exit.",
  "instance": "/v1/exits",
  "traceId": "c2d3e4f5-a6b7-4c8d-9e0f-1a2b3c4d5e6f",
  "meta": { "ticketCode": "TKT7F3K9Q2M4XZ", "quote": { "totalMinor": 9440, "currency": "INR", "taxMinor": 1440, "taxableMinor": 8000, "quoteHash": "c4f1e8d2a7b90e3f5d6c7b8a9e0f1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f" } }
}
```

**Exit while asynchronous payment is still pending:**

```http
HTTP/1.1 409 Conflict
Content-Type: application/problem+json
Retry-After: 2

{
  "type": "https://errors.smartparking.example/payment-pending",
  "title": "Payment is still pending",
  "status": 409,
  "code": "PAYMENT_PENDING",
  "detail": "Payment 01933b81-5e6f-7a80-9b12-3c4d5e6f7a80 has not been confirmed by the PSP yet. Retry after it is captured.",
  "instance": "/v1/exits",
  "traceId": "d3e4f5a6-b7c8-4d9e-8f0a-2b3c4d5e6f7a",
  "meta": { "paymentId": "01933b81-5e6f-7a80-9b12-3c4d5e6f7a80", "status": "PENDING" }
}
```

### 8.4.8 Lost ticket — `POST /v1/tickets/{ticketCode}/lost-ticket`

```http
POST /v1/tickets/TKT7F3K9Q2M4XZ/lost-ticket HTTP/1.1
Authorization: Bearer <attendant token>
Idempotency-Key: lost-1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d
Content-Type: application/json

{
  "plateNumber": "KA01AB1234",
  "reason": "Driver lost printed QR ticket; plate verified at exit lane by attendant."
}
```

```json
{
  "ticketCode": "TKT7F3K9Q2M4XZ",
  "lostTicket": true,
  "currency": "INR",
  "taxRateBps": 1800,
  "lines": [
    { "kind": "LOST_TICKET_FEE", "label": "Lost ticket fee", "quantity": 1, "unitMinor": 50000, "amountMinor": 50000 },
    { "kind": "LOST_TICKET_PENALTY", "label": "Lost ticket penalty", "quantity": 1, "unitMinor": 20000, "amountMinor": 20000 }
  ],
  "days": [],
  "subtotalMinor": 70000,
  "minimumAdjustmentMinor": 0,
  "taxableMinor": 70000,
  "taxMinor": 12600,
  "totalMinor": 82600,
  "quoteHash": "7a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b",
  "replacementTicket": { "ticketCode": "TKT7F3K9Q2M4XZ", "watermark": "REPLACEMENT", "printUrl": "/v1/tickets/TKT7F3K9Q2M4XZ/print?copy=replacement" }
}
```

### 8.4.9 Create reservation — `POST /v1/reservations`

```http
POST /v1/reservations HTTP/1.1
Authorization: Bearer <driver token>
Idempotency-Key: res-4f5e6d7c-8b9a-4c1d-9e2f-3a4b5c6d7e8f
Content-Type: application/json

{
  "plateNumber": "KA01AB1234",
  "slotType": "EV",
  "slotId": null,
  "startsAt": "2026-12-21T04:00:00Z",
  "holdMinutes": 15
}
```

```http
HTTP/1.1 201 Created
Location: /v1/reservations/01933c10-7a8b-7c9d-8e0f-1a2b3c4d5e6f
Idempotent-Replayed: false
Content-Type: application/json

{
  "reservationId": "01933c10-7a8b-7c9d-8e0f-1a2b3c4d5e6f",
  "reservationCode": "RSV-7K3M9Q2X4T6Z",
  "status": "HELD",
  "vehicle": { "plateNumber": "KA01AB1234", "vehicleType": "CAR", "powerType": "ELECTRIC" },
  "slot": { "slotId": "01933b7d-0c11-7a02-8e13-4b5c6d7e8f90", "slotCode": "EV-01-07", "slotType": "EV", "floor": "Level 1", "zoneCode": "EV-A" },
  "startsAt": "2026-12-21T04:00:00Z",
  "expiresAt": "2026-12-21T04:15:00Z",
  "holdMinutes": 15,
  "createdAt": "2026-12-20T18:02:11Z"
}
```

`reservationCode` is a checksummed encoding of `reservationId` (no extra database column). If `slotId` is supplied it must be compatible and inside the lot; otherwise the allocation policy picks the best currently available slot whose active holds do not overlap `[startsAt, expiresAt)`. Overlapping holds fail with `409 SLOT_UNAVAILABLE`.

### 8.4.10 Occupancy — `GET /v1/occupancy`

```http
GET /v1/occupancy?lotId=01932f00-aaaa-7bbb-8ccc-ddddeeeeffff HTTP/1.1
Authorization: Bearer <manager token>
```

```json
{
  "lotId": "01932f00-aaaa-7bbb-8ccc-ddddeeeeffff",
  "generatedAt": "2026-12-20T05:45:00Z",
  "projectionLagSeconds": 1.2,
  "totals": { "total": 240, "available": 61, "occupied": 171, "blocked": 5, "outOfService": 3, "occupancyPct": 71.3 },
  "byFloor": [
    { "floorId": "01932f01-bbbb-7ccc-8ddd-eeeeffff0000", "level": 0, "name": "Ground", "available": 12, "occupied": 60, "blocked": 2, "outOfService": 0, "occupancyPct": 83.3 }
  ],
  "byZone": [
    { "zoneId": "01932f02-cccc-7ddd-8eee-ffff00001111", "floorLevel": 1, "code": "EV-A", "purpose": "EV_CHARGING", "available": 4, "occupied": 26, "blocked": 0, "outOfService": 0, "occupancyPct": 86.7 }
  ],
  "bySlotType": [
    { "slotType": "CAR", "available": 30, "occupied": 110, "blocked": 4, "outOfService": 1 },
    { "slotType": "EV", "available": 21, "occupied": 39, "blocked": 1, "outOfService": 2 },
    { "slotType": "MOTORCYCLE", "available": 8, "occupied": 16, "blocked": 0, "outOfService": 0 },
    { "slotType": "LARGE", "available": 2, "occupied": 6, "blocked": 0, "outOfService": 0 }
  ]
}
```

### 8.4.11 Tariff administration

```http
POST /v1/admin/tariffs HTTP/1.1
Authorization: Bearer <manager token>
Idempotency-Key: tariff-std-2027-draft-001
Content-Type: application/json

{
  "lotId": "01932f00-aaaa-7bbb-8ccc-ddddeeeeffff",
  "name": "STD-2027",
  "currency": "INR",
  "taxRateBps": 1800,
  "graceMinutes": 15,
  "minChargeMinor": 2000,
  "rules": [
    { "slotType": "CAR",        "dayType": "ALL", "startMinute": 0, "endMinute": 1440, "blockMinutes": 60, "pricePerBlockMinor": 4000, "dailyCapMinor": 40000, "surchargeMinor": 0 },
    { "slotType": "EV",         "dayType": "ALL", "startMinute": 0, "endMinute": 1440, "blockMinutes": 60, "pricePerBlockMinor": 5000, "dailyCapMinor": 50000, "surchargeMinor": 2000 },
    { "slotType": "MOTORCYCLE", "dayType": "ALL", "startMinute": 0, "endMinute": 1440, "blockMinutes": 60, "pricePerBlockMinor": 2000, "dailyCapMinor": 20000, "surchargeMinor": 0 },
    { "slotType": "LARGE",      "dayType": "ALL", "startMinute": 0, "endMinute": 1440, "blockMinutes": 60, "pricePerBlockMinor": 6000, "dailyCapMinor": 60000, "surchargeMinor": 0 }
  ]
}
```

```http
HTTP/1.1 201 Created
Location: /v1/admin/tariffs/01933d20-8b9c-7d0e-9f1a-2b3c4d5e6f70
Content-Type: application/json

{
  "tariffId": "01933d20-8b9c-7d0e-9f1a-2b3c4d5e6f70",
  "lotId": "01932f00-aaaa-7bbb-8ccc-ddddeeeeffff",
  "name": "STD-2027",
  "status": "DRAFT",
  "currency": "INR",
  "taxRateBps": 1800,
  "graceMinutes": 15,
  "minChargeMinor": 2000,
  "effectiveFrom": null,
  "effectiveTo": null,
  "rules": [ "…same four rules with generated ruleId values…" ],
  "createdAt": "2026-12-20T06:00:00Z"
}
```

- `POST /v1/admin/tariffs/{tariffId}/activate` returns `200 OK` with `status: "ACTIVE"`, `effectiveFrom: now`; the previously active tariff is retired in the same transaction with `effectiveTo = now`. Validation failure returns `422 TARIFF_INVALID` listing `errors[]` with JSON Pointer paths. Activating a draft is idempotent if it is already active and no newer active tariff exists; otherwise `409 TARIFF_NOT_DRAFT`.
- `POST /v1/admin/tariffs/{tariffId}/retire` returns `200 OK` with `status: "RETIRED"`, `effectiveTo: now`; retiring the only active tariff requires `{ "force": true }` from `ADMIN` and is otherwise `409 NO_OTHER_ACTIVE_TARIFF`.
- Active tariffs are immutable: editing produces a new draft; the retired/active rows are never updated except status/effectiveTo. In-flight sessions keep their snapshot.

### 8.4.12 Slot status and gate exceptions

```http
PATCH /v1/admin/slots/01932f0a-1234-7abc-8def-0123456789ab/status HTTP/1.1
Authorization: Bearer <attendant token>
Content-Type: application/json

{ "status": "BLOCKED", "reason": "Water leak near slot; maintenance work until 14:00." }
```

```json
{
  "slotId": "01932f0a-1234-7abc-8def-0123456789ab",
  "slotCode": "A-00-12",
  "status": "BLOCKED",
  "currentSessionId": null,
  "version": 7,
  "updatedAt": "2026-12-20T06:10:00Z",
  "updatedBy": "attendant:01932e00-…"
}
```

Allowed transitions: `AVAILABLE → BLOCKED`, `AVAILABLE → OUT_OF_SERVICE`, `BLOCKED → OUT_OF_SERVICE`, `BLOCKED/OUT_OF_SERVICE → AVAILABLE`. Anything from `OCCUPIED` returns `409 SLOT_OCCUPIED`.

```http
POST /v1/admin/gates/EXIT-2/commands HTTP/1.1
Authorization: Bearer <attendant token>
Idempotency-Key: gatecmd-9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d
Content-Type: application/json

{ "action": "OPEN", "reason": "Barrier did not respond to automatic open; vehicle verified on loop detector.", "ticketCode": "TKT7F3K9Q2M4XZ" }
```

```http
HTTP/1.1 202 Accepted
Content-Type: application/json

{ "commandId": "01933e30-9c0d-7e1f-8a2b-3c4d5e6f7a80", "gateCode": "EXIT-2", "action": "OPEN", "status": "QUEUED", "issuedAt": "2026-12-20T06:12:30Z" }
```

The command is appended to the outbox with a deterministic `commandId`; the gate consumer retries until the device acknowledges, and every attempt/ack is recorded in `gate_events`. `GET /v1/admin/gates/{gateCode}/events?limit=50` returns recent events with `eventType`, `sessionId`, `plate`, `payload`, `occurredAt`.

## 8.5 Status Codes

| Code | Meaning in this API |
|------|---------------------|
| `200 OK` | Successful read or state transition (ticket, quote, exit, cancel, activate, retire, patch) |
| `201 Created` | Resource created synchronously (entry, captured payment, reservation, draft tariff) |
| `202 Accepted` | Async work queued (async payment awaiting PSP, gate command) |
| `400 Bad Request` | Malformed JSON or missing required header such as `Idempotency-Key` |
| `401 Unauthorized` | Missing/invalid token or invalid webhook signature |
| `402 Payment Required` | PSP declined the charge |
| `403 Forbidden` | Authenticated but lacking role/scope/lot access |
| `404 Not Found` | Unknown ticket, payment, reservation, tariff, gate |
| `409 Conflict` | Business-state conflict: `NO_VACANCY`, `VEHICLE_ALREADY_INSIDE`, `SLOT_UNAVAILABLE`, `QUOTE_CHANGED`, `PAYMENT_REQUIRED`, `PAYMENT_PENDING`, `SESSION_ALREADY_CLOSED`, `IDEMPOTENCY_IN_PROGRESS`, `SLOT_OCCUPIED`, `TARIFF_NOT_DRAFT`, etc. |
| `410 Gone` | `HOLD_EXPIRED` (reservation expired) |
| `422 Unprocessable Entity` | Validation failure, `IDEMPOTENCY_MISMATCH`, `RESERVATION_INVALID`, `PLATE_MISMATCH`, `TARIFF_INVALID` |
| `429 Too Many Requests` | Rate limited; `Retry-After` present |
| `500 Internal Server Error` | Unexpected error; safe to retry with the same `Idempotency-Key` |
| `503 Service Unavailable` | Dependency unavailable or overloaded; `Retry-After` present |
| `504 Gateway Timeout` | PSP or gate device timed out (`PSP_TIMEOUT`, `GATE_TIMEOUT`) |

## 8.6 Error Model (RFC 9457 Problem Details)

Every non-2xx response uses `Content-Type: application/problem+json` with these members:

| Member | Type | Description |
|--------|------|-------------|
| `type` | URI | Stable documentation link derived from `code` (`https://errors.smartparking.example/<kebab-code>`) |
| `title` | string | Short, human-readable summary, stable per `code` |
| `status` | integer | HTTP status code (duplicated for clients that only read the body) |
| `code` | string | Machine-readable error code from Appendix B |
| `detail` | string | Human-readable explanation specific to this occurrence; safe to display to staff, localisable |
| `instance` | string | Request path (and query where helpful) |
| `traceId` | string | Equals `X-Request-Id` response header |
| `errors` | array | For `422` validation: `{ "pointer": "/plateNumber", "code": "INVALID_FORMAT", "message": "…" }` |
| `meta` | object | Structured, endpoint-specific context: `quote` for `PAYMENT_REQUIRED`/`QUOTE_CHANGED`, `paymentId`/`pspReason` for declines, `requestedTypes` for `NO_VACANCY` |

Rules: internal stack traces, SQL, PSP raw payloads, and secrets never appear in Problem Details. `Retry-After` is set on `429`, `503`, `504`, `409 IDEMPOTENCY_IN_PROGRESS`, and `409 PAYMENT_PENDING`.

## 8.7 Idempotency Semantics

1. **Scope.** The key is scoped to `(caller subject, HTTP method, route template)`. A key used on `/v1/entries` cannot collide with the same key on `/v1/payments`; the database primary key is `${scope}:${key}`.
2. **Claim.** Before executing business logic, the handler inserts an `idempotency_keys` row with `request_hash = SHA-256(canonical JSON body)`, `status = IN_PROGRESS` and `expires_at = now() + 24 h`. The insert uses `INSERT … ON CONFLICT DO NOTHING RETURNING key`.
3. **Replay.** If the row exists with a completed response (`status_code` set) and the same `request_hash`, the API returns the stored status and body with `Idempotent-Replayed: true` and touches nothing else. If the hash differs, the API returns `422 IDEMPOTENCY_MISMATCH`.
4. **In flight.** If the row exists as `IN_PROGRESS`, the second request briefly waits (up to 1 s) for completion; if still running it returns `409 IDEMPOTENCY_IN_PROGRESS` with `Retry-After: 1`. It never starts a second business transaction.
5. **Atomic completion.** The stored response is written in the same database transaction as the business effect. If the handler fails with a 4xx/5xx, the key is released (row deleted or marked `FAILED` with no stored success) so the client may retry with the same key.
6. **Required endpoints.** Entry, payment, exit, and reservation creation reject requests without `Idempotency-Key` with `400 IDEMPOTENCY_KEY_REQUIRED`. Key format: 16–128 characters from `[A-Za-z0-9_-]`.
7. **PSP calls.** Each payment attempt sends its own `payments.idempotency_key` (derived from the request key) to the PSP, so an API retry after a PSP timeout cannot double-charge at the provider either.

## 8.8 Versioning, Deprecation, and Compatibility

- URI major version `/v1`; additive fields and new optional enum values may ship within `v1`. Clients must ignore unknown fields and tolerate unknown enum values in read models (except `status` on state machines, which uses documented values).
- Breaking changes (removing/renaming fields, changing meaning of a status, tightening validation) require `/v2` and a documented overlap window of at least 90 days with `Deprecation`/`Sunset` headers.
- Webhook payloads carry a `type` and versioned `data` object; new event types do not break existing consumers, and old event types are kept for at least 12 months.
- The OpenAPI document is the contract of record; CI fails if implementation responses in contract tests deviate from it.

## 8.9 OpenAPI 3.1 Artefact

The full machine-readable specification lives at [`docs/api/openapi.yaml`](../api/openapi.yaml). It defines all 23 operations above, reusable schemas (`EntryRequest`, `EntryResponse`, `Ticket`, `FeeQuote`, `PaymentRequest`, `PaymentResponse`, `ExitRequest`, `ExitResponse`, `ReservationRequest`, `Reservation`, `OccupancyResponse`, `TariffRequest`, `Tariff`, `SlotStatusPatch`, `Problem`, `ValidationProblem`), security schemes (`bearerAuth`, `webhookSignature`), and shared parameters (`IdempotencyKey`, `TicketCode`, `RequestId`). Contract tests load it, validate example payloads, and compare live responses from Vitest/Supertest runs for the happy paths and the error catalogue.
