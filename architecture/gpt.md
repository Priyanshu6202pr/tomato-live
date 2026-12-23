# Tomato Live — Complete Backend Flow and API Plan

## 1. Actors and responsibilities

- **Customer:** registers, browses restaurants and menus, manages cart, places orders, pays and tracks delivery.
- **Restaurant:** registers, manages menu, receives orders, accepts/rejects them and marks food ready.
- **Rider:** registers, goes online/offline, shares location, receives offers and completes deliveries.
- **Admin:** verifies restaurants and riders.
- **System/workers:** process payment events, dispatch orders and publish tracking updates.

The frontend is optional. Use Postman with separate authentication tokens to simulate each actor.

### Admin account setup
Admin accounts are provisioned by a trusted operator with the database seed command; there is no public admin registration endpoint. Configure `ADMIN_NAME`, `ADMIN_EMAIL` and a strong `ADMIN_PASSWORD`, run the seed command after applying migrations, then use the normal `POST /api/auth/login` endpoint. The returned JWT has role `ADMIN` and is required for admin verification routes. Never allow a public request body to select the `ADMIN` role.

Example local setup: put `ADMIN_EMAIL` and `ADMIN_PASSWORD` in the untracked `.env`, then run `docker compose exec api npm run prisma:seed`. The seed creates or updates that one admin account. Log in with `POST /api/auth/login` using those credentials; there is intentionally no `POST /api/auth/register/admin` endpoint.

## 2. End-to-end workflow

### A. Registration and verification
1. Customer registers and logs in.
2. Restaurant owner registers; restaurant verification starts as `PENDING`.
3. Rider registers; rider verification starts as `PENDING`.
4. Create the initial admin securely using a database seed or controlled setup. Never expose public admin registration.
5. Admin reviews and approves/rejects restaurant and rider applications.
6. Only approved restaurants can become active and receive orders. Only approved riders can go online and receive offers.

Verification and availability are separate: an approved rider may be offline; an approved restaurant may be inactive.

### B. Browse, menu and cart
1. Customer fetches the restaurant list.
2. Customer opens a restaurant and fetches its menu.
3. Customer adds/removes items and changes quantities in the cart.
4. Initially allow **one restaurant per cart**.
5. Backend calculates prices from database values, never client-supplied prices.

### C. Order and payment
1. Customer submits an order request.
2. Backend validates cart, restaurant, item availability and delivery details.
3. Backend calculates the total and creates an order with payment pending.
4. Backend initiates payment through the mock provider.
5. Provider sends a signed webhook.
6. Backend verifies the signature and processes the event idempotently.
7. On success, payment becomes `SUCCEEDED` and order becomes `PLACED`; restaurant can now see it.
8. On failure, restaurant must not receive the order for preparation.

Use an `Idempotency-Key` for order creation so retries do not create duplicate orders.

### D. Restaurant processing
1. Restaurant fetches its incoming orders.
2. Restaurant accepts or rejects each order independently.
3. If accepted, the public order status moves from `PLACED` to `ACCEPTED`.
4. Restaurant prepares the food. A three-second delay can be simulated in a demo or test, but should not be hardcoded as a business rule or used as a required public status transition.
5. Restaurant marks the order `READY`; the required public path is `PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED`. Preparation metadata or a private `PREPARING` state is optional, but evaluator-facing status responses must preserve the required path.
6. Backend commits the status change and enqueues a dispatch job. Keep assignment in the delivery-assignment model rather than requiring an extra public `ASSIGNED` order status.

If a restaurant rejects an already-paid order, initiate or record a refund workflow; do not silently discard the payment.

### E. Rider dispatch
1. A BullMQ dispatch job is created only when an order becomes `READY`.
2. A background worker processes the job; rider selection must not run inside the restaurant HTTP request.
3. Worker searches Redis GEO for nearby riders.
4. Filter candidates: admin-approved, online, location ping within 60 seconds, and below delivery capacity.
5. Select a suitable nearby rider and create an offer.
6. Rider has 30 seconds to accept.
7. If rejected or expired, try another eligible rider.
8. On acceptance, create the delivery assignment. Mark `PICKED_UP` only when the rider actually picks up the food.

Protect assignment with database transactions, row locks or conditional updates. Enforce one active assignment per order and never exceed rider capacity.

