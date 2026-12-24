# Tomato Live — Backend Foundation and Order/Payment Slice

Tomato Live is a backend for food ordering, restaurant preparation, rider dispatch and live delivery tracking. This document records the Day 1 scope from the five-day plan and gives the implementation contract for the foundation: local services, database actors, authentication, validation and health checks.

## Day 1 outcome

The current implementation includes the Day 1 actor/auth foundation plus restaurant menu, idempotent order creation and mock payment confirmation. Start the API, PostgreSQL and Redis with Docker Compose, apply Prisma migrations, and seed the initial admin account.

Dispatch workers, rider location/offer APIs, order status transitions, live tracking and AI support remain planned work.

## Stack and structure

- Node.js, Express and JavaScript
- PostgreSQL with Prisma
- Redis for later location and dispatch work
- Zod request validation
- JWT authentication and bcrypt password hashing
- Docker Compose for local services

Suggested structure as modules are added:

```text
src/
  app.js
  config/             # database, Redis, environment, logger
  middleware/         # authentication, roles, errors, validation
  modules/
    auth/
    users/
    restaurants/
    riders/
    menu/
  utils/
prisma/
tests/
```

## Local setup

### Prerequisites

- Docker Desktop with Compose
- Node.js 24 or compatible current LTS, plus npm, for running commands outside Docker

### Environment

Create `.env` from this template. Keep `.env` local; commit `.env.example` with placeholders only.

```dotenv
NODE_ENV=development
PORT=5000
DATABASE_URL=postgresql://postgres:postgres@postgres:5432/tomato_live
REDIS_URL=redis://redis:6379
JWT_SECRET=replace_with_a_long_random_secret
JWT_EXPIRES_IN=1d
ENABLE_EVAL_ENDPOINTS=true
ADMIN_NAME=Tomato Live Admin
ADMIN_EMAIL=admin@example.com
ADMIN_PASSWORD=replace_with_a_long_unique_password
```

The database hostnames `postgres` and `redis` are Compose service names and are correct from inside the API container. For commands run directly on the host, use `localhost:5433` for PostgreSQL and `localhost:6380` for Redis.

### Start services and prepare the database

```sh
docker compose up --build -d
docker compose exec api npx prisma migrate dev --name init
docker compose exec api npx prisma generate
docker compose exec api npm run prisma:seed
docker compose ps
```

The seed command creates or updates the single admin account from `ADMIN_NAME`, `ADMIN_EMAIL` and `ADMIN_PASSWORD`. Set a strong password in your local `.env` first. Admins do not register through a public API; they sign in through `POST /api/auth/login` like other users, then use the returned JWT for admin-only endpoints. The current project has the seed and login foundation; the admin verification routes are part of the later implementation plan.

The API is exposed at `http://localhost:5001`; PostgreSQL is exposed at `localhost:5433` and Redis at `localhost:6380`. Check the service output with:

```sh
docker compose logs -f api
```

This Compose setup runs the code baked into the API image. Rebuild after source changes with `docker compose up --build -d`.

## Data model

`User` is the identity record; `Customer`, `Restaurant` and `Rider` are one-to-one role profiles. Admins are users with role `ADMIN`, created by the seed command rather than public registration. Restaurants and riders carry verification status and reviewer audit fields. Restaurant menus use `MenuItem` rows with decimal prices.

The schema includes `Order` and `OrderItem` with immutable item and price snapshots; `OrderStatusHistory`; `Payment`; deduplicated `PaymentWebhookEvent`; `Refund`; and the dispatch models `RiderOffer` and `DeliveryAssignment`. Each order stores a customer-scoped idempotency key and request hash. Current rider coordinates belong in Redis GEO rather than a high-frequency PostgreSQL table.

See [prisma/schema.prisma](/Users/priyanshuprince/Desktop/tomato-live/prisma/schema.prisma) for the authoritative schema. Prices are loaded from PostgreSQL and calculated server-side; client-supplied totals are never trusted.

## API conventions

