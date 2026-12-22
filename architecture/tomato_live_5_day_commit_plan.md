# Tomato Live --- 5-Day Backend Implementation & Commit Plan

**Project:** Tomato Live --- Order Dispatch and Live Tracking Backend\
**Plan dates:** 22--26 December 2026 (starting today)\
**Primary stack:** Node.js, Express, JavaScript, PostgreSQL, Prisma,
Redis, BullMQ, Socket.IO/SSE\
**Delivery target:** Public GitHub repository, working API contract,
automated tests, Docker-based local setup, README and `/docs` OpenAPI
documentation.

> **Execution rule:** Build a working vertical slice every day. Keep the
> exact evaluator routes, request fields, response fields and webhook
> signature format specified below. Do not spend the first days building
> a frontend; the API is the deliverable.

------------------------------------------------------------------------

# 1. Broad execution sequence --- end-to-end order of implementation

This is the overall sequence of the system, from a user's first
interaction to the background dispatch worker:

1.  **Project foundation** --- repository, Express app, environment
    config, Docker Compose, PostgreSQL, Prisma, Redis, logging and
    consistent error handling.
2.  **Actors and authentication** --- create customer, restaurant, rider
    and admin identities; hash passwords; issue JWTs; implement
    role-based authorization.
3.  **Restaurant and menu data** --- create restaurants, menu items,
    availability and location; seed development data.
4.  **Order creation** --- customer submits an order; validate items and
    restaurant; calculate the total on the server; require
    `Idempotency-Key`; create the order and order items transactionally.
5.  **Payment initiation and confirmation** --- create a pending
    payment; mock provider sends `payment.succeeded`; verify raw-body
    HMAC signature; deduplicate webhook event; mark payment paid and
    allow the order to proceed.
6.  **Restaurant order lifecycle** --- restaurant accepts the paid
    order, prepares it and marks it `READY`; enforce legal state
    transitions and persist status history.
7.  **Rider location ingestion** --- rider sends GPS pings every 5
    seconds; update Redis GEO and last-seen heartbeat; mark riders
    silent for 60 seconds offline.
8.  **Queue dispatch trigger** --- when an order becomes `READY`,
    enqueue a dispatch job; the HTTP request must not search for riders
    or wait for dispatch.
9.  **Candidate discovery** --- worker searches nearby online riders,
    filters unavailable/full riders and sorts candidates by distance.
10. **Offer creation and timeout** --- create a 30-second offer for one
    candidate; notify the rider; if it expires or is declined, offer to
    the next candidate.
11. **Rider acceptance and safe assignment** --- rider accepts through
    the required endpoint; use a PostgreSQL transaction, row
    locks/conditional updates and database constraints to prevent double
    assignment and capacity overrun.
12. **Pickup and delivery** --- rider picks up the order and later marks
    it delivered; enforce valid transitions and update rider
    capacity/availability.
13. **Live tracking and ETA** --- customer subscribes to their order
    using SSE or a documented WebSocket channel; send location, status
    and ETA updates.
14. **AI support and delay classification** --- support endpoint
    authenticates the customer, retrieves only their real order data
    through controlled tools and answers without inventing facts;
    classify operational delays.
15. **Hardening and evaluation** --- race tests, simulator, rate
    limiting, OpenAPI docs, Docker deployment, public GitHub repo,
    README and walkthrough preparation.
16. **Bonus** --- batch two compatible orders on one rider route;
    implement demand-aware dispatch prioritization/surge signal; add
    rate limiting if not already completed.

## Order lifecycle

``` text
CREATED / PAYMENT_PENDING
          |
          | verified payment.succeeded
          v
        PLACED
          |
          | restaurant accepts
          v
       ACCEPTED
          |
          | restaurant finishes preparation
          v
         READY
          |
          | dispatch worker offers to riders
          | one rider accepts atomically
          v
       ASSIGNED
          |
          | rider collects food
          v
      PICKED_UP
          |
          | rider completes delivery
          v
       DELIVERED
```

Cancellation and rejection are explicit branches, not arbitrary status
changes. Define allowed transitions in one state-machine module. Keep
payment status separate from order status. If the evaluator expects
`PLACED` as the public order status, expose that consistently after
payment succeeds; do not invent extra public states that break its
contract.

