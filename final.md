# Tomato Live — Current Implementation

This document describes what is implemented in the repository now, how the current API flow works, and what is still planned. The current slice covers accounts, verification, menus, order creation, mock payment confirmation, restaurant order decisions and queue submission. Rider matching and live tracking are not complete yet.

## Stack and local services

- Node.js 24, Express 5, JavaScript
- PostgreSQL 16 with Prisma 6
- Redis 7 is available in Docker Compose; READY orders are queued with BullMQ; rider GEO and the queue worker are future work
- Zod validation, bcryptjs password hashing, JWT bearer tokens
- API host port: `5001`; PostgreSQL host port: `5433`; Redis host port: `6380`

Start the services:

```sh
docker compose up --build -d
docker compose logs -f api
```

After changing Prisma schema, create/apply a migration from inside the API container:

```sh
docker compose exec api npx prisma migrate dev --name describe-change
```

The current migration has already been generated and applied to the local Compose database. It is stored under `prisma/migrations/` for fresh database setup.

## Accounts, roles and admin setup

Every account is a `User` with one role: `CUSTOMER`, `RESTAURANT`, `RIDER` or `ADMIN`. Customer, restaurant and rider accounts have a corresponding profile. Passwords are saved as bcrypt hashes in `User.passwordHash`; the API never returns that field.

Customer, restaurant and rider signup are public. Restaurant and rider profiles start with `verificationStatus = PENDING`. Admin accounts are created with the seed command and cannot be created through public registration.

The local admin configuration is in the ignored `.env`. Seed or update the account with:

```sh
docker compose exec api npm run prisma:seed
```

Then log in through `POST /api/auth/login`. Admin-only verification routes require the returned bearer token.

## Implemented API endpoints

All URLs below use `http://localhost:5001`. Protected routes use:

```http
Authorization: Bearer <JWT>
```

| Method | Endpoint | Access | Current behavior |
|---|---|---|---|
| `GET` | `/health` | Public | API liveness response |
| `POST` | `/api/auth/register` | Public | Create a customer account/profile and issue JWT |
| `POST` | `/api/auth/register/restaurant` | Public | Create restaurant owner/profile in pending verification state |
| `POST` | `/api/auth/register/rider` | Public | Create rider profile in pending verification state |
| `POST` | `/api/auth/login` | Public | Check email/password and issue a JWT for any existing role, including seeded admin |
| `GET` | `/api/auth/me` | Bearer JWT | Return the authenticated user's safe profile |
| `POST` | `/api/eval/actors` | Public, gated by env | Create evaluator users and profiles; evaluator actors are approved for test use |
| `GET` | `/api/admin/verifications/pending` | Admin | List pending restaurant and rider applications |
| `POST` | `/api/admin/restaurants/:id/verify` | Admin | Approve a restaurant and activate it |
| `POST` | `/api/admin/restaurants/:id/reject` | Admin | Reject a restaurant; request body requires a reason |
| `POST` | `/api/admin/riders/:id/verify` | Admin | Approve a rider |
| `POST` | `/api/admin/riders/:id/reject` | Admin | Reject and take a rider offline; request body requires a reason |
| `GET` | `/api/restaurants` | Public | List restaurants that are both active and approved |
| `GET` | `/api/restaurants/:id/menu` | Public | Return available items from an active, approved restaurant |
| `POST` | `/api/restaurants/:id/menu` | Restaurant owner or admin | Add a menu item |
| `PATCH` | `/api/menu-items/:id` | Owning restaurant or admin | Update a menu item |
| `DELETE` | `/api/menu-items/:id` | Owning restaurant or admin | Delete a menu item |
| `POST` | `/api/orders` | Customer | Create an order and pending payment; requires `Idempotency-Key` |
| `GET` | `/api/orders/:id` | Authorized customer, owning restaurant, assigned rider or admin | Return order, item snapshots and status history; includes `id`, `status`, `total` |
| `GET` | `/api/restaurants/:id/orders` | Owning restaurant or admin | List paid incoming/active orders; optional status filter |
| `POST` | `/api/orders/:id/status` | Owning restaurant | Accept/reject a paid order or mark an accepted order ready |
| `POST` | `/api/payments/create` | Customer | Return mock payment details for that customer's pending order |
| `POST` | `/api/payments/webhook` | Signed provider request | Verify and process `payment.succeeded` once |

### Register and login examples

Customer registration:

```http
POST /api/auth/register
Content-Type: application/json
```

