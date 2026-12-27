# Tomato Live — Current Implementation

This document describes what is implemented in the repository now, how the current API flow works, and what is still planned. The current slice covers accounts, verification, menus, orders, mock payment confirmation, restaurant decisions, BullMQ dispatch, rider offers, rider assignment, delivery completion and an authenticated live map for customers and riders. AI support is out of scope.

## Stack and local services

- Node.js 24, Express 5, JavaScript
- PostgreSQL 16 with Prisma 6
- Redis 7 stores rider GEO locations and heartbeats; BullMQ runs the dispatch worker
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
| `GET` | `/api/geocode/search?q=...` | Public, cached and rate limited | Search address text and return map coordinates |
| `GET` | `/api/geocode/reverse?lat=...&lng=...` | Public, cached and rate limited | Resolve selected map coordinates to locality, district and region |
| `POST` | `/api/eval/actors` | Public, gated by env | Create evaluator users and profiles; evaluator actors are approved for test use |
| `GET` | `/api/admin/verifications/pending` | Admin | List pending restaurant and rider applications |
| `POST` | `/api/admin/restaurants/:id/verify` | Admin | Approve a restaurant and activate it |
| `POST` | `/api/admin/restaurants/:id/reject` | Admin | Reject a restaurant; request body requires a reason |
| `POST` | `/api/admin/riders/:id/verify` | Admin | Approve a rider |
| `POST` | `/api/admin/riders/:id/reject` | Admin | Reject and take a rider offline; request body requires a reason |
| `GET` | `/api/restaurants` | Public | List restaurants that are both active and approved |
| `GET` | `/api/restaurants/:id` | Public | Return approved restaurant profile and pickup coordinates |
| `PATCH` | `/api/restaurants/:id` | Restaurant owner or admin | Update restaurant profile and pickup coordinates |
| `GET` | `/api/restaurants/:id/menu` | Public | Return available items from an active, approved restaurant |
| `GET` | `/api/restaurants/:id/menu/manage` | Restaurant owner or admin | List all menu items, including unavailable items |
| `POST` | `/api/restaurants/:id/menu` | Restaurant owner or admin | Add a menu item |
| `PATCH` | `/api/menu-items/:id` | Owning restaurant or admin | Update a menu item |
| `DELETE` | `/api/menu-items/:id` | Owning restaurant or admin | Delete a menu item |
| `POST` | `/api/orders` | Customer | Create an order and pending payment; requires `Idempotency-Key` |
| `GET` | `/api/orders/:id` | Authorized customer, owning restaurant, assigned rider or admin | Return order, item snapshots and status history; includes `id`, `status`, `total` |
| `POST` | `/api/orders/:id/cancel` | Owning customer | Cancel before restaurant acceptance; paid orders record a pending refund |
| `GET` | `/api/orders/:id/tracking` | Authorized customer, owning restaurant, assigned rider or admin | Return pickup/dropoff/rider coordinates, order state, straight-line distance and approximate ETA |
| `GET` | `/api/orders/:id/track` | Authorized customer, owning restaurant, assigned rider or admin | SSE snapshot and live assignment, location and status events |
| `GET` | `/api/restaurants/:id/orders` | Owning restaurant or admin | List paid incoming/active orders; optional status filter |
| `POST` | `/api/riders/:id/availability` | Owning rider | Go online/offline and set dispatch availability |
| `POST` | `/api/riders/:id/location` | Owning rider | Update Redis GEO position and heartbeat |
| `GET` | `/api/riders/:id/offers` | Owning rider | List unexpired pending delivery offers |
| `POST` | `/api/riders/:id/offers/:offerId/accept` | Offered rider | Atomically accept offer and create one assignment |
| `POST` | `/api/riders/:id/offers/:offerId/decline` | Offered rider | Decline and queue the next rider search |
| `POST` | `/api/orders/:id/status` | Owning restaurant or assigned rider | Restaurant accepts/rejects/marks ready; assigned rider marks picked up/delivered |
| `GET` | `/api/admin/dispatch/metrics` | Admin | Return queue counts, order/offer status counts, available riders and recent failures |
| `POST` | `/api/payments/create` | Customer | Return mock payment details for that customer's pending order |
| `POST` | `/api/payments/mock/confirm` | Customer, development only | Confirm local mock payment without exposing webhook secret |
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

After payment succeeds, the restaurant reads the order from `GET /api/restaurants/:id/orders`. It can move `PLACED` to `ACCEPTED` or `REJECTED`, then `ACCEPTED` to `READY`. Rejection sets payment to `REFUND_PENDING` and records a pending `Refund`. Marking an order `READY` adds a BullMQ job; the worker now finds nearby riders and creates a timed offer.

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

If Redis enqueue fails, the route responds with `503 DISPATCH_ENQUEUE_FAILED`. The order stays `READY`; the restaurant can retry the same `READY` request after Redis recovers. `ioredis` is installed as BullMQ's required connection dependency. The worker and rider flow are described in the next section.

### Verification for this slice

