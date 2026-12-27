# Tomato Live Architecture

Tomato Live is a single Node.js application with separate API and dispatch-worker processes. PostgreSQL stores durable business records. Redis-compatible Key Value stores rider positions, short-lived heartbeats, live events and BullMQ jobs. The browser portals are static files served by the API.

## System diagram

```mermaid
flowchart LR
  subgraph Browser[Browser]
    Customer[Customer portal]
    Restaurant[Restaurant portal]
    Rider[Rider portal]
    Admin[Admin portal]
  end

  subgraph App[Tomato Live application]
    API[Express API<br/>auth, validation, orders, tracking]
    UI[public HTML, CSS and JavaScript]
    Worker[BullMQ dispatch worker]
    Support[Support tool executor]
  end

  PG[(PostgreSQL<br/>Prisma models)]
  KV[(Redis-compatible Key Value<br/>BullMQ, GEO, heartbeats, Pub/Sub)]
  OpenAI[OpenAI Responses API]
  MockPay[Mock payment provider]

  Customer -->|HTTPS / REST| API
  Restaurant -->|HTTPS / REST| API
  Rider -->|HTTPS / REST and GPS| API
  Admin -->|HTTPS / REST| API
  API --> UI
  API <-->|Read and update business records| PG
  API <-->|Locations, heartbeats, queue and events| KV
  API -->|Enqueue when order becomes READY| KV
  KV -->|Dispatch and offer-expiry jobs| Worker
  Worker <-->|Candidate lookups and assignments| PG
  Worker <-->|GEO search and BullMQ jobs| KV
  KV -->|Tracking events| API
  API -->|Authenticated SSE stream| Customer
  API -->|Authenticated SSE stream| Rider
  API -->|Question and allowlisted tool definitions| OpenAI
  OpenAI -->|Tool call request| Support
  Support <-->|Scoped, server-side reads| PG
  Support <-->|Fresh rider location| KV
  MockPay -->|Signed payment webhook| API
```

The API and worker use the same code and environment but run as separate processes. Locally, Docker Compose starts both processes, PostgreSQL and Redis. The Render Blueprint defines a web service, a worker, Postgres and persistent Key Value in the same region.

## Order and dispatch flow

```mermaid
stateDiagram-v2
  [*] --> PAYMENT_PENDING
  PAYMENT_PENDING --> PLACED: valid payment.succeeded webhook
  PAYMENT_PENDING --> CANCELLED: customer cancels
  PLACED --> ACCEPTED: restaurant accepts
  PLACED --> REJECTED: restaurant rejects
  PLACED --> CANCELLED: customer cancels before acceptance
  ACCEPTED --> READY: restaurant marks prepared
  READY --> PICKED_UP: assigned rider picks up
  PICKED_UP --> DELIVERED: rider completes delivery
  REJECTED --> [*]
  CANCELLED --> [*]
  DELIVERED --> [*]
```

When an order reaches `READY`, the API enqueues dispatch work and returns without searching for riders inside that request. The worker uses Redis GEO to find nearby riders and PostgreSQL to filter for approval, online/available status, fresh heartbeats and remaining capacity. It offers the order to one rider at a time. Offers expire after the configured interval; declining or expiring an offer queues the next search. A periodic worker sweep requeues eligible `READY` orders that still have no assignment.

The offer itself does not add an `ASSIGNED` order state. The order stays `READY` until the assigned rider picks it up; the `DeliveryAssignment` record represents assignment. Database transaction locking and unique indexes protect the assignment path from two riders receiving the same order.

## Data model