------------------------------------------------------------------------

# 2. Exact API contract from the project brief

These routes are evaluator-facing. Keep the paths and HTTP methods
exactly as written.

  ------------------------------------------------------------------------------------------
  Method                  Endpoint                                   Purpose
  ----------------------- ------------------------------------------ -----------------------
  `POST`                  `/api/orders`                              Create an order;
                                                                     require
                                                                     `Idempotency-Key`
                                                                     header

  `POST`                  `/api/orders/:id/status`                   Apply a legal order
                                                                     status transition

  `POST`                  `/api/riders/:id/location`                 Ingest rider location
                                                                     ping

  `POST`                  `/api/riders/:id/offers/:offerId/accept`   Accept a rider offer

  `GET`                   `/api/orders/:id`                          Get order details;
                                                                     response must include
                                                                     `id`, `status`, `total`

  `GET`                   `/api/orders/:id/track`                    SSE tracking stream, or
                                                                     use a WebSocket channel
                                                                     documented in README

  `GET`                   `/api/riders/:id/offers`                   Return offers for the
                                                                     specified rider

  `POST`                  `/api/payments/webhook`                    Verify and process
                                                                     payment webhook

  `POST`                  `/api/eval/actors`                         Evaluator-only actor
                                                                     creation hook

  `POST`                  `/api/support/ask`                         AI support grounded in
                                                                     real order data
  ------------------------------------------------------------------------------------------

**OpenAPI documentation must be available at:** `GET /docs`

### Required evaluator hook: create actors

Enable this route only when an environment flag is enabled (for example,
`ENABLE_EVAL_ENDPOINTS=true`). Do not expose it publicly in a production
deployment without deliberate protection.

Request:

``` json
{
  "riders": 100,
  "restaurants": 10,
  "customers": 200,
  "near": {
    "lat": 25.5941,
    "lng": 85.1376
  },
  "rider_capacity": 2
}
```

Response shape:

``` json
{
  "riders": [
    {
      "id": "rider-id",
      "token": "jwt",
      "capacity": 2
    }
  ],
  "restaurants": [
    {
      "id": "restaurant-id",
      "token": "jwt"
    }
  ],
  "customers": [
    {
      "id": "customer-id",
      "token": "jwt"
    }
  ]
}
```

The brief's OCR can make `lng` look like `Ing`; use the conventional
field name `lng` for longitude and document it consistently. Preserve
the response keys exactly.

### Required rider-offers response

`GET /api/riders/:id/offers`

``` json
{
  "offers": [
    {
      "offer_id": "offer-id",
      "order_id": "order-id"
    }
  ]
}
```

### Required payment webhook contract

`POST /api/payments/webhook`

Body:

``` json
{
  "id": "provider-event-id",
  "type": "payment.succeeded",
  "data": {
    "order_id": "order-id",
    "amount": 499
  }
}
```

Header format:

``` text
X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256>
```

The HMAC input is exactly:

``` text
<t>.<raw request body>
```

Use the configured secret:

``` text
PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test
```

The brief's OCR may render `v1` as `vl`; implement the standard `v1`
signature field and confirm the exact spelling against the original
image/brief if the evaluator specification explicitly says otherwise.
Verify the raw request bytes, enforce a timestamp tolerance, use
constant-time signature comparison, and deduplicate the provider event
ID.

### Order response contract

At minimum, `GET /api/orders/:id` must include:

``` json
{
  "id": "order-id",
  "status": "PLACED",
  "total": 499
}
```

Additional fields are fine, but do not rename or omit these fields.

### Suggested supporting APIs