The initial Docker image rebuilt successfully. A local smoke flow verified `PLACED -> ACCEPTED -> READY`, confirmed the `READY` response reports a queued job, and confirmed the restaurant order list contains the updated state. A second paid order was rejected and returned a pending refund record. The automated test suite has not been run.

## 5th commit — Rider dispatch and delivery lifecycle

This slice adds the BullMQ consumer, rider location and availability APIs, expiring rider offers, safe assignment, and rider delivery status changes.

### Worker and nearby rider selection

Docker Compose starts `tomato-dispatch-worker` alongside the API. The worker consumes the `tomato-dispatch` queue. For each `dispatch-ready-order` or `dispatch-next-rider` job, it:

1. Confirms the order is still `READY` and has no assignment.
2. Uses Redis `GEOSEARCH` to find riders within `DISPATCH_RADIUS_KM` of the restaurant (default 5 km), nearest first.
3. Filters candidates against Postgres approval, online/available state, capacity and prior offers for this order.
4. Requires a recent Redis heartbeat (default freshness: 60 seconds).
5. Creates one `PENDING` `RiderOffer` with a 30-second expiry and schedules its expiry job.

`RIDER_OFFER_TTL_SECONDS`, `RIDER_OFFLINE_AFTER_SECONDS`, `RIDER_LOCATION_TTL_SECONDS`, and `DISPATCH_RADIUS_KM` can be set in `.env`. No eligible rider makes the dispatch job retry using the queue's five-attempt exponential backoff. A worker recovery sweep also requeues unmatched `READY` orders every 30 seconds. Admins can inspect queue and dispatch counts at `GET /api/admin/dispatch/metrics`.

### Rider APIs

All rider endpoints require the rider JWT and the rider profile ID belonging to that JWT. Only an approved rider can go online. Availability is kept false when the rider is offline or at capacity. A location ping requires an approved, online rider, writes longitude/latitude to Redis GEO, refreshes the heartbeat key, and updates `Rider.lastSeenAt`.

`GET /api/riders/:id/offers` returns only pending offers whose expiry is still in the future, in the required shape:

```json
{ "offers": [{ "offer_id": "offer-uuid", "order_id": "order-uuid", "expires_at": "..." }] }
```

The offer can be accepted or declined with:

```http
POST /api/riders/:id/offers/:offerId/accept
POST /api/riders/:id/offers/:offerId/decline
```

Accept locks the order and rider rows, checks offer expiry, order state, rider approval/availability/capacity and creates the unique `DeliveryAssignment` in one transaction. The accepted offer supersedes other pending offers for the same order. Decline marks the offer and queues the next search. Expiry marks a still-pending offer `EXPIRED` and queues the next search. A unique `(orderId, riderId)` constraint prevents offering an order to the same rider twice.

### Pickup and delivery

The assigned rider uses the existing order status endpoint:

```json
{ "status": "PICKED_UP" }
```

then:

```json
{ "status": "DELIVERED" }
```

The server checks assignment ownership and enforces `READY -> PICKED_UP -> DELIVERED`. It updates assignment timestamps and status history. On delivery it decrements the rider's active order count and restores availability if the rider is still online, approved and below capacity. Restaurant transitions remain `PLACED -> ACCEPTED/REJECTED -> READY`.

## 6th commit — Customer and rider live map

The backend now publishes tracking events through Redis Pub/Sub and serves an authenticated map page at `/tracking`. The page uses the customer or rider bearer token in an Authorization header; it does not put the token in the URL.

### Basic role frontends

Express serves the basic browser portals at `/customer`, `/restaurant`, and `/rider`, plus `/admin` so the flow can be tested without Postman. Customer can browse approved restaurants and menus, keep a one-restaurant cart, select an address, create an order and confirm mock payment in local development. Customer menus refresh automatically every four seconds. Delivery points are checked against `DELIVERY_RADIUS_KM` (default 5 km) both in the browser and on the server; place selection is locked after payment succeeds. Restaurant can manage menu items and process incoming orders; it polls the incoming-order endpoint every five seconds and displays a new-order notice. Rider can go online, share browser GPS, poll offers, accept/decline and complete pickup/delivery. The rider map remains hidden until an offer is accepted, then displays restaurant, rider and customer locations with distinct markers. Admin uses the seeded account to approve new restaurant and rider registrations.

Address search and reverse geocoding use `GET /api/geocode/search?q=...` and `GET /api/geocode/reverse?lat=...&lng=...`. They are user-triggered, cached in Redis and globally paced before calling Nominatim. Search results display locality, district and region names; selected pins show coordinates and a resolved place name. The geocoder URL and identifying User-Agent are configurable through `GEOCODER_SEARCH_URL`, `GEOCODER_REVERSE_URL` and `GEOCODER_USER_AGENT`. The local customer checkout uses `POST /api/payments/mock/confirm`; it returns `404` in production and never exposes the webhook secret to browser code.

### Tracking APIs and events

