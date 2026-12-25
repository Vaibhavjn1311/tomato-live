# Tomato Live — Order Dispatch & Live Tracking Backend

A production-style, single-service backend for real-time food delivery dispatch and live tracking — built with **Node.js 24**, **TypeScript**, **Fastify 5**, and zero-dependency built-in **`node:sqlite`**. It also ships with a role-scoped live dashboard UI at **`/`** and interactive Swagger / OpenAPI docs at **`/docs`**.

---

## Table of Contents

- [Overview & Key Capabilities](#overview--key-capabilities)
- [Architecture](#architecture)
- [Project Structure](#project-structure)
- [Order Lifecycle & State Machine](#order-lifecycle--state-machine)
- [Deep Dive: Core Engineering Decisions](#deep-dive-core-engineering-decisions)
  - [Preventing Double Assignment](#1-preventing-double-assignment-under-parallel-dispatch)
  - [Strict Rider Capacity](#2-strict-rider-capacity-enforcement)
  - [Late Accepts After the 30s Timeout](#3-what-happens-when-a-rider-accepts-after-the-30s-timeout)
  - [Scaling Location Writes & Nearest-Rider Queries](#4-scaling-location-writes--nearest-rider-queries)
  - [Async Dispatch Worker](#5-async-dispatch-worker-never-inside-the-http-request)
  - [Payment Webhook Verification & Replay Defense](#6-payment-webhook-verification--replay-defense)
  - [Live SSE Tracking & Dynamic ETA](#7-live-sse-tracking--dynamic-eta)
  - [Grounded AI Support (Gemini Tool Calling)](#8-grounded-ai-support-gemini-tool-calling)
- [Bonus Features](#bonus-features)
- [Complete API Reference](#complete-api-reference)
- [Automated Evaluation Test Hooks](#automated-evaluation-test-hooks)
- [Role-Scoped Frontend Studio (`/`)](#role-scoped-frontend-studio-)
- [Quick Start (Local)](#quick-start-local)
- [Testing & Simulator](#testing--simulator)
- [Environment Variables](#environment-variables)
- [Deployment (Docker / Render / Railway)](#deployment-docker--render--railway)
- [Production Hardening Notes](#production-hardening-notes)

---

## Overview & Key Capabilities

| Area | Requirement | Implementation |
| --- | --- | --- |
| **M1** | Auth, RBAC, validation, error format | HS256 JWT (`customer`, `restaurant`, `rider`, `admin`), `scrypt` password hashing, Zod validation, consistent `{ "error": { "code", "message", "details?" } }` envelope |
| **M2** | Order state machine & idempotency | Strict transitions (`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` + role-scoped `CANCELLED`), `Idempotency-Key` on `POST /api/orders` |
| **M3** | Rider locations & offline detection | In-process `0.01°` spatial grid index with `O(1)` updates and automatic 60-second offline eviction |
| **M4** | Async dispatch under concurrency | Durable SQLite `dispatch_jobs` + wakeup queue worker, 30s offer window, next-rider fallback, zero double assignment, capacity enforcement |
| **M5** | Live tracking & ETA | `GET /api/orders/:id/track` SSE stream pushing `snapshot`, `status`, and `location` events with continuously recomputed ETA |
| **M6** | Signed payment webhooks | Raw-body HMAC-SHA256 verification (`timingSafeEqual`), ±300s timestamp replay guard, `event.id` deduplication, payment gate before `ACCEPTED` |
| **M7** | Grounded AI support | `POST /api/support/ask` powered by Gemini (`@google/genai`) function calling over live DB state + ops delay classification (`GET /api/support/delays`) |
| **G1** | Race-condition integration tests | 9 end-to-end tests including 5-way parallel accept race, 30s timeout expiry, and 100-rider / 200-order concurrency stress test |
| **G2** | Simulator script | `scripts/simulate.ts` drives 100 moving riders and 200 concurrent orders over HTTP |
| **Bonus** | Batching, surge, rate limiting | 2-order route batching, dynamic demand/supply surge radius & multiplier, sliding-window per-bucket rate limiting |

---

## Architecture

Tomato Live runs as a single modular deployable with **no external database dependencies** (no Postgres, Redis, or Mongo required).

```
                        ┌────────────────────────────────────┐
  Customers / UI   ───► │  Fastify 5 HTTP API & OpenAPI      ├──► /docs (Swagger UI)
  Restaurants      ───► │  • HS256 JWT + Role Guards         ├──► /     (Role-Scoped UI)
  Riders (5s GPS)  ───► │  • Zod Validation + Error Envelope │
  Eval Harness     ───► │  • Sliding-Window Rate Limiter     │
                        │  • Raw-Body HMAC Webhook Verifier  │
                        └───┬──────────────┬──────────────┬──┘
                            │              │              │
             ┌──────────────▼──┐   ┌───────▼──────┐  ┌────▼──────────────┐
             │ SQLite (WAL)    │   │ Spatial Grid │  │ SSE Tracking Hub  │
             │ BEGIN IMMEDIATE │   │ Index        │  │ + Dynamic ETA     │
             │ orders, events, │   │ 0.01° cells  │  │ /orders/:id/track │
             │ offers, jobs    │   │ 60s TTL      │  │                   │
             └──────▲──────────┘   └───────▲──────┘  └───────────────────┘
                    │                      │
             ┌──────┴──────────────────────┴──────┐
             │   Async Dispatch Worker            │
             │   • Wakeup Queue + 1s poll sweep   │
             │   • Expires 30s timed-out offers   │
             │   • Surge-expanded radius search   │
             │   • Route batching scoring         │
             └────────────────────────────────────┘
```

### Request Flow (Order to Delivery)
1. **Customer** calls `POST /api/orders` with `Idempotency-Key` → order saved in `PLACED` / `payment_status: PENDING`.
2. **Payment provider** sends signed `POST /api/payments/webhook` (`payment.succeeded`) → verified atomically → `payment_status: SUCCEEDED`.
3. **Restaurant** calls `POST /api/orders/:id/status` with `{ "status": "ACCEPTED" }` (blocked until paid), then `{ "status": "READY" }`.
4. Marking `READY` inserts a `dispatch_jobs` row in the same SQL transaction and signals the in-process `DispatchQueue` via `setImmediate` — HTTP returns immediately.
5. **Async Dispatch Worker** wakes up, queries the spatial index for nearest online riders with spare capacity (within the surge-adjusted radius), checks route batching compatibility for riders carrying 1 order, and creates a single **30-second `PENDING` offer**.
6. **Rider** polls `GET /api/riders/:id/offers` and calls `POST /api/riders/:id/offers/:offerId/accept` (or `/decline`).
   - On decline or 30s timeout, the worker marks the offer `DECLINED`/`EXPIRED` and re-offers to the next nearest eligible rider.
7. **Customer** subscribes to `GET /api/orders/:id/track` (SSE) and receives real-time status changes, rider coordinates, and updated ETA on every GPS ping.
8. **Rider** transitions `READY → PICKED_UP → DELIVERED`, freeing rider capacity and setting `eta_seconds = 0`.

---

## Project Structure

```
.
├── src/
│   ├── server.ts                  # Bootstraps app, background workers & graceful shutdown
│   ├── app.ts                     # Fastify wiring, raw-body parser, error handler, static UI
│   ├── config.ts                  # Typed env loader with safe defaults
│   ├── errors.ts                  # AppError & consistent error envelope helpers
│   ├── types.ts                   # Shared records, DTOs & order serializer
│   ├── db/
│   │   ├── schema.ts              # SQLite schema & partial unique constraints
│   │   └── database.ts            # node:sqlite wrapper with BEGIN IMMEDIATE & SAVEPOINT tx
│   ├── plugins/
│   │   ├── openapi.ts             # Swagger / OpenAPI config at /docs
│   │   └── rateLimit.ts           # Sliding-window per-bucket rate limiter
│   └── modules/
│       ├── auth/                  # HS256 JWT, scrypt hashing, auth/role middleware, routes
│       ├── orders/                # State machine, idempotent order creation, audit timeline
│       ├── payments/              # Raw-body HMAC-SHA256 verification & idempotent webhook
│       ├── geo/                   # Haversine/bearing math, 0.01° spatial grid, surge service
│       ├── dispatch/              # Queue, worker, route batching, offer accept/decline
│       ├── tracking/              # Dynamic ETA calculator & SSE broadcast hub
│       ├── support/               # Gemini function-calling agent & grounded DB tools
│       ├── eval/                  # Env-gated /api/eval/actors hook
│       └── health/                # /health with live geo, dispatch & tracking metrics
├── public/                        # Role-scoped live studio UI (index.html, styles.css, app.js)
├── scripts/
│   ├── seed.ts                    # Idempotent local demo data seeder
│   └── simulate.ts                # 100-rider / 200-order HTTP concurrency simulator
├── tests/
│   └── integration.test.ts        # 9 comprehensive integration & race-condition tests
├── Dockerfile                     # Multi-stage Node 24 Alpine image
├── render.yaml                    # Render Blueprint deployment config
└── .env.example                   # Sample environment configuration
```

---

## Order Lifecycle & State Machine

Enforced in [`src/modules/orders/stateMachine.ts`](src/modules/orders/stateMachine.ts):

| From | To | Allowed Roles | Preconditions / Side Effects |
| --- | --- | --- | --- |
| *(new)* | `PLACED` | `customer`, `admin` | Requires `Idempotency-Key` header; creates initial ETA & `promised_at` |
| `PLACED` | `ACCEPTED` | `restaurant`, `admin` | **Requires `payment_status === 'SUCCEEDED'`** (`409 PAYMENT_REQUIRED` otherwise) |
| `PLACED` | `CANCELLED` | `customer`, `restaurant`, `admin` | Owner-scoped; cancels any pending jobs/offers |
| `ACCEPTED` | `READY` | `restaurant`, `admin` | Atomically inserts durable `dispatch_jobs` row & wakes async worker |
| `ACCEPTED` | `CANCELLED` | `restaurant`, `admin` | Terminal state |
| `READY` | `PICKED_UP` | `rider`, `admin` | **Requires assigned rider** (`409 RIDER_NOT_ASSIGNED`); only assigned rider allowed |
| `READY` | `CANCELLED` | `restaurant`, `admin` | Frees assigned rider capacity if already assigned; cancels pending offers |
| `PICKED_UP` | `DELIVERED` | `rider`, `admin` | Terminal state; frees rider capacity & sets `eta_seconds = 0` |

Any other transition (such as `PLACED → READY` or mutating `DELIVERED` / `CANCELLED`) returns **`409 Conflict`** with `INVALID_STATE_TRANSITION` and the list of legal next states.

---

## Deep Dive: Core Engineering Decisions

*(Key walkthrough topics covered directly from the implementation.)*

### 1. Preventing Double Assignment Under Parallel Dispatch
Defense in depth at **both** the database schema layer and transaction layer:
1. **Partial unique index in SQLite** ([`src/db/schema.ts`](src/db/schema.ts)):
   ```sql
   CREATE UNIQUE INDEX idx_one_pending_offer_per_order
     ON dispatch_offers(order_id) WHERE status = 'PENDING';
   ```
   Even if two worker ticks overlap, the database itself forbids two simultaneous `PENDING` offers for the same order.
2. **Write-serialized `BEGIN IMMEDIATE` transaction** ([`src/modules/dispatch/service.ts`](src/modules/dispatch/service.ts)):
   ```sql
   UPDATE orders
   SET rider_id = ?, batch_id = ?, eta_seconds = ?, updated_at = ?
   WHERE id = ? AND status = 'READY' AND rider_id IS NULL
   ```
   The server checks `changes === 1`. Under a 5-way simultaneous `POST /accept` race, exactly **1** request commits with `200 OK` and the other **4** receive `409 Conflict`.

### 2. Strict Rider Capacity Enforcement
Inside the same `BEGIN IMMEDIATE` accept transaction, the server computes the authoritative active load directly from `orders` rather than trusting a cached counter:
```sql
SELECT COUNT(*) AS cnt FROM orders
WHERE rider_id = ? AND status IN ('READY', 'PICKED_UP')
```
If `activeCount >= rider.capacity`, the offer is cancelled, the order is re-queued for another rider, and the endpoint responds with **`409 RIDER_AT_CAPACITY`**. The dispatch worker also skips riders where `activeOrders + pendingOffers >= capacity`.

### 3. What Happens When a Rider Accepts After the 30s Timeout?
- Every offer persists an absolute `expires_at = offered_at + 30_000` timestamp.
- The dispatch worker sweeps expired offers every second (`DISPATCH_POLL_INTERVAL_MS`), flips them to `EXPIRED`, records an `OFFER_EXPIRED` audit event, and moves the job back to `RETRY` so the next nearest rider immediately receives an offer.
- If the slow rider calls `POST /api/riders/:id/offers/:offerId/accept` after `expires_at`:
  - Inside the transaction, it lazily transitions any still-`PENDING` overdue offer to `EXPIRED`, re-enqueues the order if unassigned, and returns **`409 OFFER_EXPIRED`**.
- `GET /api/riders/:id/offers` also expires overdue offers before returning, so clients never see stale offers.

### 4. Scaling Location Writes & Nearest-Rider Queries
[`src/modules/geo/locationStore.ts`](src/modules/geo/locationStore.ts) implements a Redis-GEO-style **in-process spatial grid index**:
- The city is partitioned into **`0.01° × 0.01°` cells** (~1.1 km).
- Each `POST /api/riders/:id/location` ping updates the rider's coordinates in a `Map<riderId, LiveRiderLocation>` and moves the rider between cell `Set` buckets in **`O(1)` time**, persisting the latest row to SQLite (WAL mode).
- Nearest-rider queries compute only the bounding grid cells covering `radiusKm` (`neighborCellKeys`), scan just those small buckets, apply exact **Haversine distance filtering**, and sort ascending.
- **60-second offline cutoff**: a background sweep (`RIDER_LOCATION_SWEEP_MS = 5000`) evicts any rider whose `last_seen_at` is older than `60_000 ms`, removing them from the spatial index and marking `is_online = 0` in SQLite. Reads also enforce freshness lazily.
- *Scaling beyond a single node*: the `LocationStore` and `DispatchQueue` interfaces are isolated modules, making it straightforward to swap them for Redis `GEOADD`/`GEOSEARCH` and BullMQ/Kafka when horizontally scaling multiple instances.

### 5. Async Dispatch Worker (Never Inside the HTTP Request)
- When a restaurant transitions an order to `READY`, the HTTP handler commits both the order update **and** a `dispatch_jobs` row (`status = 'PENDING'`) in one transaction, calls `dispatchQueue.enqueue(orderId)` (which emits via `setImmediate`), and immediately returns `200 OK`.
- Dispatch execution never blocks the HTTP request thread.
- Because jobs are stored in SQLite, any `PENDING` / `RETRY` / stale `PROCESSING` jobs automatically resume after a server restart.

### 6. Payment Webhook Verification & Replay Defense
[`src/modules/payments/webhook.ts`](src/modules/payments/webhook.ts) protects `POST /api/payments/webhook`:
1. **Exact raw body preservation**: Fastify's custom JSON content-type parser saves the exact `Buffer` on `req.rawBody` before parsing JSON (so whitespace/key-order differences never break signatures).
2. **Header parsing**: extracts `t=<unix seconds>` and `v1=<64-char hex sha256>` from `X-Signature`.
3. **Replay protection**: rejects timestamps outside `±WEBHOOK_TOLERANCE_SECONDS` (default `300s`) with `401 SIGNATURE_EXPIRED`.
4. **Constant-time HMAC check**: computes `HMAC-SHA256(secret, "<t>.<rawBody>")` and compares with `crypto.timingSafeEqual` (`401 INVALID_SIGNATURE` on mismatch).
5. **Amount check & idempotency**: rejects underpayments (`400 PAYMENT_AMOUNT_MISMATCH`) and deduplicates by primary key `payment_events.event_id` — duplicate deliveries safely return `200 { "received": true, "duplicate": true }`.

### 7. Live SSE Tracking & Dynamic ETA
- `GET /api/orders/:id/track` opens a Server-Sent Events stream (accepts `Authorization: Bearer <jwt>` or `?token=<jwt>` for native browser `EventSource`).
- Sends an immediate `snapshot` event on connect, keep-alive comment heartbeats every 15s, `status` events on every order/payment/assignment change, and `location` events on every GPS ping from the assigned rider.
- ETA ([`src/modules/tracking/eta.ts`](src/modules/tracking/eta.ts)) blends observed rider speed (`60%`) with city average (`40%`), applies a `1.25×` road factor over Haversine distance, factors in surge congestion (`+15%` per `1.0x` surge above baseline), and adds a configurable stop penalty (`180s`) for batched orders.

### 8. Grounded AI Support (Gemini Tool Calling)
[`src/modules/support/gemini.ts`](src/modules/support/gemini.ts) uses `@google/genai` at `temperature: 0` with strict grounding instructions and 5 real-data tools:
- `get_order_status` — live status, payment state, ETA, promised time, `is_late`
- `get_order_timeline` — chronological audit events
- `get_rider_live_location` — rider GPS, speed, online/offline state, seconds since last ping
- `get_dispatch_history` — queue attempts, retry errors, offer history (expired/declined/accepted)
- `record_delay_classification` — persists a structured ops classification (`ON_TIME`, `PAYMENT_PENDING`, `RESTAURANT_PREP_DELAY`, `NO_RIDERS_AVAILABLE`, `RIDER_OFFER_TIMEOUT`, `RIDER_OFFLINE`, `TRAFFIC_OR_DISTANCE`, `CANCELLED`, `UNKNOWN`) with severity (`LOW`/`MEDIUM`/`HIGH`) and summary

If `GEMINI_API_KEY` is not configured, the endpoint honestly returns **`503 AI_PROVIDER_NOT_CONFIGURED`** rather than fabricating an answer.

---

## Bonus Features

1. **Route Batching (up to 2 orders per rider)** — [`src/modules/dispatch/batching.ts`](src/modules/dispatch/batching.ts)
   - Allows an already-assigned rider with spare capacity (`active_orders === 1 && capacity >= 2`) to pick up a second order when pickups are close (`≤ 2 km`) and either dropoff bearings align (`≤ 75°`) or added route detour is small (`≤ 3 km`). Both orders receive a shared `batch_id`.
2. **Surge-Aware Assignment** — [`src/modules/geo/surge.ts`](src/modules/geo/surge.ts)
   - Measures unassigned demand (`ACCEPTED`/`READY` orders) vs. available online riders in a 3 km neighborhood. Scales `surge_multiplier` (`1.0x → 1.25x → 1.5x → 2.0x → 2.5x`), dynamically expands the search radius up to `12 km`, and prioritizes high-surge/oldest-waiting orders. Query via `GET /api/surge`.
3. **Sliding-Window Rate Limiting** — [`src/plugins/rateLimit.ts`](src/plugins/rateLimit.ts)
   - Per-route buckets (`default`, `location`, `support`) keyed by authenticated JWT `sub` (or client IP when unauthenticated). Returns `429 Too Many Requests` with `Retry-After`, `X-RateLimit-Limit`, and `X-RateLimit-Remaining` headers.
   - `POST /api/payments/webhook` uses the high-capacity `location` bucket (`2400 req/min`) so bursty webhook tests aren't throttled.

---

## Complete API Reference

Interactive docs with pre-filled request schemas and examples are available at **`/docs`**.

### System & Discovery
| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| `GET` | `/health` | Public | Liveness, config flags & live geo/dispatch/tracking metrics |
| `GET` | `/docs` | Public | Swagger / OpenAPI UI (`/docs/json` for raw spec) |
| `GET` | `/api/restaurants` | Public | List available restaurants and coordinates |
| `GET` | `/api/surge` | Public | Active surge zone multipliers (optional `?lat=&lng=`) |

### Auth (`M1`)
| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| `POST` | `/api/auth/register` | Public | Register `customer`, `restaurant`, `rider`, or `admin` |
| `POST` | `/api/auth/login` | Public | Authenticate and receive a JWT |
| `GET` | `/api/auth/me` | Any JWT | Return current user profile (+ `restaurant` / `rider` info) |

### Orders (`M2`)
| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| `POST` | `/api/orders` | `customer`, `admin` | Create order (**requires `Idempotency-Key` header**) |
| `GET` | `/api/orders` | Any JWT | List orders scoped to caller's role (optional `?status=&limit=`) |
| `GET` | `/api/orders/:id` | Owner / `admin` | Get order JSON (always includes `id`, `status`, `total`) |
| `POST` | `/api/orders/:id/status` | Role-scoped | Transition order status according to state machine |
| `GET` | `/api/orders/:id/events` | Owner / `admin` | Chronological audit event timeline |

### Rider Locations & Dispatch (`M3`, `M4`)
| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| `POST` | `/api/riders/:id/location` | `rider`, `admin` | Ingest GPS ping (`lat`, `lng`, optional `heading`, `speed_kmh`) |
| `GET` | `/api/riders/:id/location` | Any JWT | Latest coordinates, online status, load & capacity |
| `GET` | `/api/riders/:id/offers` | `rider`, `admin` | Returns `{ "offers": [{ "offer_id", "order_id", ... }] }` |
| `POST` | `/api/riders/:id/offers/:offerId/accept` | `rider`, `admin` | Atomically accept offer (enforces timeout, uniqueness, capacity) |
| `POST` | `/api/riders/:id/offers/:offerId/decline` | `rider`, `admin` | Decline offer and immediately re-dispatch |
| `GET` | `/api/dispatch/status` | `admin` | Async worker queue & offer metrics |

### Realtime Tracking, Payments & AI Support (`M5`, `M6`, `M7`)
| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| `GET` | `/api/orders/:id/track` | Owner / `admin` | SSE stream (`snapshot`, `status`, `location` + live ETA) |
| `POST` | `/api/payments/webhook` | HMAC header | Verify `X-Signature` & process payment idempotently |
| `POST` | `/api/support/ask` | Any JWT | Grounded Gemini Q&A (non-admins must supply `order_id`) |
| `GET` | `/api/support/delays` | `admin` | List recorded ops delay classifications |

---

## Automated Evaluation Test Hooks

These contracts match the evaluation specification exactly:

1. **`POST /api/eval/actors`** *(enabled when `ENABLE_EVAL_HOOKS=true`; returns `404` otherwise)*
   - Request: `{ "riders": n, "restaurants": n, "customers": n, "near": { "lat", "lng" }, "rider_capacity": 2 }`
   - Response: `{ "riders": [{ "id", "token", "capacity" }], "restaurants": [{ "id", "token" }], "customers": [{ "id", "token" }] }`
2. **`GET /api/riders/:id/offers`**
   - Response includes `{ "offers": [{ "offer_id", "order_id", ... }] }`
3. **`POST /api/payments/webhook`**
   - Body: `{ "id": "...", "type": "payment.succeeded", "data": { "order_id": "...", "amount": 500 } }`
   - Header: `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`
   - Configured secret: **`whsec_aiopen_r2_test`**
4. **Order JSON**: always includes `id`, `status`, and `total`.

---

## Role-Scoped Frontend Studio (`/`)

An optional zero-dependency dashboard is served at **`/`** with tailored views per role:

- **Customer App**: Place idempotent orders, trigger signed mock checkout, cancel `PLACED` orders, open **Track Live (SSE)** HUD, view timeline, and ask **AI Support**.
- **Restaurant Portal**: View own kitchen pin & incoming orders, **Accept Order**, **Mark READY**, or cancel.
- **Rider App**: Click the city map or use GPS controls to stream live pings (or toggle 5s auto-ping), receive **30-second countdown offer cards** with **Accept / Decline**, then **Pick Up** and **Deliver**.
- **Admin Ops Console**: City-wide map with surge overlays, all orders (including **Test Forged** & **Replay Webhook** buttons), worker queue metrics, live API/SSE activity log, and recorded **Ops Delay Classifications**.

### Local Demo Accounts (`npm run seed`, password: `password123`)

| Role | Email | Seeded ID |
| --- | --- | --- |
| Customer | `alice@example.com` | — |
| Restaurant | `spice@example.com` | `rest_demo_spice` |
| Rider 1 | `rider1@example.com` | `rider_demo_1` |
| Rider 2 | `rider2@example.com` | `rider_demo_2` |
| Admin | `admin@example.com` | — |

Seeded orders: `ord_demo_placed` (unpaid, `PLACED`, total `500`) and `ord_demo_delivered` (paid, `DELIVERED`, total `320`, 7 events).

---

## Quick Start (Local)

**Prerequisites**: Node.js `>= 22.13.0` (Node 24 recommended).

```bash
# 1. Install dependencies
npm install

# 2. Configure environment
cp .env.example .env
# Optional: set GEMINI_API_KEY in .env to enable POST /api/support/ask

# 3. Seed local demo accounts, restaurant, riders & sample orders
npm run seed

# 4. Run in development (with live reload)
npm run dev
```

Production build & start:

```bash
npm run build
npm start
```

Open:
- Dashboard UI: http://localhost:3000/
- Swagger / OpenAPI docs: http://localhost:3000/docs
- Health check: http://localhost:3000/health

### Signing a Test Webhook Locally (PowerShell)

```powershell
node -e "const c=require('node:crypto'),t=Math.floor(Date.now()/1000),b='{\"id\":\"evt_sw_1\",\"type\":\"payment.succeeded\",\"data\":{\"order_id\":\"ord_demo_placed\",\"amount\":500}}';console.log('X-Signature: t='+t+',v1='+c.createHmac('sha256','whsec_aiopen_r2_test').update(t+'.'+b).digest('hex'));console.log('Body:',b);"
```

---

## Testing & Simulator

### Integration Test Suite (`G1`)
```bash
npm test
```
Covers 9 scenarios:
1. Eval hook env flag gating, exact actor schema & `/docs/json`
2. Auth, RBAC, validation, consistent errors & `Idempotency-Key` replay/conflict
3. Webhook signature forgery (`401`), expired replay (`401`), idempotent dedupe & payment gate
4. Async dispatch, 30s timeout expiration, late-accept rejection (`409 OFFER_EXPIRED`), next-rider handoff & 5-way parallel accept race
5. 60-second offline eviction, 2-order route batching, surge multiplier & hard capacity stop
6. Live SSE tracking (`snapshot` + `location`) & dynamic ETA updates
7. AI support `503` guard when `GEMINI_API_KEY` is unset + grounded DB tool execution
8. Sliding-window rate limiting (`429` + `Retry-After`)
9. High-concurrency stress test: **100 riders, 200 concurrent READY orders**, verifying zero double assignments and zero capacity violations

### Live HTTP Simulator (`G2`)
Run against a live server with `ENABLE_EVAL_HOOKS=true`:

```powershell
# Terminal 1
$env:ENABLE_EVAL_HOOKS='true'
npm start

# Terminal 2 (defaults: 100 riders, 200 orders, capacity 2)
npm run simulate
```

Configurable via env vars: `BASE_URL`, `WEBHOOK_SECRET`, `NUM_RIDERS`, `NUM_ORDERS`, `NUM_RESTAURANTS`, `NUM_CUSTOMERS`, `RIDER_CAPACITY`.

---

## Environment Variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `NODE_ENV` | `development` | `development`, `production`, or `test` |
| `PORT` / `HOST` | `3000` / `0.0.0.0` | HTTP bind port & host (`render.yaml` sets `PORT=10000`) |
| `SQLITE_PATH` | `./data/tomato.db` | SQLite file path (auto-created on startup) |
| `JWT_SECRET` | dev fallback | **Set a strong random secret in production** |
| `JWT_EXPIRES_IN_SECONDS` | `604800` | JWT TTL (7 days) |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | HMAC-SHA256 webhook signing secret |
| `WEBHOOK_TOLERANCE_SECONDS` | `300` | Replay protection timestamp window (±5 min) |
| `ENABLE_EVAL_HOOKS` | `false` | Enables `POST /api/eval/actors` (`true` on eval deploy) |
| `GEMINI_API_KEY` | *(unset)* | Required to enable `POST /api/support/ask` |
| `GEMINI_MODEL` | `gemini-3.5-flash-lite` | Gemini model used for tool-calling support |
| `RIDER_OFFLINE_TIMEOUT_MS` | `60000` | Silence duration before riders go offline |
| `DISPATCH_RADIUS_KM` | `5.0` | Base nearest-rider search radius |
| `DISPATCH_MAX_RADIUS_KM` | `12.0` | Maximum surge-expanded search radius |
| `DISPATCH_OFFER_TIMEOUT_MS` | `30000` | Offer acceptance timeout before re-dispatch |
| `DISPATCH_POLL_INTERVAL_MS` | `1000` | Worker sweep interval |
| `BATCHING_ENABLED` | `true` | Enable 2-order route batching |
| `SURGE_ENABLED` | `true` | Enable surge-aware multiplier & radius scaling |
| `SURGE_MAX_MULTIPLIER` | `2.5` | Cap on zone surge multiplier |
| `RATE_LIMIT_ENABLED` | `true` | Enable sliding-window rate limiting |
| `RATE_LIMIT_DEFAULT_MAX` | `600` | Default bucket req/window (`2000` in `render.yaml`) |
| `RATE_LIMIT_LOCATION_MAX` | `2400` | Location pings & webhook bucket req/window |
| `RATE_LIMIT_SUPPORT_MAX` | `60` | AI support bucket req/window |
| `RATE_LIMIT_WINDOW_MS` | `60000` | Sliding window duration (1 min) |

---

## Deployment (Docker / Render / Railway)

No external database is needed — the container ships everything required via built-in `node:sqlite`.

### Render Blueprint (Recommended)
1. Push this repo to a **public GitHub repository**.
2. In [Render](https://render.com), choose **New + → Blueprint** and select the repo (uses [`render.yaml`](render.yaml)).
3. Enter your **`GEMINI_API_KEY`** when prompted (`JWT_SECRET` is auto-generated; `ENABLE_EVAL_HOOKS=true`, `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test`, and `RATE_LIMIT_DEFAULT_MAX=2000` are pre-configured).
4. Click **Apply** and verify:
   - `GET https://<your-app>.onrender.com/health` → `status: "ok"`, `eval_hooks_enabled: true`, `ai_support_configured: true`
   - `GET https://<your-app>.onrender.com/docs` → Swagger UI
   - `GET https://<your-app>.onrender.com/` → Live Dashboard UI

> **Free-tier disk note:** On Render's free plan, `/app/data/tomato.db` is ephemeral and resets on redeploy/sleep-restart. Automated evals are unaffected because they provision fresh actors via `POST /api/eval/actors`. For persistent data, attach a Persistent Disk mounted at `/app/data`.

### Manual Docker Run
```bash
docker build -t tomato-live .
docker run -p 3000:3000 \
  -e ENABLE_EVAL_HOOKS=true \
  -e PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test \
  -e JWT_SECRET=$(node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))") \
  -e GEMINI_API_KEY=<your-key> \
  tomato-live
```

---

## Production Hardening Notes

A few intentional simplifications exist for smooth grading and local demos — tighten these before running a public consumer service:
- **Admin registration**: `POST /api/auth/register` currently permits `"role": "admin"` for easy testing; restrict admin creation to an internal invite/seed flow in real production.
- **Demo frontend secrets**: `public/app.js` includes `whsec_aiopen_r2_test` and `password123` so the studio's one-click mock checkout and role-switch buttons work out of the box; remove them when connecting a real payment processor.
- **CORS**: `cors({ origin: true })` is permissive; lock it to explicit origins if serving the frontend from a separate domain.
- **Horizontal scaling**: swap the in-process `LocationStore` and `DispatchQueue` for Redis GEO and a distributed queue when scaling past a single container.