These are useful for a complete product; they supplement, rather than
replace, the required contract.

  -------------------------------------------------------------------------------------------
  Method                  Endpoint                                    Purpose
  ----------------------- ------------------------------------------- -----------------------
  `POST`                  `/api/auth/register`                        Register a normal user

  `POST`                  `/api/auth/login`                           Login and issue JWT

  `GET`                   `/api/auth/me`                              Current authenticated
                                                                      actor

  `POST`                  `/api/restaurants`                          Create restaurant
                                                                      (admin)

  `GET`                   `/api/restaurants`                          List restaurants

  `GET`                   `/api/restaurants/:id/menu`                 Get menu

  `POST`                  `/api/restaurants/:id/menu`                 Add menu item

  `PATCH`                 `/api/menu-items/:id`                       Update menu item

  `GET`                   `/api/restaurants/:id/orders`               Restaurant's orders

  `POST`                  `/api/orders/:id/cancel`                    Cancel when policy
                                                                      permits

  `POST`                  `/api/riders/:id/availability`              Change rider
                                                                      availability

  `POST`                  `/api/riders/:id/offers/:offerId/decline`   Decline an offer

  `GET`                   `/api/admin/dispatch/metrics`               Dispatch and delay
                                                                      metrics

  `GET`                   `/health`                                   Liveness/readiness
                                                                      check
  -------------------------------------------------------------------------------------------

For status updates, validate the actor's role and ownership. A
restaurant can accept/mark ready; an assigned rider can mark picked
up/delivered. Never trust a client-supplied total, rider ID or role.

------------------------------------------------------------------------

# 3. Five-day implementation and commit plan

## Day 1 --- Tuesday, 22 December: Foundation, database, actors and authentication

### Goal

At the end of Day 1, the project starts locally with Docker Compose,
connects to PostgreSQL and Redis, has a Prisma schema, and supports
authenticated customer/restaurant/rider/admin actors.

### Implementation sequence

1.  Create the GitHub repository **after the brief unlocks**, as
    required. Make it public.
2.  Initialize Node.js project and install Express, Prisma, PostgreSQL
    driver, Redis client, Zod, JWT, password hashing, Helmet, CORS and
    Pino.
3.  Create a modular folder structure:
    -   `src/config`
    -   `src/modules/auth`
    -   `src/modules/users`
    -   `src/modules/restaurants`
    -   `src/middleware`
    -   `src/utils`
    -   `prisma`
    -   `tests`
4.  Create `Dockerfile` and `docker-compose.yml` for:
    -   API
    -   PostgreSQL
    -   Redis
5.  Configure `.env` and `.env.example`. Never commit `.env`.
6.  Create Prisma models:
    -   `User`
    -   `Restaurant`
    -   `Rider`
    -   `Customer`
    -   `MenuItem`
7.  Add role enum: `CUSTOMER`, `RESTAURANT`, `RIDER`, `ADMIN`.
8.  Add password hashing, JWT issuing and verification.
9.  Implement authentication and role middleware.
10. Add Zod validation and one consistent error response format.
11. Add `/health` and the gated `/api/eval/actors` hook.
12. Add initial seed script and verify the evaluator hook returns the
    required response shape.

### APIs to complete

-   `POST /api/auth/register`
-   `POST /api/auth/login`
-   `GET /api/auth/me`
-   `POST /api/eval/actors` --- gated by `ENABLE_EVAL_ENDPOINTS`
-   `GET /health`

### Day 1 acceptance checklist

-   [ ] `docker compose up --build` starts API, PostgreSQL and Redis.
-   [ ] Prisma migration runs successfully.
-   [ ] Four roles can authenticate.
-   [ ] Passwords are stored as hashes, never plaintext.
-   [ ] Invalid JWT returns `401`; wrong role returns `403`.
-   [ ] Request validation errors use the standard error format.
-   [ ] Eval actor endpoint returns `riders`, `restaurants`, `customers`
    with IDs and JWTs.
-   [ ] `.env` is ignored by Git; `.env.example` is committed.
-   [ ] README includes setup and run commands.

### Suggested commits

``` text
chore: initialize express backend and project scripts
chore: add docker compose for api postgres and redis
feat: add prisma schema and initial database migration
feat: implement jwt authentication and role authorization
feat: add eval actor factory and health endpoint
docs: add local development setup
```

**End-to-end proof:** Start the stack, create actors through the eval
hook, use a returned token against `/api/auth/me`, and verify role
restrictions.

------------------------------------------------------------------------

## Day 2 --- Wednesday, 23 December: Menu, order creation, idempotency, state machine and payments

### Goal

A customer can create an order exactly once, payment can be verified
through the signed webhook, and the restaurant can move the order
through legal states.

### Implementation sequence

