# Tomato Live — Ordering, Dispatch and Live Delivery Tracking

Tomato Live is a food delivery backend with a small browser map for customer and rider tracking. The non-AI path covers account verification, menus, customer orders, mock payment confirmation, restaurant preparation, rider dispatch, pickup and delivery.

## End-to-end flow

1. Customer registers, browses approved restaurants and menus, then creates an order with delivery coordinates and an `Idempotency-Key`.
2. The payment endpoint returns mock payment details. A signed `payment.succeeded` webhook changes the order to `PLACED`.
3. The restaurant accepts or rejects the paid order. An accepted order moves to `READY` when preparation is complete.
4. BullMQ dispatches the order. The worker uses Redis GEO and heartbeat freshness to offer it to a nearby approved, available rider for 30 seconds.
5. Rider accepts the offer. Assignment is transactional and checked against rider capacity. Declined and expired offers move to the next candidate; a worker recovery sweep retries unmatched READY orders.
6. The rider shares browser GPS and marks `PICKED_UP`, then `DELIVERED`. Delivery releases capacity.
7. Customer and rider open the live map. Authorized SSE updates carry assignment, order status and rider location. The first ETA uses straight-line distance and configured speed.

AI support is outside this implementation scope. See [final.md](final.md) for the current implementation record and remaining engineering work.

## Stack

- Node.js, Express, Prisma and PostgreSQL
- Redis GEO and Pub/Sub, plus BullMQ
- JWT bearer authentication, bcrypt password hashing and Zod validation
- Leaflet browser map with OpenStreetMap tiles for local/demo use

## Run locally

Create `.env` from `.env.example`, set a private `JWT_SECRET` and admin password, then start Docker Desktop and run:

```sh
docker compose up --build -d
docker compose exec api npx prisma migrate deploy
docker compose exec api npm run prisma:seed
docker compose ps
```

Portals:

- `http://localhost:5001/customer` — browse restaurants, build a cart, choose a delivery point, pay in local mock mode and track delivery
- `http://localhost:5001/restaurant` — register/login, manage menus and process paid incoming orders
- `http://localhost:5001/rider` — register/login, go online, share GPS, accept offers and finish delivery
- `http://localhost:5001/admin` — use the seeded admin account to approve restaurants and riders
- `http://localhost:5001` — portal chooser

Services:

- API and browser map: `http://localhost:5001`
- PostgreSQL: `localhost:5433`
- Redis: `localhost:6380`
- Map: `http://localhost:5001/tracking?orderId=<order-id>`

Inspect logs:

```sh
docker compose logs -f api
docker compose logs -f dispatch-worker
```

The seed command creates or updates the one admin from `.env`. There is no public admin registration endpoint. Log in with `POST /api/auth/login` and use the returned admin JWT for admin routes. The mock payment confirmation route is available outside production; production checkout must use the signed payment webhook.

When developing outside Docker, use the matching host database and Redis URLs instead of Compose service hostnames. The API image runs `prisma generate`; apply committed migrations with `npx prisma migrate deploy` before using the updated schema.

## Browser live map

Open `/tracking?orderId=<order-id>`, choose Customer or Rider, and paste the matching bearer token. The token remains in page memory and is sent in the `Authorization` header.

- Customer view shows restaurant pickup, delivery point, rider location, order state, approximate distance and ETA.
- Rider view can go online, share browser GPS about every five seconds, accept or decline offers, and mark pickup and delivery.
- The rider and customer see the same order map after assignment. Browser GPS works on localhost or an HTTPS origin.
- The initial ETA is a straight-line estimate, not road-routing time.

