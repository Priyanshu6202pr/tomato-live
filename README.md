# Tomato Live — Ordering, Dispatch and Live Delivery Tracking

Tomato Live is a food delivery backend with customer, restaurant and rider pages, live maps, dispatch and grounded AI order support. The assistant explains verified order facts from PostgreSQL and Redis through a small server-side OpenAI function allowlist.

## End-to-end flow

1. Customer registers, browses approved restaurants and menus, then creates an order with delivery coordinates and an `Idempotency-Key`.
2. The payment endpoint returns mock payment details. A signed `payment.succeeded` webhook changes the order to `PLACED`.
3. The restaurant accepts or rejects the paid order. An accepted order moves to `READY` when preparation is complete.
4. BullMQ dispatches the order. The worker uses Redis GEO and heartbeat freshness to offer it to a nearby approved, available rider for 30 seconds.
5. Rider accepts the offer. Assignment is transactional and checked against rider capacity. Declined and expired offers move to the next candidate; a worker recovery sweep retries unmatched READY orders.
6. The rider shares browser GPS and marks `PICKED_UP`, then `DELIVERED`. Delivery releases capacity.
7. Customer and rider open the live map. Authorized SSE updates carry assignment, order status and rider location. The first ETA uses straight-line distance and configured speed.

Customers can open **Ask Tomato support** on the customer page after signing in. It answers order, payment, restaurant, rider and delay questions from live records. Restaurant owners can open the assistant on their page, select one of their orders and ask for the next valid step. Restaurant suggestions come only from approved nearby restaurants; the customer can choose **Notify restaurant** to send an in-app notification to that restaurant.

## Stack

- Node.js, Express, Prisma and PostgreSQL
- Redis GEO and Pub/Sub, plus BullMQ
- JWT bearer authentication, bcrypt password hashing and Zod validation
- Leaflet browser map with OpenStreetMap tiles for local/demo use

## Environment variables

Use [`.env.example`](.env.example) as the local development template. Copy it to `.env`; `.env` is ignored by Git and must stay private. The values in `.env.example` are for a local demo. Set production values in Render's environment settings instead.

| Variable | Purpose | Local example/default |
|---|---|---|
| `NODE_ENV`, `PORT` | Runtime mode and API port | `development`, `5000` inside the container |
| `DATABASE_URL` | PostgreSQL connection string | Compose service `postgres` |
| `REDIS_URL` | Redis/Valkey connection string | Compose service `redis` |
| `JWT_SECRET`, `JWT_EXPIRES_IN` | JWT signing and expiry | Replace the placeholder secret |
| `ENABLE_EVAL_ENDPOINTS` | Enables evaluator actor creation | `true` locally; set `false` in production |
| `ENABLE_MOCK_PAYMENT_CONFIRM` | Enables the local payment shortcut | `true` locally; set `false` in production |
| `PAYMENT_WEBHOOK_SECRET`, `PAYMENT_WEBHOOK_TOLERANCE_SECONDS` | Signed mock webhook verification | Replace the example secret outside local use |
| `RIDER_LOCATION_TTL_SECONDS`, `RIDER_OFFLINE_AFTER_SECONDS` | Rider location freshness and offline cutoff | `90`, `60` |
| `RIDER_OFFER_TTL_SECONDS`, `DISPATCH_RADIUS_KM` | Rider offer expiry and search radius | `30`, `5` |
| `DELIVERY_RADIUS_KM`, `ESTIMATED_RIDER_SPEED_KMH` | Restaurant delivery coverage and basic ETA | `5`, `20` |
| `GEOCODER_USER_AGENT`, `GEOCODER_SEARCH_URL`, `GEOCODER_REVERSE_URL` | Address search and reverse geocoding | Nominatim URLs; use a real contact in the user agent for hosted use |
| `OPENAI_API_KEY`, `OPENAI_MODEL` | Server-side AI support | Empty key, `gpt-6.1-terra` |
| `SUPPORT_*_DELAY_MINUTES` | Business thresholds used by AI delay classification | Blank means the stage threshold is unconfigured |
| `ADMIN_NAME`, `ADMIN_EMAIL`, `ADMIN_PASSWORD` | Initial seeded admin account | Example values; use private credentials |

## Setup

### Run locally

Create `.env` from `.env.example`, set a private `JWT_SECRET` and admin password, then start Docker Desktop and run:

```sh
cp .env.example .env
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

### Local test logins

These accounts are Postman/demo fixtures. They are not production credentials. Restaurant and rider registrations begin as `PENDING`; approve them with the seeded admin before browsing their restaurant or receiving dispatch offers.

| Role | Email | Password | Notes |
|---|---|---|---|
| Customer | `customer.<timestamp>@example.com` | `a-long-password` | The Postman Register customer request generates a fresh email for each run. |
| Rider 1 | `rider1@gmail.com` | `rider1@12345` | Fixed Postman demo account. |
| Rider 2 | `rider2@gmail.com` | `rider2@12345` | Fixed Postman demo account. |
| Rider 3 | `rider3@gmail.com` | `rider3@12345` | Fixed Postman demo account. |
| Restaurant 1 | `res1@gmail.com` | `res1@12345` | Fixed Postman demo account. |
| Restaurant 2 | `res2@gmail.com` | `res2@12345` | Fixed Postman demo account. |
| Restaurant 3 | `res3@gmail.com` | `res3@12345` | Fixed Postman demo account. |
| Admin | `admin@gmail.com` | Value of `ADMIN_PASSWORD` in private `.env` | Set `ADMIN_EMAIL=admin@gmail.com` before running the seed command. The Postman collection keeps `adminPassword` blank for you to enter privately. |

The fixed demo passwords are intentionally listed for local testing only. Change them before any hosted use. The full requests are in [`api_collection.json`](api_collection.json).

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
| `POST` | `/api/support/ask` | Customer-only, ownership-checked AI order support (requires `OPENAI_API_KEY`) |
| `POST` | `/api/support/restaurant-ask` | Restaurant-only assistant for the next valid step on its own order |
| `POST` | `/api/support/suggestions/notify` | Customer sends an in-app notification to a restaurant suggested for their order |
| `GET` | `/api/notifications` | Restaurant lists customer-interest notifications |
| `PATCH` | `/api/notifications/:id/read` | Restaurant marks its notification read |

The complete request examples and variables are in [`api_collection.json`](api_collection.json).

## AI support setup

Set the API key in the ignored root `.env` file; never put it in browser code or commit it:

```env
OPENAI_API_KEY=your_api_key
OPENAI_MODEL=gpt-6.1-terra
```

Create the key in the [OpenAI API dashboard](https://platform.openai.com/api-keys). OpenAI API use is billed separately from ChatGPT. Compose passes the root `.env` into the API container. After changing the key, recreate the API service:

```sh
docker compose up -d --force-recreate api
```

Use `npm run openai:check` to make a small server-side connectivity request without printing the key. It uses API tokens. If it returns `404 model_not_found`, check that the API project behind the key can access `gpt-6.1-terra` or set `OPENAI_MODEL` to a model enabled for that project. The support endpoint returns `503 AI_NOT_CONFIGURED` when no key is set. The feature uses the official OpenAI Node SDK and Responses API with function calling; the model cannot query Prisma or Redis directly.

The request contract is:

```http
POST /api/support/ask
Authorization: Bearer <customer-jwt>
Content-Type: application/json
```

```json
{"order_id":"<owned-order-uuid>","question":"Where is my order?"}
```

The response includes `order_id`, a grounded `answer`, and optional `contacts` and `suggestions` arrays. The customer endpoint verifies that the signed-in customer owns the order before calling OpenAI and rechecks that scope for every tool call. The restaurant assistant uses a separate endpoint and exposes only its next-step tool for orders owned by that restaurant. Contact numbers are returned separately to the UI rather than sent to the model. AI delay classification only confirms a category if a stage threshold is configured. Set `SUPPORT_RESTAURANT_ACCEPTANCE_DELAY_MINUTES`, `SUPPORT_PREPARATION_DELAY_MINUTES`, `SUPPORT_RIDER_ASSIGNMENT_DELAY_MINUTES`, and `SUPPORT_DELIVERY_DELAY_MINUTES` after choosing the project’s desired business rules; blank thresholds are reported as unconfigured.

Exit chat closes the current browser chat view and clears its in-page messages; v1 does not persist conversation history. Restaurant notification cards refresh about every 10 seconds while the restaurant page is open.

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

Prisma models include users and role profiles, restaurants, menu items, orders and item snapshots, status history, payments and webhook events, refunds, rider offers and delivery assignments, restaurant suggestions and notifications. Payment is a mock provider integration. Paid-order cancellation/rejection records a pending refund; an external refund provider is not connected.

## Feature status

| Area | Status | Details / current limit |
|---|---|---|
| Auth and roles | Implemented | Customer, restaurant, rider and seeded admin; JWT auth, Zod validation and role/ownership checks. |
| Admin verification | Implemented | Admin approves or rejects restaurant and rider applications. |
| Restaurant and menu | Implemented | Approved restaurants are browseable; owners manage menu and restaurant location. |
| Order lifecycle | Implemented | Idempotent order creation, item/price snapshots, legal restaurant and rider status actions, history. |
| Payments | Mock integration | Signed, replay-protected success webhook. No external payment processor or real refund execution is connected. |
| Dispatch | Implemented, runtime load validation pending | BullMQ worker offers READY orders to nearby eligible riders, expires/advances offers, enforces capacity and retries unmatched orders. |
| Live tracking | Implemented | Rider GPS, Redis GEO, authenticated SSE and browser maps. ETA is a straight-line estimate, not road routing or traffic. |
| AI support | Implemented, provider availability pending | Customer order answers, restaurant next-step help, restaurant suggestions and opt-in notifications. OpenAI key, model access and API quota are required. Chat history is not persisted. |
| Frontend | Basic portals implemented | Customer, restaurant, rider and admin pages are served by the API. |
| CI and Render setup | Configured locally | `.github/workflows/ci.yml` runs `npm test` and builds the Docker image. `render.yaml` defines services and deploy-after-checks. These changes still need to be pushed and connected to a Render account. |
| Remaining engineering | Not implemented | OpenAPI/Swagger at `/docs`, road-routing ETA, dispatch race/integration tests, and the 200-order/100-rider simulator. |

## AI usage log

This log records setup and error observations only. The application does not maintain a token or cost ledger, and no API key is stored in this document. Check the OpenAI API dashboard for account usage and billing.

| Date | Model / activity | Result |
|---|---|---|
| 2026-12-27 | `npm run openai:check` with `gpt-5-mini` | The API project reported that it could not use this model. The project default was changed to `gpt-6.1-terra`. |
| 2026-12-27 | Follow-up provider check for `gpt-6.1-terra` | No successful check result was recorded. |
| 2026-12-27 | Customer AI support request | OpenAI returned HTTP 429; the app displayed `AI_RATE_LIMITED`. The current handler maps provider 429 responses to one generic message, so the precise rate, quota, or spend-limit reason is not recorded. |

The support service can make up to four Responses API rounds and eight backend tool calls for one question, with a 700-token output cap per model response. Tools are read-only for order data; restaurant notifications require a separate explicit customer action. See [ARCHITECTURE.md](ARCHITECTURE.md) for the system diagram, data model and design trade-offs.