1.  Add Prisma models:
    -   `Order`
    -   `OrderItem`
    -   `OrderStatusHistory`
    -   `Payment`
    -   `PaymentWebhookEvent`
    -   `IdempotencyRecord`
2.  Define relations, indexes, unique constraints and decimal money
    fields.
3.  Implement restaurant menu APIs and seed menu items.
4.  Implement `POST /api/orders`:
    -   Require `Idempotency-Key`.
    -   Authenticate customer.
    -   Validate restaurant and menu item IDs.
    -   Confirm items belong to the same restaurant.
    -   Calculate total on server using database prices.
    -   Create order and order items in a transaction.
    -   Store idempotency key and response/result.
    -   Repeated key with same request returns the original order.
    -   Repeated key with a different request returns a conflict.
5.  Create a pending payment record and mock payment flow.
6.  Implement raw-body handling for the payment webhook. Ensure the
    raw-body middleware runs before JSON parsing for this route.
7.  Verify `X-Signature`:
    -   Parse timestamp and `v1` signature.
    -   Check timestamp tolerance.
    -   Calculate HMAC-SHA256 over `<timestamp>.<raw body>`.
    -   Compare signatures with constant-time comparison.
    -   Reject invalid signatures.
8.  Deduplicate webhook events with a unique provider event ID.
9.  In one transaction, mark payment successful and move the order into
    the paid/placed state.
10. Implement a central order state machine and status history.
11. Implement `POST /api/orders/:id/status` with role/ownership checks
    and legal transitions.
12. Implement `GET /api/orders/:id`; ensure JSON includes `id`,
    `status`, `total`.

### APIs to complete

-   `GET /api/restaurants`
-   `GET /api/restaurants/:id/menu`
-   `POST /api/restaurants/:id/menu`
-   `POST /api/orders` --- required `Idempotency-Key`
-   `GET /api/orders/:id`
-   `POST /api/orders/:id/status`
-   `POST /api/payments/webhook`

### State rules to test

-   `PLACED -> ACCEPTED`
-   `ACCEPTED -> READY`
-   `READY -> PICKED_UP` only after a valid assignment exists
-   `PICKED_UP -> DELIVERED` only by the assigned rider
-   Cancellation only through explicitly allowed states and actor policy
-   Reject all illegal transitions with a consistent `409` response.

Keep payment status (`PENDING`, `SUCCEEDED`, `FAILED`, `REFUNDED`)
distinct from order status.

### Day 2 acceptance checklist

-   [ ] Missing idempotency key is rejected.
-   [ ] Same key and same payload does not create a duplicate.
-   [ ] Same key with a different payload is rejected.
-   [ ] Order total is calculated from trusted menu prices.
-   [ ] Order and order items are created atomically.
-   [ ] Forged webhook signature is rejected.
-   [ ] Expired webhook timestamp is rejected.
-   [ ] Replayed event is processed only once.
-   [ ] Payment success is required before restaurant acceptance.
-   [ ] Illegal state transitions are rejected.
-   [ ] `GET /api/orders/:id` includes `id`, `status`, `total`.

### Suggested commits

``` text
feat: add restaurant menu and order database models
feat: implement idempotent transactional order creation
feat: add order state machine and status history
feat: implement signed idempotent payment webhook
test: cover order idempotency state transitions and webhook security
docs: document order and payment APIs
```

**End-to-end proof:** Create a customer and restaurant using eval
actors, create an order with an idempotency key, send a correctly signed
payment webhook, fetch the order, then authenticate as the restaurant
and move it to `ACCEPTED` and `READY`.

------------------------------------------------------------------------

## Day 3 --- Thursday, 24 December: Rider location, Redis GEO and asynchronous dispatch

### Goal

When an order becomes `READY`, the HTTP request enqueues work and
returns. A background worker finds nearby riders, creates a 30-second
offer and safely handles expiry/retry.

### Implementation sequence

1.  Add rider operational fields:
    -   `isOnline`
    -   `isAvailable`
    -   `capacity`
    -   `activeOrderCount`
    -   `lastSeenAt`
2.  Add `RiderOffer` and `DeliveryAssignment` models.
3.  Set up Redis GEO:
    -   Store rider coordinates using `GEOADD`.
    -   Search candidates using `GEOSEARCH`.
    -   Store/update last-seen heartbeat.