```json
{
  "name": "Asha Kumar",
  "email": "asha@example.com",
  "password": "a-long-password"
}
```

Restaurant registration:

```json
{
  "name": "Restaurant Owner",
  "email": "owner@example.com",
  "password": "a-long-password",
  "phone": "+91-9000000000",
  "restaurant": {
    "name": "Example Kitchen",
    "address": "12 Main Road",
    "lat": 25.5941,
    "lng": 85.1376
  }
}
```

Rider registration:

```json
{
  "name": "Ravi Rider",
  "email": "ravi@example.com",
  "password": "a-long-password",
  "phone": "+91-9000000001"
}
```

Both registration routes return a JWT, but their profiles remain pending until an admin approves them. A public request cannot choose its own role.

### Evaluator actor factory

Set `ENABLE_EVAL_ENDPOINTS=true` to enable this endpoint. When disabled, it responds with `404`.

```http
POST /api/eval/actors
Content-Type: application/json
```

```json
{
  "riders": 2,
  "restaurants": 1,
  "customers": 2,
  "near": { "lat": 25.5941, "lng": 85.1376 },
  "rider_capacity": 2
}
```

The response uses the required keys `riders`, `restaurants` and `customers`; each profile item has an `id` and JWT, and each rider also has `capacity`. Evaluator restaurants/riders are approved so future evaluator scenarios can use them.

### Menu and order flow

1. A customer calls `GET /api/restaurants` and chooses an approved restaurant.
2. The customer calls `GET /api/restaurants/:id/menu` to retrieve available menu items.
3. The cart can stay in client/Postman state. No cart table or cart API is required for this initial flow.
4. The customer submits restaurant ID, menu item IDs, quantities and delivery address to `POST /api/orders`, with a unique `Idempotency-Key` header.
5. The server confirms all requested items belong to the chosen approved restaurant and are available. It loads prices from PostgreSQL, calculates totals itself, snapshots item names/prices, and transactionally creates the order, initial status history and pending payment.

Order request example:

```json
{
  "restaurant_id": "restaurant-profile-uuid",
  "items": [
    { "menu_item_id": "menu-item-uuid", "quantity": 2 }
  ],
  "delivery_address": "22 Example Street",
  "delivery_lat": 25.59,
  "delivery_lng": 85.13
}
```

The first order state is `PAYMENT_PENDING`. Repeating the same request with the same customer and idempotency key returns the existing order. Reusing that key for a different request returns `409 IDEMPOTENCY_CONFLICT`.

After payment succeeds, the restaurant reads the order from `GET /api/restaurants/:id/orders`. It can move `PLACED` to `ACCEPTED` or `REJECTED`, then `ACCEPTED` to `READY`. Rejection sets payment to `REFUND_PENDING` and records a pending `Refund`. Marking an order `READY` adds one BullMQ job with a stable order-based job ID. Queue production is implemented; the dispatch worker is not yet implemented.

### Mock payment flow

`POST /api/payments/create` accepts:

```json
{ "order_id": "order-uuid" }
```

It returns the existing pending payment, amount and currency. It does not contact an external payment provider. To mark payment successful, the mock provider sends the required webhook:

```json
{
  "id": "provider-event-id",
  "type": "payment.succeeded",
  "data": {
    "order_id": "order-uuid",
    "amount": 499
  }
}
```

The header format is:

```text
X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256>
```

The HMAC input is exactly `<t>.<raw request body>`, signed with `PAYMENT_WEBHOOK_SECRET`. The API captures the raw bytes before JSON parsing, enforces the configured timestamp tolerance, compares signatures in constant time, checks the webhook amount against the stored payment, and deduplicates the provider event ID. On first valid success it transactionally sets payment to `SUCCEEDED`, changes order from `PAYMENT_PENDING` to `PLACED`, and records status history. Replayed event IDs return a duplicate acknowledgement without reapplying the payment.

## 4th commit — Restaurant order lifecycle and dispatch queue

This slice adds the restaurant-side decision after payment and connects the `READY` transition to BullMQ.

### Restaurant incoming orders

`GET /api/restaurants/:id/orders` requires a restaurant owner JWT or an admin JWT. A restaurant owner can only read orders for their own profile. The default response lists paid orders in `PLACED`, `ACCEPTED`, `READY` or `PICKED_UP`; a `?status=...` query can filter to one supported state. Each result includes the order ID/status/total, delivery address, customer name, payment status and item snapshots. Pending-payment orders are excluded from the default list.