- Prefix product APIs with `/api`.
- Use JSON request/response bodies. Payment signature verification uses the exact raw JSON bytes captured before parsing.
- Require a bearer JWT for authenticated routes. Derive the actor ID and role from the verified token; do not accept a caller's role as authority.
- Use `401` for missing/invalid authentication, `403` for a valid identity without permission, `404` for missing resources, `409` for state or uniqueness conflicts, and `422` for invalid request fields.
- Keep errors consistent, for example:

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Request validation failed",
    "details": [{ "field": "email", "message": "Invalid email" }]
  }
}
```

## Day 1 endpoints

These are the routes to implement and prove on Day 1.

| Method | Endpoint | Auth | Purpose |
|---|---|---|---|
| `GET` | `/health` | Public | Liveness check; return `200` and service status. |
| `POST` | `/api/auth/register` | Public | Validate and create a normal customer account; hash password; return a safe user profile and token. |
| `POST` | `/api/auth/login` | Public | Verify credentials and issue a signed JWT. |
| `GET` | `/api/auth/me` | Bearer JWT | Return the authenticated user's ID, name, email and role. |
| `POST` | `/api/eval/actors` | Gated | Create the requested number of test actors and return the required IDs/tokens. |

### Register

`POST /api/auth/register`

```json
{
  "name": "Asha Kumar",
  "email": "asha@example.com",
  "password": "a-long-password"
}
```

The public registration endpoint creates a `CUSTOMER`. Do not allow public callers to register themselves as `ADMIN`, `RESTAURANT` or `RIDER`. Return `201` with a safe user object and JWT; never return `passwordHash`.

### Login

`POST /api/auth/login`

```json
{
  "email": "asha@example.com",
  "password": "a-long-password"
}
```

Successful response shape:

```json
{
  "token": "jwt-token",
  "user": {
    "id": "user-id",
    "name": "Asha Kumar",
    "email": "asha@example.com",
    "role": "CUSTOMER"
  }
}
```

### Current actor

`GET /api/auth/me` with `Authorization: Bearer <token>` returns the safe profile for the token subject. Invalid or expired tokens return `401`.

### Evaluator actor factory

Enable only when `ENABLE_EVAL_ENDPOINTS=true`. When disabled, the route should not be exposed (or should return `404`). Never enable this hook on a public production deployment without deliberate protection.

`POST /api/eval/actors`

```json
{
  "riders": 100,
  "restaurants": 10,
  "customers": 200,
  "near": { "lat": 25.5941, "lng": 85.1376 },
  "rider_capacity": 2
}
```

Required response keys and item fields:

```json
{
  "riders": [{ "id": "rider-id", "token": "jwt", "capacity": 2 }],
  "restaurants": [{ "id": "restaurant-id", "token": "jwt" }],
  "customers": [{ "id": "customer-id", "token": "jwt" }]
}
```

Use `lng` for longitude. The evaluator hook creates the matching `User` and profile records, hashes generated passwords even if test actors do not log in with them, and signs tokens using the same JWT configuration as normal login.

## Endpoints implemented so far

| Method | Endpoint | Notes |
|---|---|---|
| `GET` | `/health` | API liveness |
| `POST` | `/api/auth/register` | Customer registration |
| `POST` | `/api/auth/register/restaurant` | Restaurant owner registration; pending approval |
| `POST` | `/api/auth/register/rider` | Rider registration; pending approval |
| `POST` | `/api/auth/login` | Login for customer, restaurant, rider or seeded admin |
| `GET` | `/api/auth/me` | Current user from bearer token |
| `POST` | `/api/eval/actors` | Gated evaluator actor factory |
| `GET` | `/api/admin/verifications/pending` | Admin-only pending applications |
| `POST` | `/api/admin/restaurants/:id/verify` | Admin approves restaurant |
| `POST` | `/api/admin/restaurants/:id/reject` | Admin rejects restaurant with reason |
| `POST` | `/api/admin/riders/:id/verify` | Admin approves rider |
| `POST` | `/api/admin/riders/:id/reject` | Admin rejects rider with reason |
| `GET` | `/api/restaurants` | Browse approved and active restaurants |
| `GET` | `/api/restaurants/:id/menu` | Browse available menu items |
| `POST` | `/api/restaurants/:id/menu` | Owner/admin adds menu item |
| `PATCH` | `/api/menu-items/:id` | Owner/admin updates menu item |
| `DELETE` | `/api/menu-items/:id` | Owner/admin removes menu item |
| `POST` | `/api/orders` | Customer creates order; requires `Idempotency-Key`; creates pending payment |
| `GET` | `/api/orders/:id` | Authorized order details; includes `id`, `status`, `total` |
| `POST` | `/api/payments/create` | Returns mock payment details for the customer's pending order |
| `POST` | `/api/payments/webhook` | Verifies raw-body HMAC and marks payment/order successful once |

Order creation reads item prices from PostgreSQL and snapshots item names/prices. The webhook requires `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256>` over `<t>.<raw request body>` and deduplicates provider event IDs.

### Admin login

There is no public admin registration route. Set `ADMIN_NAME`, `ADMIN_EMAIL` and `ADMIN_PASSWORD` in `.env`, then run `docker compose exec api npm run prisma:seed`. The admin uses the same `POST /api/auth/login` route and receives an `ADMIN` JWT. Verification endpoints require that token.

## Remaining project API inventory

The remaining routes come from the project brief and five-day plan. Keep evaluator-required paths and methods unchanged.

| Day | Method | Endpoint | Purpose |
|---|---|---|---|
| 2 | `POST` | `/api/orders/:id/status` | Apply allowed restaurant/order status transition |
| 2+ | `GET` | `/api/restaurants/:id/orders` | Restaurant's orders (supporting route) |
| 2+ | `POST` | `/api/orders/:id/cancel` | Cancel when policy permits (supporting route) |
| 3 | `POST` | `/api/riders/:id/location` | Rider GPS ping; update Redis GEO and heartbeat |
| 3 | `GET` | `/api/riders/:id/offers` | Return rider offers |
| 3 | `POST` | `/api/riders/:id/offers/:offerId/accept` | Accept offer atomically |
| 3 | `POST` | `/api/riders/:id/offers/:offerId/decline` | Decline offer (supporting route) |
| 3 | `POST` | `/api/riders/:id/availability` | Change rider availability (supporting route) |
| 4 | `GET` | `/api/orders/:id/track` | Authenticated SSE order tracking stream |
| 4 | `POST` | `/api/support/ask` | Grounded customer order support |
| 4 | `GET` | `/api/admin/dispatch/metrics` | Operational dispatch metrics (supporting route) |
| 5 | `GET` | `/docs` | OpenAPI / Swagger UI |

For the exact `GET /api/riders/:id/offers` response, return `{ "offers": [{ "offer_id": "offer-id", "order_id": "order-id" }] }`. `GET /api/orders/:id` must contain at least `{ "id": "order-id", "status": "PLACED", "total": 499 }`. For payment webhook signature, raw-body handling, state transitions, dispatch invariants and SSE event format, follow `architecture/tomato_live_5_day_commit_plan.md` exactly.

## Day 1 security and correctness checklist

- Validate input with Zod before database writes; reject unknown/invalid values clearly.
- Hash passwords with bcrypt (a suitable work factor such as 12) and compare hashes on login.
- Sign JWTs with `JWT_SECRET`, set expiry using `JWT_EXPIRES_IN`, and include only the user ID and role as trusted claims.
- Do not log passwords, JWTs or secrets; do not serialize password hashes in responses.
- Enforce role and resource ownership in middleware/controllers; a role in the request body is never authorization.
- Use database uniqueness for email and catch duplicate-email conflicts cleanly.
- Gate `/api/eval/actors` behind `ENABLE_EVAL_ENDPOINTS`.
- Ignore `.env` in Git and keep `.env.example` free of real credentials.
- Use one error middleware so validation, authentication and unexpected failures have predictable response shapes.

## Day 1 completion proof

1. Start Compose and apply the migration.
2. Register a customer and log in; confirm the returned token works at `/api/auth/me`.
3. Confirm the database contains a password hash, not the submitted password.
4. Call `/api/eval/actors` with a small request and verify all three actor arrays include IDs and tokens.
5. Use a returned token at `/api/auth/me` and verify the role is correct.
6. Verify a missing/invalid token returns `401`, a disallowed role returns `403`, and malformed input uses the standard error format.
7. Verify `GET /health` returns `200`, and `docker compose ps` shows API, PostgreSQL and Redis running.

## Next implementation days

- **Day 2:** Restaurant/menu APIs, order and payment models, idempotent order creation, signed webhook, order state machine.
- **Day 3:** Rider location and freshness, Redis GEO, BullMQ dispatch, 30-second offers, transactional rider assignment and capacity checks.
- **Day 4:** Authenticated live tracking and ETA, database-grounded AI support, delay categories, logs and rate limits.
- **Day 5:** Race tests, load simulator, OpenAPI docs, CI, deployment notes and final end-to-end walkthrough.

The target journey is: customer creates and pays for an order → restaurant marks it ready → a worker offers it to a nearby rider → rider accepts → customer tracks the rider → rider delivers → support reports the actual order state.