4.  Implement `POST /api/riders/:id/location`:
    -   Authenticate the rider.
    -   Ensure token actor matches `:id`.
    -   Validate latitude/longitude ranges.
    -   Update Redis GEO and last-seen time.
    -   Update persistent rider state at a sensible cadence if required.
5.  Treat riders silent for more than 60 seconds as offline during
    candidate selection. Do not rely only on a one-time status field.
6.  Implement rider availability endpoint.
7.  Configure BullMQ queue and separate worker process.
8.  When order status changes to `READY`, enqueue a dispatch job. Do not
    run candidate discovery inside the HTTP request.
9.  Worker searches within a configurable radius, filters
    online/available riders with remaining capacity, and orders
    candidates by distance.
10. Create one offer with a 30-second expiry and notify the rider.
11. Schedule delayed expiry using BullMQ. On expiry, recheck offer
    status in the database; if still pending, expire it and enqueue the
    next candidate.
12. Implement `GET /api/riders/:id/offers` with exact response shape.
13. Implement offer decline endpoint as a useful supporting API.
14. Implement acceptance endpoint using a transaction:
    -   Lock/check the order and rider rows.
    -   Ensure order has no active assignment.
    -   Ensure offer belongs to rider, is pending and unexpired.
    -   Ensure rider has remaining capacity.
    -   Create assignment.
    -   Increment active order count.
    -   Mark offer accepted and competing offers expired/cancelled.
    -   Commit all changes together.
15. Add database-level protection against multiple active assignments
    for one order and enforce capacity in the transaction. Redis is
    candidate discovery, not the assignment authority.

### APIs to complete

-   `POST /api/riders/:id/location`
-   `GET /api/riders/:id/offers`
-   `POST /api/riders/:id/offers/:offerId/accept`
-   `POST /api/riders/:id/offers/:offerId/decline` --- supporting
-   `POST /api/riders/:id/availability` --- supporting
-   `POST /api/orders/:id/status` --- `READY` triggers queue job

### Day 3 acceptance checklist

-   [ ] Rider location ping updates Redis GEO.
-   [ ] Location pings are accepted at the expected 5-second cadence
    without excessive relational writes.
-   [ ] Rider with no ping for 60 seconds is excluded.
-   [ ] Busy/offline/full riders are excluded.
-   [ ] Nearest eligible rider receives the first offer.
-   [ ] Offer expires after 30 seconds.
-   [ ] Expired/declined offer advances to the next candidate.
-   [ ] HTTP status update does not wait for dispatch.
-   [ ] Worker can be restarted without losing queued jobs.
-   [ ] Two concurrent accept requests cannot assign one order twice.
-   [ ] A rider cannot exceed capacity.
-   [ ] Late acceptance after expiry is rejected.
-   [ ] `GET /api/riders/:id/offers` returns
    `{ "offers": [{ "offer_id": "...", "order_id": "..." }] }`.

### Suggested commits

``` text
feat: add rider location ingestion and redis geospatial index
feat: add rider heartbeat and offline filtering
feat: add bullmq dispatch queue and worker
feat: implement nearest rider offers and 30 second expiry
feat: implement transactional capacity safe rider acceptance
test: cover offer expiry and concurrent assignment
```

**End-to-end proof:** Create actors, send location pings for multiple
riders, create and pay for an order, mark it `READY`, verify the nearest
eligible rider receives an offer, accept it, and verify the assignment
and rider capacity in PostgreSQL.

------------------------------------------------------------------------

## Day 4 --- Friday, 25 December: Live tracking, ETA, AI support and operational visibility

### Goal

A customer can follow the assigned rider live, receive status updates
and ETA, and ask support questions that are answered from actual
database state.

### Implementation sequence

1.  Choose one tracking transport:
    -   **Preferred for the required endpoint:** SSE at
        `GET /api/orders/:id/track`.
    -   Alternative: Socket.IO channel, documented exactly in README.
2.  Implement authenticated order subscription. Verify the requesting
    customer owns the order; allow authorized restaurant/admin/rider
    access only where appropriate.
3.  Send initial order state when the stream opens.
4.  When rider location changes, publish updates to the order's tracking
    stream.