```mermaid
erDiagram
  USER ||--o| CUSTOMER : profile
  USER ||--o| RESTAURANT : owns
  USER ||--o| RIDER : owns
  USER ||--o{ NOTIFICATION : receives
  CUSTOMER ||--o{ ORDER_RECORD : places
  RESTAURANT ||--o{ MENU_ITEM : offers
  RESTAURANT ||--o{ ORDER_RECORD : fulfills
  ORDER_RECORD ||--o{ ORDER_ITEM : contains
  MENU_ITEM o|--o{ ORDER_ITEM : snapshot_source
  ORDER_RECORD ||--o| PAYMENT : has
  PAYMENT ||--o{ REFUND : may_create
  ORDER_RECORD ||--o{ ORDER_STATUS_HISTORY : records
  USER o|--o{ ORDER_STATUS_HISTORY : acts
  ORDER_RECORD ||--o{ RIDER_OFFER : offered_to
  RIDER ||--o{ RIDER_OFFER : receives
  ORDER_RECORD ||--o| DELIVERY_ASSIGNMENT : assigned_once
  RIDER ||--o{ DELIVERY_ASSIGNMENT : delivers
  ORDER_RECORD ||--o{ RESTAURANT_SUGGESTION : stores
  RESTAURANT ||--o{ RESTAURANT_SUGGESTION : suggested
```

| Model | Responsibility |
|---|---|
| `User` | Login identity, password hash and role (`CUSTOMER`, `RESTAURANT`, `RIDER`, `ADMIN`). |
| `Customer` | Customer profile linked one-to-one to a user. |
| `Restaurant` | Owner, contact, pickup location, active flag and admin verification state/review. |
| `Rider` | Rider profile, online/available flags, capacity and admin verification state/review. |
| `MenuItem` | Restaurant catalog entry, price and availability. |
| `Order` | Customer, restaurant, delivery destination, total, status and idempotency fields. |
| `OrderItem` | Quantity and purchase-time item name/price snapshot. Menu item deletion does not erase the snapshot. |
| `OrderStatusHistory` | Append-only order transition record and optional actor. |
| `Payment` | One payment record per order, currently handled by the mock provider flow. |
| `PaymentWebhookEvent` | Provider event ID, payload hash and processing timestamp for webhook replay protection. |
| `Refund` | Refund request/status record; no external refund processor is connected. |
| `RiderOffer` | Timed offer from one order to one rider. An `(orderId, riderId)` pair is unique. |
| `DeliveryAssignment` | Accepted rider assignment and pickup/delivery timestamps. `orderId` is unique. |
| `RestaurantSuggestion` | Restaurants suggested for a customer’s order, unique per order/restaurant. |
| `Notification` | In-app restaurant notification for a customer-selected suggestion. |

The schema enums are `Role`, `VerificationStatus`, `OrderStatus`, `PaymentStatus`, `RiderOfferStatus`, `DeliveryAssignmentStatus`, `RefundStatus` and `NotificationType`. They keep role, review and lifecycle values constrained to known states.

Rider coordinates are not stored as a history table in PostgreSQL. Redis GEO keeps the latest point; Redis keys keep rider heartbeats. Live tracking events use Redis Pub/Sub and authenticated server-sent events (SSE). PostgreSQL remains the durable source of truth for orders, users, payments, assignments and notifications.

Important database invariants:

- `User.email` is unique.
- A customer and an idempotency key identify at most one order. Reusing the key with a different request is rejected.
- Each order has at most one payment and at most one delivery assignment.
- An order/rider pair has at most one offer.
- Menu prices and names are copied into `OrderItem` when the order is created.
- Payment webhook provider event IDs are unique to prevent replayed success events from applying twice.

## AI support boundary

The support endpoint sends the customer’s question and a limited set of tool definitions to the OpenAI Responses API. OpenAI asks for a tool call; the application validates and executes it. OpenAI does not receive database or Redis credentials and cannot query either datastore directly.

Customer tools read order/payment state, restaurant progress, dispatch state, fresh assigned-rider location, configured delay evidence, delivery contacts and nearby approved restaurant suggestions. Each order-specific tool call is scoped to the authenticated customer’s order. The restaurant assistant uses a separate route and can read only the selected order owned by that restaurant. Both assistants are read-only for order operations. Sending a restaurant suggestion is a separate authenticated endpoint triggered after the customer presses **Notify restaurant**.