### F. Live tracking and completion
1. Rider app sends location pings approximately every five seconds.
2. Backend updates current location in Redis GEO and refreshes last-seen time.
3. Customer connects to the tracking endpoint using SSE (or a documented WebSocket alternative).
4. Backend streams rider location, order status, distance and ETA.
5. Rider marks the order delivered after handoff.
6. Backend sets `DELIVERED`, closes the assignment and releases rider capacity.

Tracking must be authorized: only the customer who owns the order and permitted operational roles may access it.

---

## 3. Planned API catalogue

### A. Authentication
| Method | Endpoint | Purpose |
|---|---|---|
| POST | `/api/auth/register` | Register customer |
| POST | `/api/auth/login` | Login |
| POST | `/api/auth/register/restaurant` | Register restaurant owner and restaurant |
| POST | `/api/auth/register/rider` | Register rider |
| POST | `/api/auth/refresh` | Refresh token, if implemented |
| POST | `/api/auth/logout` | Revoke refresh token, if implemented |

Admin registration is not public; seed/provision the initial admin securely.

### B. Admin verification
| Method | Endpoint | Purpose |
|---|---|---|
| GET | `/api/admin/verifications/pending` | List pending restaurant/rider applications |
| POST | `/api/admin/restaurants/:id/verify` | Approve restaurant |
| POST | `/api/admin/restaurants/:id/reject` | Reject restaurant |
| POST | `/api/admin/riders/:id/verify` | Approve rider |
| POST | `/api/admin/riders/:id/reject` | Reject rider |

Require an authenticated admin role. Verification status can be `PENDING`, `APPROVED` or `REJECTED`.

### C. Restaurants and menus
| Method | Endpoint | Purpose |
|---|---|---|
| GET | `/api/restaurants` | Browse active, approved restaurants; pagination/location filters |
| GET | `/api/restaurants/:id` | Restaurant details |
| GET | `/api/restaurants/:id/menu` | Restaurant menu |
| POST | `/api/restaurants/:id/menu` | Add menu item |
| PATCH | `/api/menu-items/:id` | Update menu item |
| DELETE | `/api/menu-items/:id` | Remove menu item (supporting route) |

Menu writes require the owning restaurant account. `MenuCategory` is optional initially.

### D. Cart (optional; frontend/Postman state is enough initially)
| Method | Endpoint | Purpose |
|---|---|---|
| GET | `/api/cart` | Get customer's cart |
| POST | `/api/cart/items` | Add item / increase quantity |
| PATCH | `/api/cart/items/:id` | Change quantity |
| DELETE | `/api/cart/items/:id` | Remove one item |
| DELETE | `/api/cart` | Clear cart |

Initially allow items from one restaurant only. The server validates availability and calculates prices.
For the first backend slice, keep the cart in the client/Postman and submit its items to `POST /api/orders`. Do not build these cart routes or `Cart`/`CartItem` tables until there is a concrete need for server-persisted carts.

### E. Orders
| Method | Endpoint | Purpose |
|---|---|---|
| POST | `/api/orders` | Create order from cart; require `Idempotency-Key` |
| GET | `/api/orders/:id` | Get order details for authorized actor |
| POST | `/api/orders/:id/status` | Update status subject to role/state-machine rules |
| POST | `/api/orders/:id/cancel` | Cancel if policy permits |
| GET | `/api/restaurants/:id/orders` | Fetch restaurant's incoming/active orders |

The status endpoint is shared, but authorization and allowed transitions depend on the actor. Restaurant: `PLACED -> ACCEPTED` or rejection; then `ACCEPTED -> READY`. Rider handles pickup and delivery states. Customer cancellation follows a defined policy. Keep payment status separate from order status. Preserve the evaluator-facing successful path `PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED`.

### F. Payments
| Method | Endpoint | Purpose |
|---|---|---|
| POST | `/api/payments/create` | Initiate mock payment |
| POST | `/api/payments/webhook` | Receive and verify provider events |

Webhook requirements:
- Verify `X-Signature` using HMAC-SHA256 over the exact raw request body and timestamp.
- Reject timestamps outside a configured tolerance window and compare signatures with a constant-time comparison.
- Use evaluator deployment secret `whsec_aiopen_r2_test`.
- Deduplicate webhook events by provider event ID.
- Never trust a client-side claim that payment succeeded.

Expected evaluator webhook body:
```json
{
  "id": "event-id",
  "type": "payment.succeeded",
  "data": {
    "order_id": "order-id",
    "amount": 500
  }
}
```