5.  Send order status events as state changes.
6.  Calculate ETA:
    -   Initial version: distance / configurable estimated speed.
    -   Better version: OSRM route duration.
    -   Recalculate on meaningful location changes, not every tiny GPS
        movement.
7.  Include timestamp, coordinates, status and ETA in tracking events.
8.  Handle SSE heartbeats, reconnects and cleanup when clients
    disconnect.
9.  Implement `POST /api/support/ask`.
10. Authenticate customer and scope every query to that customer's
    orders.
11. Create controlled support tools such as:
    -   `getOrderStatus(orderId, customerId)`
    -   `getRiderEta(orderId, customerId)`
    -   `getOrderTimeline(orderId, customerId)`
    -   `getDelayReason(orderId, customerId)`
12. Use an LLM API with tool calling. The model must not receive
    unrestricted database access.
13. If the database lacks a reason for a delay, the assistant must say
    the reason is unknown; never fabricate a status or explanation.
14. Add delay classification categories:
    -   `RESTAURANT_DELAY`
    -   `RIDER_ASSIGNMENT_DELAY`
    -   `TRAFFIC_DELAY`
    -   `PAYMENT_DELAY`
    -   `SYSTEM_DELAY`
    -   `UNKNOWN`
15. Add structured logs and basic operational metrics for order age,
    dispatch attempts, offer expiry, assignment time and delay category.
16. Add rate limiting to sensitive endpoints (login, order creation,
    support and location ingestion).

### APIs to complete

-   `GET /api/orders/:id/track` --- SSE, or documented WebSocket
    alternative
-   `POST /api/support/ask`
-   `GET /api/admin/dispatch/metrics` --- supporting operational
    endpoint
-   `POST /api/riders/:id/location` --- publishes tracking updates
-   `GET /api/orders/:id` --- include tracking-relevant assignment/ETA
    fields where authorized

### Example SSE events

``` text
event: order.status
data: {"order_id":"order-id","status":"PICKED_UP"}

event: rider.location
data: {"order_id":"order-id","lat":25.59,"lng":85.13,"eta_minutes":8}

event: order.eta
data: {"order_id":"order-id","eta_minutes":7}
```

### Day 4 acceptance checklist

-   [ ] Only authorized users can subscribe to an order's tracking
    stream.
-   [ ] Customer receives initial state and subsequent location/status
    events.
-   [ ] Rider location updates reach the correct order only.
-   [ ] ETA is non-negative and based on available route/distance data.
-   [ ] SSE reconnect and disconnect behavior is handled, or WebSocket
    channel is fully documented.
-   [ ] Support endpoint retrieves real order state using controlled
    tools.
-   [ ] Customer cannot query another customer's order through support.
-   [ ] Unknown delay causes an honest "unknown" answer, not a
    hallucinated explanation.
-   [ ] Delay category is persisted or otherwise visible to operations.
-   [ ] Rate limits return a clear `429` response.
-   [ ] Logs do not expose passwords, JWTs, payment secrets or sensitive
    raw payloads.

### Suggested commits

``` text
feat: add authenticated order tracking stream
feat: publish rider location and order status events
feat: calculate and update delivery eta
feat: add database grounded ai support tools
feat: classify delivery delays and expose ops metrics
feat: add rate limiting and structured logging
test: cover tracking authorization and support data isolation
```

**End-to-end proof:** Place and pay for an order, dispatch and assign a
rider, connect as the customer to the tracking stream, send a new rider
location ping, verify a live event and ETA, then ask support for the
order status and confirm the answer matches the database.

------------------------------------------------------------------------

## Day 5 --- Saturday, 26 December: Race tests, simulator, bonus, documentation and final deployment

### Goal

Complete the evaluator-facing behavior, prove concurrency safety under
load, implement bonus scope where time permits, and publish a
reproducible public repository.

### Implementation sequence

1.  Run all unit and integration tests from a clean database.
2.  Add dispatch race tests:
    -   Two workers attempt to assign the same rider.
    -   Two riders attempt to accept the same order.
    -   One rider attempts to accept two orders when capacity is one.
    -   Rider accepts at the same time the offer expires.
    -   Worker retries a job after a crash.