The page uses OpenStreetMap standard tiles with attribution. Address search is an explicit user action, is cached, and is globally rate limited; it is not autocomplete. Follow the [OpenStreetMap tile usage policy](https://operations.osmfoundation.org/policies/tiles/) and [Nominatim usage policy](https://operations.osmfoundation.org/policies/nominatim/) and select suitable providers before production-scale traffic.

## API overview

Authenticated routes use `Authorization: Bearer <JWT>`.

| Method | Endpoint | Purpose |
|---|---|---|
| `POST` | `/api/auth/register` | Register customer |
| `POST` | `/api/auth/register/restaurant` | Register restaurant, pending admin approval |
| `POST` | `/api/auth/register/rider` | Register rider, pending admin approval |
| `POST` | `/api/auth/login` | Login for all account roles |
| `GET` | `/api/auth/me` | Read authenticated user and role-profile ID |
| `GET` | `/api/geocode/search?q=...` | Search an address for map selection |
| `GET` | `/api/geocode/reverse?lat=...&lng=...` | Resolve a map pin to place, district and region names |
| `POST` | `/api/eval/actors` | Gated evaluator fixture creation |
| `GET` | `/api/admin/verifications/pending` | List pending applications |
| `POST` | `/api/admin/restaurants/:id/verify` | Approve restaurant |
| `POST` | `/api/admin/restaurants/:id/reject` | Reject restaurant with reason |
| `POST` | `/api/admin/riders/:id/verify` | Approve rider |
| `POST` | `/api/admin/riders/:id/reject` | Reject rider with reason |
| `GET` | `/api/admin/dispatch/metrics` | Queue, order, offer and rider dispatch metrics |
| `GET` | `/api/restaurants` | Browse approved restaurants |
| `GET` | `/api/restaurants/:id` | Restaurant detail and pickup coordinates |
| `PATCH` | `/api/restaurants/:id` | Owner/admin edits restaurant profile/location |
| `GET` | `/api/restaurants/:id/menu` | Browse available menu items |
| `GET` | `/api/restaurants/:id/menu/manage` | Owner/admin reads all menu items, including unavailable ones |
| `POST` | `/api/restaurants/:id/menu` | Owner/admin adds menu item |
| `PATCH` | `/api/menu-items/:id` | Owner/admin updates menu item |
| `DELETE` | `/api/menu-items/:id` | Owner/admin deletes menu item |
| `POST` | `/api/orders` | Create order and pending payment; requires idempotency key and delivery coordinates |
| `GET` | `/api/orders/:id` | Read authorized order, assignment and tracking URL |
| `POST` | `/api/orders/:id/cancel` | Customer cancels before restaurant acceptance |
| `POST` | `/api/orders/:id/status` | Restaurant accepts/rejects/marks ready; assigned rider marks pickup/delivery |
| `GET` | `/api/orders/:id/tracking` | Authorized map snapshot, rider position and estimate |
| `GET` | `/api/orders/:id/track` | Authenticated SSE stream |
| `POST` | `/api/payments/create` | Get mock payment details |
| `POST` | `/api/payments/mock/confirm` | Development-only authenticated mock checkout confirmation |
| `POST` | `/api/payments/webhook` | Verify signed payment success and update order once |
| `POST` | `/api/riders/:id/availability` | Rider availability |
| `POST` | `/api/riders/:id/location` | Rider GPS ping to Redis GEO and live tracking |
| `GET` | `/api/riders/:id/offers` | Read unexpired rider offers |
| `POST` | `/api/riders/:id/offers/:offerId/accept` | Accept offer and assign order atomically |
| `POST` | `/api/riders/:id/offers/:offerId/decline` | Decline offer and queue another rider search |

The complete request examples and variables are in [Tomato-Live-Day-1.postman_collection.json](Tomato-Live-Day-1.postman_collection.json).

## Dispatch configuration

Set these optional variables in `.env` (defaults shown in `.env.example`):

- `DISPATCH_RADIUS_KM=5`
- `DELIVERY_RADIUS_KM=5`
- `RIDER_OFFER_TTL_SECONDS=30`
- `RIDER_LOCATION_TTL_SECONDS=90`
- `RIDER_OFFLINE_AFTER_SECONDS=60`
- `ESTIMATED_RIDER_SPEED_KMH=20`

Only approved online riders with fresh coordinates and capacity receive offers. Rider GPS must be sent around every five seconds during delivery. The API limits login, order creation and location ingestion with Redis-backed rate limits.

## Data and limitations

Prisma models include users and role profiles, restaurants, menu items, orders and item snapshots, status history, payments and webhook events, refunds, rider offers and delivery assignments. Payment is a mock provider integration. Paid-order cancellation/rejection records a pending refund; an external refund provider is not connected.

Still outside the core flow: AI support, road-routing ETA, OpenAPI/Swagger at `/docs`, the high-volume simulator, race/integration tests, CI and production deployment. See [final.md](final.md) for verification status and the exact remaining list.