### G. Rider operations and dispatch
| Method | Endpoint | Purpose |
|---|---|---|
| POST | `/api/riders/:id/availability` | Go online/offline; rider may update only their own availability |
| POST | `/api/riders/:id/location` | Ingest location ping |
| GET | `/api/riders/:id/offers` | List rider's offers |
| POST | `/api/riders/:id/offers/:offerId/accept` | Accept delivery offer |
| POST | `/api/riders/:id/offers/:offerId/decline` | Decline offer (supporting route) |

Authenticate location updates and ensure a rider can update only their own location. Pings are expected about every five seconds. Riders silent for 60 seconds become offline. Offers expire after 30 seconds. Only approved, online riders receive offers.

### H. Live tracking
| Method | Endpoint | Purpose |
|---|---|---|
| GET | `/api/orders/:id/track` | SSE stream for status, rider location, distance and ETA |

SSE is a good first implementation because updates mainly travel from server to customer. If using WebSockets instead, document the channel and event format in the README.

### I. Support / AI
| Method | Endpoint | Purpose |
|---|---|---|
| POST | `/api/support/ask` | Answer order questions using authenticated, real order data |

Use controlled backend functions/tools to retrieve actual order status and delay information. Never invent status or ETA.

### J. Evaluation and docs
| Method | Endpoint | Purpose |
|---|---|---|
| POST | `/api/eval/actors` | Create test actors; enabled only behind an environment flag |
| GET | `/docs` | OpenAPI / Swagger documentation |

Expected evaluator actor request:
```json
{
  "riders": 3,
  "restaurants": 1,
  "customers": 1,
  "near": { "lat": 25.5941, "lng": 85.1376 },
  "rider_capacity": 2
}
```

The endpoint returns actor IDs and authentication tokens. It is a testing utility, not production registration.

---

## 4. Original evaluator-required API contract

Preserve these exact routes and behaviours from the original Tomato Live brief:

| Method | Required endpoint | Requirement |
|---|---|---|
| POST | `/api/orders` | Must accept `Idempotency-Key` |
| POST | `/api/orders/:id/status` | Legal state transitions |
| POST | `/api/riders/:id/location` | Ingest rider location |
| POST | `/api/riders/:id/offers/:offerId/accept` | Accept offer |
| GET | `/api/orders/:id` | Include `id`, `status`, `total` |
| GET | `/api/orders/:id/track` | SSE or documented WebSocket |
| POST | `/api/eval/actors` | Test actors; environment-flag protected |
| GET | `/api/riders/:id/offers` | Return `{\"offers\":[{\"offer_id\":\"...\",\"order_id\":\"...\"}]}` |
| POST | `/api/payments/webhook` | Verify signed payment webhook |
| GET | `/docs` | OpenAPI documentation |

Webhook signature format:
```text
X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
```

Set evaluator deployment webhook secret to:
```text
whsec_aiopen_r2_test
```

The original brief also requires:
- JWT roles: customer, restaurant, rider and admin.
- Consistent validation and error responses.
- Legal order transitions and idempotent order creation.
- Efficient rider location storage (Redis GEO, PostGIS or equivalent).
- Riders silent for 60 seconds become offline.
- Dispatch when an order becomes READY.
- Offer acceptance within 30 seconds, then try another rider if it expires.
- Concurrency-safe assignment: no double assignment and no rider over capacity.
- Live tracking and updating ETA.
- Idempotent payment webhook handling.
- AI support based on real order data.
- Good-to-have dispatch race tests and a simulator for 200 orders / 100 moving riders.
- Evaluator load scenario: 100 riders and 300 orders in two minutes, with zero double assignments and no rider exceeding capacity.
- Bonus: batching two orders on one route, surge-aware assignment and rate limiting.

---

## 5. Which operations need queues?

Not every simultaneous request requires a message queue.

| Activity | Main mechanism | Why |
|---|---|---|
| Many users logging in | Concurrent HTTP requests, app servers and database | Login needs immediate response |
| Browsing menus | Concurrent HTTP requests and database/cache | Read and return data |
| Adding cart items | HTTP requests and database transactions | Immediate update |
| Many customers placing orders | HTTP requests + PostgreSQL writes/constraints | Persist each order safely |
| Restaurant viewing incoming orders | Query PostgreSQL | Orders are durable records |
| Restaurant preparation scheduling | Initially database statuses / transactional capacity rules | Kitchen scheduling is a business rule |
| Sending emails/notifications | Background queue such as BullMQ | Work can happen asynchronously |
| Dispatching a READY order | BullMQ | Background search, retries and offer expiry |
| Processing location pings | HTTP ingestion + Redis GEO | Fast current-location updates |
| Live tracking | SSE / WebSocket | Push updates to connected customers |