3.  Build `scripts/simulator.js`:
    -   Create 100 moving riders.
    -   Create 200 orders for the good-to-have requirement.
    -   Also support the evaluator load: 100 riders and 300 orders in
        two minutes.
    -   Send rider location pings.
    -   Trigger order-ready dispatch.
    -   Accept offers with simulated rider behavior.
    -   Record dispatch latency, assignment success, expired offers,
        queue failures and duplicate assignments.
4.  Verify the key invariant: zero double assignments and no rider above
    capacity.
5.  Add the bonus features in this order:
    -   **Rate limiting** should already be completed on Day 4; verify
        it.
    -   **Batching two orders:** only batch when rider capacity permits
        and route/destination compatibility is acceptable. Model a batch
        explicitly; do not fake this by assigning one rider to two
        unrelated active jobs.
    -   **Surge-aware assignment:** calculate demand-to-supply pressure
        and use it to adjust dispatch priority/radius or expose an
        operational surge signal. Keep pricing policy separate.
6.  Add OpenAPI documentation and host Swagger UI at `/docs`.
7.  Complete README:
    -   Project overview and architecture diagram.
    -   Prerequisites and environment variables.
    -   Docker startup and migrations.
    -   Exact API contract and sample requests.
    -   Eval hook enablement.
    -   Payment webhook signing example and secret configuration.
    -   SSE/WebSocket subscription instructions.
    -   Test and simulator commands.
    -   Concurrency guarantees and known limitations.
    -   Deployment instructions.
8.  Add GitHub Actions workflow to install dependencies, run lint/tests
    and validate build.
9.  Verify public repository and deployment environment variables.
10. Run a final clean end-to-end test using only documented steps.

### APIs and documentation to verify

All required routes from Section 2, especially:

-   `POST /api/orders`
-   `POST /api/orders/:id/status`
-   `POST /api/riders/:id/location`
-   `POST /api/riders/:id/offers/:offerId/accept`
-   `GET /api/orders/:id`
-   `GET /api/orders/:id/track` or documented WebSocket channel
-   `GET /api/riders/:id/offers`
-   `POST /api/payments/webhook`
-   `POST /api/eval/actors`
-   `POST /api/support/ask`
-   `GET /docs`

### Day 5 acceptance checklist

-   [ ] Unit and integration tests pass from a clean setup.
-   [ ] Race tests demonstrate no double assignment.
-   [ ] Rider capacity is never exceeded.
-   [ ] Late offer acceptance is rejected.
-   [ ] Simulator supports 100 riders and 300 orders in two minutes.
-   [ ] Simulator reports dispatch latency and invariant violations.
-   [ ] 200-order/100-rider good-to-have simulator scenario is
    supported.
-   [ ] At least one bonus feature is implemented and demonstrated; aim
    for all three if time allows.
-   [ ] `/docs` renders OpenAPI documentation.
-   [ ] README allows another developer to run and test the project
    without asking for missing steps.
-   [ ] `.env`, credentials and secrets are not committed.
-   [ ] GitHub repository is public.
-   [ ] CI passes.
-   [ ] Final end-to-end walkthrough is recorded in README or a short
    demo.

### Suggested commits

``` text
test: add dispatch race and rider capacity integration tests
feat: add 100 rider 300 order load simulator
feat: batch compatible deliveries within rider capacity
feat: add demand aware dispatch prioritization
docs: publish openapi specification and complete readme
ci: add github actions test workflow
chore: prepare production configuration and final release
```

**End-to-end proof:** Start from a clean Docker environment, run
migrations, enable evaluator hooks, create actors, simulate rider pings,
create/pay orders, trigger dispatch, accept offers, verify tracking and
support, then run the concurrency/load simulator and inspect its
invariant report.

------------------------------------------------------------------------

# 4. Environment variables checklist

Create `.env.example` with placeholders (never commit actual secrets):

