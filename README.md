# Smart Parking Lot System — Low-Level Design

[![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-22.x-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16-4169E1?logo=postgresql&logoColor=white)](https://www.postgresql.org/)
[![Draw.io](https://img.shields.io/badge/Diagrams-draw.io-F08705?logo=diagramsdotnet&logoColor=white)](https://www.drawio.com/)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

A complete low-level design (LLD) for a multi-floor smart parking facility, with a
TypeScript reference implementation planned as a follow-up phase.

**📄 Read the design document: [`Smart-Parking-Lot-LLD-Design.pdf`](Smart-Parking-Lot-LLD-Design.pdf)**

---

## What this project covers

The design specifies a production-grade parking platform: automated entry and exit,
compatible-slot allocation, transparent fee calculation, payments, reservations,
occupancy analytics, and the concurrency controls needed to guarantee that a slot
is never assigned twice.

| # | Section |
|---|---------|
| 1 | Introduction and problem statement |
| 2 | Functional and non-functional requirements |
| 3 | Use case diagram |
| 4 | High-level architecture |
| 5 | UML class diagram |
| 6 | Class attributes and methods |
| 7 | Database ER diagram |
| 8 | REST API documentation with sample requests and responses |
| 9 | Parking allocation algorithm |
| 10 | Fee calculation logic |
| 11 | Sequence diagrams for entry and exit |
| 12 | Concurrency handling |

Appendices cover design decisions, assumptions, error codes, and a glossary.

## Design highlights

- **Modular monolith** with bounded contexts, designed to split into services later.
- **PostgreSQL as the source of truth**, with `SELECT … FOR UPDATE SKIP LOCKED`,
  partial unique indexes, and an exclusion constraint for reservations.
- **Weighted allocation scoring** across distance, floor, slot fit, and zone load.
- **Immutable tariff snapshots** so a ticket is always billed against the prices in
  force when the vehicle entered.
- **Transactional outbox** for reliable domain events and at-least-once delivery.
- **Idempotency keys** on entry, payment, and exit endpoints.
- **Money in integer minor units** (paise) with explicit rounding rules.

## Diagrams

All diagrams are authored in draw.io. Sources live in [`docs/diagrams/`](docs/diagrams/);
exported SVGs are embedded in the PDF.

| Diagram | Source |
|---------|--------|
| Use case | [`01-use-case.drawio`](docs/diagrams/01-use-case.drawio) |
| High-level architecture | [`02-architecture.drawio`](docs/diagrams/02-architecture.drawio) |
| UML class diagram | [`03-class-diagram.drawio`](docs/diagrams/03-class-diagram.drawio) |
| Database ER diagram | [`04-er-diagram.drawio`](docs/diagrams/04-er-diagram.drawio) |
| Sequence — entry | [`05-sequence-entry.drawio`](docs/diagrams/05-sequence-entry.drawio) |
| Sequence — exit | [`06-sequence-exit.drawio`](docs/diagrams/06-sequence-exit.drawio) |
| Allocation algorithm | [`07-allocation-flow.drawio`](docs/diagrams/07-allocation-flow.drawio) |
| Fee calculation | [`08-fee-calculation.drawio`](docs/diagrams/08-fee-calculation.drawio) |

## Repository layout

```
.
├── Smart-Parking-Lot-LLD-Design.pdf   # generated document
├── docs/
│   ├── src/                           # Markdown source, one file per section
│   ├── diagrams/                      # .drawio sources + exported .svg
│   └── api/openapi.yaml               # OpenAPI 3.1 contract
├── tools/docs/                        # PDF build pipeline and print styles
└── package.json
```

## Rebuilding the PDF

Requirements: Node.js 22+, Google Chrome, and draw.io Desktop (for SVG export).

```bash
npm install
npm run docs:diagrams   # export .drawio -> .svg
npm run docs:build      # render the PDF
```

The build script concatenates the Markdown sections, renders print-quality HTML,
and uses headless Chrome to produce the final PDF with a cover, table of contents,
page numbers, and PDF bookmarks.

## Target stack

The design targets, and the Phase 2 implementation will use:

- **Runtime:** Node.js 22, TypeScript 5, Express 5
- **Database:** PostgreSQL 16 with explicit SQL for locking-sensitive paths
- **Validation:** Zod
- **Testing:** Vitest, Supertest, Testcontainers
- **Local environment:** Docker Compose

## Roadmap

- [x] **Phase 1 — Design:** requirements, diagrams, API contract, algorithms,
      concurrency strategy, and PDF.
- [ ] **Phase 2 — Core backend:** vehicle entry, slot allocation, exit, fee
      calculation, payments, and concurrency integration tests.
- [ ] **Phase 3 — Operations:** reservations, occupancy dashboard, reporting,
      and deployment manifests.

## Author

**Raju Yadav** — backend engineering and low-level design.

## License

[MIT](LICENSE)