A restaurant can receive many orders simultaneously. Store every order in PostgreSQL and let the restaurant fetch its pending orders. If enforcing a maximum number of orders being prepared simultaneously, implement a kitchen preparation-capacity mechanism. This is separate from BullMQ.

For the first implementation:
- PostgreSQL is the durable source of truth for orders.
- Redis GEO stores current rider locations.
- BullMQ handles dispatch jobs and other genuine background tasks.
- Do not add a queue merely because many users make requests simultaneously.

---

## 6. Suggested database models

**Authentication and actors**
- `User`
- `Customer`
- `Restaurant`
- `Rider`

**Restaurant and catalogue**
- `MenuCategory` (optional initially)
- `MenuItem`

**Cart and ordering**
- `Order`
- `OrderItem`
- `OrderStatusHistory`

**Payments**
- `Payment`
- `PaymentWebhookEvent`

**Dispatch and delivery**
- `RiderOffer`
- `DeliveryAssignment`

**Optional later**
- `Cart` / `CartItem` only if server-persisted carts are needed
- `Address`
- `Refund`
- `Review`
- `Notification`

Modelling notes:
- Use one `User` table with a role and one-to-one profiles for customer, restaurant owner and rider. Admin can be a `User` with role `ADMIN`.
- Store item name and unit-price snapshots in `OrderItem`, so later menu changes do not alter historical orders.
- Store delivery address and destination coordinates on the order, or reference a saved address and snapshot its details.
- Store verification status on restaurant/rider records, plus who verified them and when.
- Use a unique provider event ID for webhook deduplication.
- Scope idempotency keys to the authenticated customer and store a request hash to detect reuse with a different payload.
- Use database transactions/constraints to enforce one active assignment per order and rider capacity.
- Redis GEO is not a Prisma model; it is a Redis data structure.

---

## 7. Postman testing workflow (no frontend required)

Create Postman environment variables:
```text
baseUrl
customerToken
restaurantToken
riderToken
adminToken
orderId
offerId
```

Test in this order:
1. Create or seed an admin account.
2. Register a restaurant.
3. Login as admin and approve the restaurant.
4. Register a rider.
5. Login as admin and approve the rider.
6. Register a customer.
7. Customer fetches restaurants and the chosen restaurant's menu.
8. Customer adds menu items to the cart.
9. Customer creates an order with an `Idempotency-Key`.
10. Initiate mock payment and send a correctly signed success webhook.
11. Restaurant fetches incoming orders and accepts the order.
12. Restaurant accepts it, prepares food (optionally simulate three seconds outside the status API), then moves the public status directly to `READY`.
13. Confirm the READY transition enqueued a dispatch job.
14. Send rider location pings and make the rider online.
15. Worker finds the rider and creates an offer.
16. Rider fetches offers and accepts one.
17. Customer connects to the SSE tracking endpoint.
18. Rider sends new location pings; customer receives tracking updates.
19. Rider marks the order delivered.
20. Verify final order state, payment state and delivery assignment.

Use separate Postman requests/tokens to simulate each actor. A script can later automate repeated location pings and load tests.

---

## 8. Recommended implementation order

1. Project setup, configuration, database, Prisma and error handling.
2. Authentication, JWT and role-based authorization.
3. Restaurant/rider registration and admin verification.
4. Restaurant browsing, menu management and cart.
5. Order creation, idempotency and order state machine.
6. Mock payment and signed, idempotent webhook.
7. Restaurant incoming-order workflow.
8. Rider availability and location ingestion with Redis GEO.
9. BullMQ dispatch worker, offers, expiry and safe acceptance.
10. SSE tracking, distance and ETA.
11. AI support using real order data.
12. Tests, dispatch race simulator, Docker, deployment and OpenAPI docs.

**Scope guidance:** This expanded plan adds a customer-facing food-ordering experience to the original Tomato Live assignment. Keep all evaluator-required routes and dispatch requirements intact. Implement menu/cart simply, and reserve most engineering effort for payment correctness, concurrency-safe dispatch, location ingestion and live tracking.