`GET /api/orders/:id/tracking` returns an authorized snapshot containing order status, pickup/dropoff coordinates, assignment details and the rider's fresh position. It includes a straight-line distance and a speed-based ETA after a rider location has been received. The ETA is an estimate; road routing is not connected.

`GET /api/orders/:id/track` streams an initial `snapshot`, then `assignment.created`, `rider.location`, and `order.status` events. The server sends heartbeat comments and closes the Redis subscriber when the client disconnects. Customer, assigned rider, owning restaurant and admin can view the order stream.

Rider location pings update Redis GEO and the last-seen key, then publish rider coordinates for every active assignment. Payment success and order state changes publish status events. Browser map links use `/tracking?orderId=<order-id>`; rider view supports online/location sharing, offer accept/decline, pickup and delivery controls.

### Order location requirements

Order creation requires `delivery_lat` and `delivery_lng`. The server rejects delivery points more than `DELIVERY_RADIUS_KM` from the selected restaurant (default 5 km), even if a client skips the browser availability check. Restaurants need pickup coordinates for dispatch and map display. Restaurant owners and admins can read details with `GET /api/restaurants/:id` and update profile/pickup coordinates with `PATCH /api/restaurants/:id`. If an older restaurant has no pickup location, update it before creating an order.

The map uses Leaflet and OpenStreetMap standard tiles with attribution. The [OpenStreetMap tile policy](https://operations.osmfoundation.org/policies/tiles/) applies; configure a production tile provider before scaling traffic.

### Rate limits

Redis-backed fixed-window limits are applied to login (10/minute per IP), order creation (10/minute per account), and rider location (15/minute per rider). A rejected request returns `429 RATE_LIMITED`, `Retry-After`, and rate-limit headers.

### Verification status

The current implementation has not yet been built or exercised end to end in Docker because the Docker daemon is unavailable in this environment. JavaScript syntax, Compose configuration and `git diff --check` can be checked without the services, but the migration, map, SSE and worker flow need a live run before they can be called verified.

### Local setup and review

Start both API and worker with:

```sh
docker compose up --build -d
docker compose logs -f dispatch-worker
```

Apply the new migration to an existing local database with `docker compose exec api npx prisma migrate deploy`. The Postman collection now has an implemented Rider dispatch folder with availability, location, offer list/accept/decline, pickup and delivery requests.

The schema migration adds a unique rider/order offer index. No automated test suite was added or run for this slice.

## Database models currently defined

- `User`, `Customer`, `Restaurant`, `Rider`, `MenuItem`
- `Order`, `OrderItem`, `OrderStatusHistory`
- `Payment`, `PaymentWebhookEvent`, `Refund`
- `RiderOffer`, `DeliveryAssignment`

Enums cover user roles, restaurant/rider verification, order state, payment state, offers, assignments and refunds. Restaurant/rider verification stores the reviewer ID, review timestamp and rejection reason. Order item rows retain the original item name and price even if the menu changes later. A unique customer/idempotency-key constraint prevents duplicate orders. An order has one payment and at most one delivery assignment record; an order/rider pair can have at most one offer. Redis GEO stores high-frequency rider coordinates.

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
docker compose exec api npx prisma migrate deploy
docker compose exec api npm run prisma:seed
docker compose logs -f dispatch-worker
```

The prior image build and Prisma Client generation succeeded. The initial expanded schema migration was applied to the local Compose PostgreSQL database, and the admin seed completed. Admin login returned `200` with role `ADMIN`. Local smoke flows verified order/payment confirmation; restaurant acceptance and `READY` queue insertion; restaurant order listing; and rejection with a pending refund record. Rider dispatch implementation is now in place; its full Redis/worker/API end-to-end flow still needs a live smoke run. The automated test suite has not been run.

For the rider-dispatch update, JavaScript syntax checks, `docker compose config`, and `git diff --check` passed. Starting the updated stack was blocked because the Docker daemon socket was unavailable, so the new migration and rider/worker flow have not been run against the local database yet. The successful Docker build and smoke-flow statements above refer to the earlier restaurant/payment slice.

## Remaining work (excluding AI support)

- Refund provider execution; paid rejection/cancellation currently records a pending refund
- Road-based route distance and ETA; current estimate is straight-line distance divided by configured speed
- Alerts for long-running/unassigned orders; recovery requeue and admin metrics are implemented
- OpenAPI/Swagger at `/docs`, load simulator, race/integration tests, CI and production deployment steps

The core evaluator route names and response shapes remain in `architecture/tomato_live_5_day_commit_plan.md`. The runtime verification of the current dispatch and map changes is still pending.

### API and Postman coverage

All routes currently implemented in `src/modules` are represented in `Tomato-Live-Day-1.postman_collection.json`, including restaurant location updates, customer cancellation, dispatch metrics, tracking snapshot/SSE, rider availability/location/offers, and pickup/delivery. The remaining planned requests are AI support and `/docs`.

The dispatch code is implemented, but it still needs a live Docker run to verify the worker, new migration, and complete rider handoff end to end.