``` dotenv
NODE_ENV=development
PORT=5000

DATABASE_URL=postgresql://postgres:postgres@postgres:5432/tomato_live
REDIS_URL=redis://redis:6379

JWT_SECRET=replace_with_long_random_secret
JWT_EXPIRES_IN=1d

ENABLE_EVAL_ENDPOINTS=true

PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test
PAYMENT_WEBHOOK_TOLERANCE_SECONDS=300

DISPATCH_RADIUS_KM=5
RIDER_OFFER_TTL_SECONDS=30
RIDER_OFFLINE_AFTER_SECONDS=60
RIDER_LOCATION_PING_SECONDS=5

AI_API_KEY=
AI_MODEL=

OSRM_BASE_URL=
```

In production, set secrets through deployment environment/secret
management. The evaluator's specified webhook secret must be configured
in the evaluator deployment if its tests sign events with that value. Do
not reuse test secrets as real production secrets.

------------------------------------------------------------------------

# 5. Core database invariants --- do not compromise these

These rules matter more than simply having every endpoint return `200`.

1.  **One order, at most one active assignment.** Enforce with
    transaction logic and a database constraint/index where supported.
2.  **Rider active workload never exceeds capacity.** Lock the rider row
    and check capacity inside the same transaction that creates the
    assignment.
3.  **An offer can be accepted only by its target rider and before
    expiry.**
4.  **A late acceptance cannot revive an expired offer.**
5.  **A paid order is required before restaurant acceptance.**
6.  **A webhook event is processed at most once.** Unique provider event
    ID.
7.  **An idempotency key cannot create multiple orders.**
8.  **Every order status transition is validated and recorded.**
9.  **Location freshness is checked at dispatch time.** A stale Redis
    GEO point must not make a rider eligible.
10. **Redis is not the source of truth for payment, orders or
    assignment.** PostgreSQL is authoritative.

For dispatch concurrency, do not depend on "check availability, then
update" as two separate unprotected operations. Use a transaction with
row locks or conditional updates and database constraints. Make queue
jobs idempotent because workers can retry.

------------------------------------------------------------------------

# 6. Final evaluation mapping

  ------------------------------------------------------------------------
  Brief requirement                      Planned day Evidence to show
  --------------------- ---------------------------- ---------------------
  M1 Auth and roles                                1 JWT, roles,
                                                     validation, error
                                                     format

  M2 State                                         2 Legal transitions,
  machine/idempotency                                duplicate request
                                                     test

  M3 Location and                                  3 Redis GEO, 5-second
  offline detection                                  pings, 60-second
                                                     timeout

  M4 Concurrent                              3 and 5 30-second offers,
  dispatch                                           capacity and race
                                                     tests

  M5 Tracking and ETA                              4 SSE/WebSocket events
                                                     and ETA

  M6 Payment webhook                               2 HMAC verification and
                                                     replay rejection

  M7 AI support and                                4 Grounded tool calls
  delay reasons                                      and delay
                                                     classification

  G1 Dispatch race                                 5 Concurrent test
  integration tests                                  report

  G2 200 orders / 100                              5 Simulator output
  moving riders                                      

  Bonus: batch two                                 5 Capacity-aware batch
  orders                                             demonstration

  Bonus: surge-aware                               5 Demand-aware dispatch
  assignment                                         demonstration

  Bonus: rate limiting                             4 `429` behavior and
                                                     tests

  API docs and                                     5 `/docs`, README, CI,
  engineering                                        public repo
  ------------------------------------------------------------------------

------------------------------------------------------------------------

# 7. Final recommended working order

If time becomes tight, preserve the following priority. A complete,
correct mandatory workflow is more valuable than three superficial bonus
features.

**Must work first:**

1.  Authentication and evaluator actor hook.
2.  Idempotent order creation and required order response.
3.  Signed, replay-safe payment webhook.
4.  Order state machine.
5.  Redis location ingestion and 60-second offline handling.
6.  BullMQ dispatch outside the HTTP request.
7.  30-second offers and exact evaluator offer endpoint.
8.  Atomic rider acceptance and capacity enforcement.
9.  Live tracking and ETA.
10. Grounded AI support.
11. Race tests, simulator, `/docs`, README and public repository.

**Then add:** batching, surge-aware assignment and further performance
improvements.

The project should be demonstrable as one complete journey: **customer
creates and pays for an order → restaurant marks it ready → queue worker
finds a rider → rider accepts → customer tracks rider live → rider
delivers → AI support reports the actual order state.**

That end-to-end journey is the main definition of done for this five-day
plan.