The service caps a question at four model rounds and eight tool calls, with at most 700 output tokens per response. Chat history is not persisted. API usage and cost are not recorded in the application; they must be checked in the OpenAI API dashboard.

## Trade-offs and current limits

| Choice | Reason | Cost or limitation |
|---|---|---|
| One application with an API process and a separate worker process | Keeps modules easy to run locally and allows dispatch to remain outside the HTTP request path. | API and worker are deployed from the same repository/image and require coordinated environment configuration. |
| PostgreSQL for durable state | Relational constraints and transactions fit orders, payments, status history and assignments. | Rider coordinates live in Redis GEO, but each location ping also updates the rider's `lastSeenAt` timestamp in PostgreSQL. |
| Redis GEO, heartbeats, Pub/Sub and BullMQ | Fast nearby-rider lookup, freshness checks, realtime fan-out and delayed/retried jobs. | Latest locations and Pub/Sub events are transient. BullMQ needs persistent Key Value for better job durability; a full Redis outage interrupts dispatch and tracking. |
| Sequential timed rider offers with transactional acceptance | Makes one active offer the normal dispatch path and database constraints guard against duplicate assignment. | A rider may wait through an offer timeout before the next rider is tried. Race/load integration tests and the simulator are still missing. |
| SSE for live tracking | Order updates mostly travel from the server to a customer/rider browser. | SSE is one-way; rider GPS and actions still use HTTP requests. |
| Straight-line distance and configured average speed for ETA | Provides a simple estimate without a routing provider. | It is not a road route, live-traffic estimate or navigation instruction. |
| Signed mock payment webhook | Exercises signature verification, amount checking and idempotent payment success without a payment account. | It does not charge a card or execute refunds. A production payment provider integration is still needed. |
| OpenAI tool calling with server-side allowlists | The model can interpret support questions while the backend remains responsible for authorization and factual reads. | Provider model access, quota and cost depend on the API project. The app does not keep a token/cost ledger; failed provider requests currently expose a generic rate-limit response for HTTP 429. |
| Static portals served by Express | Keeps the four basic portals same-origin with the API and avoids a separate frontend build/deploy. | Frontend and API deploy together; the current portals are basic and do not include a dedicated mobile app. |
| Nominatim/OpenStreetMap for address search and map tiles | Suitable for local and demo use with no map API key. | Public services have usage policies and are not a guaranteed high-volume production geocoder/tile platform. |

## Deployment and CI

`render.yaml` defines a Docker web service, a Docker background worker, Render Postgres and persistent Render Key Value. The API runs `npx prisma migrate deploy` as its pre-deploy command. `Dockerfile` defaults to `npm start`; Docker Compose overrides that command to use `npm run dev` locally.

`.github/workflows/ci.yml` runs on pull requests and pushes to `main`. It installs the lockfile dependencies, runs `npm test`, and builds the Docker image. Both Render application services use `autoDeployTrigger: checksPass`, so Render deploys after GitHub checks pass. These files are local until pushed and Render services are not live until the Blueprint is connected and created in a Render account.

## Source files

- Prisma schema: [`prisma/schema.prisma`](prisma/schema.prisma)
- API registration and static pages: [`src/app.js`](src/app.js)
- Server startup: [`server.js`](server.js)
- Dispatch queue: [`src/config/dispatch-queue.js`](src/config/dispatch-queue.js)
- Dispatch worker: [`src/workers/dispatch-worker.js`](src/workers/dispatch-worker.js)
- AI support: [`src/modules/support/`](src/modules/support/)
- Render Blueprint: [`render.yaml`](render.yaml)
- CI workflow: [`.github/workflows/ci.yml`](.github/workflows/ci.yml)
