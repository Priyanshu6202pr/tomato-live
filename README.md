# Tomato Live — Day 1 Foundation

Tomato Live is a backend for food ordering, restaurant preparation, rider dispatch and live delivery tracking. This document records the Day 1 scope from the five-day plan and gives the implementation contract for the foundation: local services, database actors, authentication, validation and health checks.

## Day 1 outcome

At the end of Day 1, a developer should be able to start the API, PostgreSQL and Redis with Docker Compose; apply the initial Prisma migration; create and authenticate customer, restaurant, rider and admin actors; and use the gated evaluator hook to create test actors.

Day 1 does not implement ordering, payments or dispatch. The API inventory later in this README shows how the foundation grows into the complete project.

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

## Day 1 data model

`User` is the identity and authentication record. The `role` determines which profile and actions apply. `Customer`, `Rider` and `Restaurant` are role-specific profiles linked one-to-one to a user. `MenuItem` belongs to a restaurant. Passwords are stored only as bcrypt hashes in `User.passwordHash`.

The following is the target Day 1 actor/menu schema. It includes operational rider fields that later days use; they can have safe defaults until location and dispatch are implemented.

```prisma
generator client {
  provider = "prisma-client-js"
}

datasource db {
  provider = "postgresql"
  url      = env("DATABASE_URL")
}

enum Role {
  CUSTOMER
  RESTAURANT
  RIDER
  ADMIN
}

model User {
  id           String       @id @default(uuid())
  name         String
  email        String       @unique
  passwordHash String
  role         Role
  customer     Customer?
  rider        Rider?
  restaurant   Restaurant?
  createdAt    DateTime     @default(now())
  updatedAt    DateTime     @updatedAt
}

model Customer {
  id        String   @id @default(uuid())
  userId    String   @unique
  phone     String?
  user      User     @relation(fields: [userId], references: [id], onDelete: Cascade)
  createdAt DateTime @default(now())
  updatedAt DateTime @updatedAt
}

model Restaurant {
  id          String     @id @default(uuid())
  userId      String     @unique
  name        String
  description String?
  address     String
  lat         Float?
  lng         Float?
  isActive    Boolean    @default(true)
  user        User       @relation(fields: [userId], references: [id], onDelete: Cascade)
  menuItems   MenuItem[]
  createdAt   DateTime   @default(now())
  updatedAt   DateTime   @updatedAt
}

model Rider {
  id              String   @id @default(uuid())
  userId          String   @unique
  phone           String?
  isOnline        Boolean  @default(false)
  isAvailable     Boolean  @default(false)
  capacity        Int      @default(1)
  activeOrderCount Int     @default(0)
  lastSeenAt      DateTime?
  user            User     @relation(fields: [userId], references: [id], onDelete: Cascade)
  createdAt       DateTime @default(now())
  updatedAt       DateTime @updatedAt
}

model MenuItem {
  id           String     @id @default(uuid())
  restaurantId String
  name         String
  description  String?
  price        Decimal    @db.Decimal(10, 2)
  isAvailable  Boolean    @default(true)
  restaurant   Restaurant @relation(fields: [restaurantId], references: [id], onDelete: Cascade)
  createdAt    DateTime   @default(now())
  updatedAt    DateTime   @updatedAt

  @@index([restaurantId, isAvailable])
}
```

Store menu prices as decimals in the database and convert them consistently at API boundaries. For future order totals, load prices from PostgreSQL; never trust a client-supplied total. Validate that profile roles match their `User.role` when creating profiles. An admin has a `User` record with `role = ADMIN` and no separate profile.

## API conventions

- Prefix product APIs with `/api`.
- Use JSON request/response bodies, except the later payment webhook which needs raw request bytes for signature verification.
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

## Full project API inventory

The following routes come from the project brief and five-day plan. Implement Day 1 routes first, then add the remaining routes on the planned days. Keep the required paths and methods unchanged.

| Day | Method | Endpoint | Purpose |
|---|---|---|---|
| 1 | `POST` | `/api/auth/register` | Customer registration |
| 1 | `POST` | `/api/auth/login` | Authenticate and issue JWT |
| 1 | `GET` | `/api/auth/me` | Current authenticated actor |
| 1 | `POST` | `/api/eval/actors` | Gated test actor factory |
| 1 | `GET` | `/health` | Liveness/readiness check |
| 2 | `GET` | `/api/restaurants` | List restaurants |
| 2 | `GET` | `/api/restaurants/:id/menu` | List available menu items |
| 2 | `POST` | `/api/restaurants/:id/menu` | Add a menu item (restaurant/admin policy) |
| 2 | `PATCH` | `/api/menu-items/:id` | Update menu item |
| 2 | `POST` | `/api/orders` | Create order; require `Idempotency-Key` |
| 2 | `GET` | `/api/orders/:id` | Read order; include `id`, `status`, `total` |
| 2 | `POST` | `/api/orders/:id/status` | Apply allowed restaurant/order status transition |
| 2 | `POST` | `/api/payments/webhook` | Verify signed payment event and deduplicate |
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