### Restaurant order transitions

`POST /api/orders/:id/status` requires the owning restaurant account. Example bodies:

```json
{ "status": "ACCEPTED" }
```

```json
{ "status": "READY" }
```

```json
{ "status": "REJECTED", "reason": "Kitchen cannot fulfill this order" }
```

Allowed restaurant transitions are `PLACED -> ACCEPTED`, `PLACED -> REJECTED`, and `ACCEPTED -> READY`. Other transitions return `409 ILLEGAL_ORDER_TRANSITION`. A conditional database update and status-history insert run in a transaction, so two competing status updates cannot both win. Repeating the current status is handled idempotently; repeated `READY` requests retry the queue insertion.

When rejecting a paid order, the transaction sets the payment to `REFUND_PENDING`, records a `Refund` with status `PENDING`, and stores the restaurant's reason in order history. No external refund provider is connected yet.

### Queue insertion on READY

After the `READY` transaction commits, the API adds a BullMQ job to the `tomato-dispatch` queue:

- Job name: `dispatch-ready-order`
- Payload: `{ "orderId": "..." }`
- Stable job ID: `dispatch-<orderId>` so repeated `READY` updates reuse a retained job instead of adding another
- Retry policy: five attempts with exponential backoff

If Redis enqueue fails, the route responds with `503 DISPATCH_ENQUEUE_FAILED`. The order stays `READY`; the restaurant can retry the same `READY` request after Redis recovers. `ioredis` is installed as BullMQ's required connection dependency. The queue producer is implemented, but there is no worker consuming jobs yet, so these jobs wait until the dispatch-worker slice is built.

### Verification for this slice

The Docker image rebuilt successfully. A local smoke flow verified `PLACED -> ACCEPTED -> READY`, confirmed the `READY` response reports a queued job, and confirmed the restaurant order list contains the updated state. A second paid order was rejected and returned a pending refund record. The automated test suite has not been run.

## Database models currently defined

- `User`, `Customer`, `Restaurant`, `Rider`, `MenuItem`
- `Order`, `OrderItem`, `OrderStatusHistory`
- `Payment`, `PaymentWebhookEvent`, `Refund`
- `RiderOffer`, `DeliveryAssignment`

Enums cover user roles, restaurant/rider verification, order state, payment state, offers, assignments and refunds. Restaurant/rider verification stores the reviewer ID, review timestamp and rejection reason. Order item rows retain the original item name and price even if the menu changes later. A unique customer/idempotency-key constraint prevents duplicate orders. An order has one payment and at most one delivery assignment record. Redis GEO, when implemented, will hold high-frequency rider coordinates.

The Prisma schema is in [`prisma/schema.prisma`](prisma/schema.prisma); the current migration is under [`prisma/migrations`](prisma/migrations).

## Validation and errors

Request bodies are validated with Zod. Passwords, JWTs and webhook secrets are not returned in API responses. Errors use a shared shape:

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Request validation failed",
    "details": [{ "field": "email", "message": "Invalid email" }]
  }
}
```

The API uses `401` for missing/invalid authentication, `403` for a role/ownership failure, `404` for missing resources, `409` for conflicts and `422` for invalid request data.

## Commands and verification performed

```sh
docker compose up --build -d
docker compose exec api npm run prisma:seed
```

The image built and Prisma Client generated. The expanded schema migration was applied to the local Compose PostgreSQL database, and the admin seed completed. Admin login returned `200` with role `ADMIN`. Local smoke flows verified order/payment confirmation; restaurant acceptance and `READY` queue insertion; restaurant order listing; and rejection with a pending refund record. The automated test suite has not been run.

## Not implemented yet

- Rejection/cancellation refund execution; rejection currently records a pending refund but does not contact a provider
- BullMQ worker to process queued `READY` orders and find eligible riders
- Rider availability/location APIs and Redis GEO heartbeat/offline filtering
- Rider offer listing, decline and atomic acceptance endpoints
- Pickup/delivery status transitions and capacity updates
- SSE order tracking, distance/ETA calculation and live event delivery
- AI support endpoint and delay classification
- OpenAPI/Swagger at `/docs`, simulator, race/load tests, rate limiting and CI

The core evaluator route names and response shapes remain in `architecture/tomato_live_5_day_commit_plan.md`. Do not treat the existence of dispatch models as evidence that dispatch behavior is implemented.
