# Order API – Design Notes & Trade-offs

Contract: [`../openapi.yaml`](../openapi.yaml) (OpenAPI 3.1)

## Why contract-first, and why OpenAPI

The contract is what all three parties depend on. The front-end builds against it,
the mock implements it, and the vendor has to conform to it. I chose OpenAPI
over GraphQL for three reasons:

- An order API is a small set of resource operations. GraphQL's flexible queries
  don't help much here.
- OpenAPI tooling covers what we need: typed clients for the front-end,
  request/response validation in the mock, and contract tests against the
  vendor's implementation.
- HTTP semantics do real work here. Status codes, `Idempotency-Key`, `ETag` and
  `If-Match`, and `Location` are standard and understood by caches, gateways
  and clients. GraphQL would need its own conventions for each of these.

## Endpoints

| Operation | Endpoint | Scope |
| --- | --- | --- |
| Create Order | `POST /v1/orders` | `orders:write` |
| Update Order Status | `PUT /v1/orders/{orderId}/status` | `orders:write` |
| Search Orders | `GET /v1/orders?customerId=&placedFrom=&placedTo=&status=&limit=&cursor=` | `orders:read` |
| Get Order (added) | `GET /v1/orders/{orderId}` | `orders:read` |

- **Get Order is not in the brief.** I added it because create returns a
  `Location` header that should point at something real, and a front-end will
  need an order detail view.
- **Status update is a `PUT` on a `/status` sub-resource,** not `PATCH /orders/{id}`.
  The brief asks for a status update, not a general edit. A dedicated resource
  means no other field can change through this call. `PUT` is idempotent by
  definition, so a client can retry it safely.
- **Version prefix `/v1`.** This leaves room to make breaking changes when the
  vendor's real model arrives.

## Authentication: bearer token with scopes, not Basic

- Basic auth sends a long-lived secret on every request and has no notion of
  permissions. Moving off it later would change every client.
- A bearer token is just as easy for the mock (fixed dev tokens) and has the
  same shape as an OAuth 2.0 client-credentials access token. The vendor can
  introduce real short-lived tokens without the front-end changing anything.
  This matches the "short-lived credentials, least privilege" posture from Exercise 1.
- Scopes (`orders:read`, `orders:write`) give least privilege from day one. For
  example, a reporting UI only needs read. The contract also separates `401`
  (who are you?) from `403` (you aren't allowed to do this).
- **Trade-off:** the mock doesn't check signatures or expiry. That is acceptable
  for a local harness, and the README says so explicitly.

## Idempotency for create

`POST` is the only operation that isn't naturally idempotent, and duplicate
orders are the costly failure mode. A network timeout plus a retry should
never create a second order. This is especially true for marketplace
ingestion, where duplicate orders make overselling worse.

- **`Idempotency-Key` header** (client-generated UUID), following the IETF
  httpapi draft. It's required, so `400` if missing: if it were optional,
  clients would forget it.
- **The server stores the key with a fingerprint of the request body and the
  response.**
  - Same key, same body: replay the original `201` with the same `orderId` and
    `Idempotent-Replayed: true`. The client sees the same result whether or not
    its first request got through.
  - Same key, different body: `422`. This is a client bug, and silently
    returning the old order would hide it.
  - Same key while the first request is still running: `409` with `Retry-After`.
- **Keys are scoped per client and kept for at least 24 hours.** Two clients
  can't collide on the same key, and 24 hours covers realistic retry windows.
- **Alternatives considered:**
  - A client-supplied `orderId` with `PUT /orders/{id}` would also give
    idempotent creates. But IDs would then come from clients, which the vendor
    won't want.
  - Deduplicating on business fields (customer + time) gives false positives:
    a customer can legitimately place two identical orders.

## Errors: RFC 9457 Problem Details

- One error format for every failure. `type` is a stable identifier that
  clients can branch on, and `errors[]` holds field-level validation messages
  for forms.
- `instance` carries the request ID, so a front-end bug report links straight
  to the logs.
- **The codes:** `400` validation, `401`/`403` auth, `404` not found,
  `409` business-rule conflict, `412` stale `If-Match`, `413` body over 64 KB,
  `415` body that isn't JSON, `422` idempotency key reuse, `500` unexpected.
- **`409` has two meanings:** an invalid status transition, and an idempotent
  create that is still in progress. Clients tell them apart by `type`.

## Order lifecycle and concurrency

- **An explicit state machine:** `PENDING → CONFIRMED → SHIPPED → DELIVERED`,
  and cancellation is allowed only before shipping. It is documented in the
  contract so the front-end and the vendor enforce the same rules. Illegal
  moves return `409`.
- **The statuses are my assumption.** They need confirming with the vendor and
  the business.
- **Setting the current status again is a no-op** that returns `200`, so
  retries are safe.
- **Optional `If-Match` and `ETag` (optimistic concurrency).** This stops two
  operators, or an operator and an integration, from overwriting each other.
  It's optional so simple clients aren't forced to use it.

## Search

- **Filters:** `customerId`, `placedFrom`, `placedTo`, and `status`. All are
  optional and combined with AND.
- **The date range is half-open, `[placedFrom, placedTo)`.** Consecutive ranges
  (day 1 to day 2, then day 2 to day 3) don't double-count orders at the boundary.
- **Timestamps are RFC 3339 UTC.** This avoids timezone ambiguity between the
  storefront, the marketplaces, and the WMS.
- **Cursor pagination,** default 20 and max 100, sorted by
  `placementDate desc, orderId`.
  - Offset paging skips or repeats rows when orders arrive mid-scroll, and
    orders arrive continuously.
  - The cursor is opaque, so the vendor is free to implement it however their
    storage needs.

## Data model decisions

- **`orderId` is a server-assigned UUID.** Clients never mint IDs.
- **`customerId` is an opaque string.** The vendor owns its format.
- **`placementDate` is optional on create and defaults to the server's time.**
  Marketplace orders pass the original marketplace time, so reporting reflects
  when the customer actually ordered. Timestamps more than 5 minutes in the
  future are rejected, which allows for clock skew.
- **New orders always start as `PENDING`.** Clients can't create an order in
  an arbitrary status.
- **`additionalProperties: false` on request bodies.** Typos and unknown fields
  fail loudly instead of being silently dropped.

## Deliberately out of scope

- Line items, amounts, addresses, and channel/source.
- Rate limiting (`429`).
- Webhooks for status changes.
- `DELETE`. Orders are cancelled, not deleted.

Each of these is easy to add in `v1` without breaking clients, because new
optional fields are a non-breaking change.

---

# Mock Service (Task 2)

## A hand-written stateful mock, not one generated from the spec

Tools like Prism can generate a mock straight from `openapi.yaml`. But they
return the static examples from the spec and keep no state. The front-end could
not create an order and then find it in a search, see a `409` for an illegal
status change, or test a retry. I wrote a small stateful mock instead, so the
real flows work end to end. Every rule the contract describes is actually
enforced: the lifecycle, idempotency, `If-Match`, and pagination.

## Node.js and Fastify, with routes and validation generated from the contract

- **Fastify does the HTTP plumbing:** routing, JSON body parsing with a size
  limit, CORS (`@fastify/cors`), request IDs and logging (pino). `app.js`
  holds one handler per operation and one error handler that turns everything
  into an RFC 9457 problem.
- **The routes are generated from `openapi.yaml`** by `fastify-openapi-glue`.
  For each operation in the spec it registers a route with the spec's path,
  method and schemas, and asks `app.js` for the handler with that
  `operationId`. The required scope is read from the operation's `security`,
  and the `/v1` prefix from `servers`.
  - An operation in the spec with no handler stops the server from starting,
    and the plugin checks the spec itself at start-up.
  - Responses are written from the contract's schemas too (Fastify's
    serialiser), so a field the contract doesn't declare never reaches a
    client.
- **Requests are checked against `openapi.yaml` itself.** Fastify validates
  headers, query strings and JSON bodies against the route's schemas with Ajv
  before a handler runs.
  - Fastify's default validator settings are replaced on purpose. By default
    it silently drops unknown body fields and converts body values to the
    expected type; this API must reject both, so bodies are validated
    strictly. Query strings and headers arrive as text, so only those are
    converted (`limit=20` becomes the number 20).
  - A rule is written once, in the contract. Change a schema and the mock's
    behaviour changes with it; a unit test proves this on a modified copy of
    the spec.
  - `validation.js` keeps only what a schema cannot express: the 5-minute
    limit on future `placementDate`s (it depends on the current time) and
    `placedFrom` < `placedTo` (it compares two fields).
  - Path parameters are not validated on purpose. An order ID that isn't a
    UUID is an order that doesn't exist, so it gets `404`, as the contract says.
- **Where I don't use the plugin as it comes:**
  - It can check scopes itself (`securityHandlers`), but only after the body
    has been read and validated. Here the token is checked first, in an
    `onRequest` hook, so a caller without a valid token gets `401` or `403`
    whatever else is wrong with the request.
  - With a custom validator, Fastify no longer lower-cases the header names in
    a schema, so `contract.js` does it (Node lower-cases incoming headers).
  - At start-up the plugin warns that there is no parser for
    `application/problem+json`. It looks at response media types as well as
    request ones; the warning is harmless.
- **This costs dependencies:** nine direct ones (`fastify`, `@fastify/cors`,
  `@fastify/swagger`, `@fastify/swagger-ui`,
  `fastify-openapi-glue`, `ajv`, `ajv-formats`, `yaml`,
  `fast-json-stable-stringify`) and about 85 packages in total once theirs
  are counted. They need an `npm install`, and
  they are third-party code to audit and upgrade.
- **Without dependencies, all of this has to be done by hand.** My first
  version did that, on `node:http` alone: its own router, body parser, CORS
  headers and a validator that mirrored the schemas. It ran with no install,
  but it was plumbing that every framework already provides, and the
  validation rules lived in two places, where only the tests could tell when
  they disagreed. I judged both to be worse than depending on a mainstream
  framework.
- **Fastify's status codes are kept where they are the precise ones.** A
  wrong `Content-Type` is `415` and an oversized body is `413`, and the
  contract lists both. My `node:http` version answered both with `400` to
  keep the list of codes short; the specific codes say more, and a gateway in
  front of the real OMS would return `413` on its own anyway. Only the body
  is changed, into the problem format.
- **Three of Fastify's defaults are overridden:**
  - A known path with the wrong method gets `405` with an `Allow` header,
    where Fastify would answer `404`. This API has no `DELETE` on purpose, and
    a `404` there would read as "this order does not exist".
  - Fastify accepts `text/plain` bodies out of the box. That parser is
    removed, because the contract is JSON only.
  - Fastify's two log lines per request are replaced by one, which contains
    the path but never the query string.
- **The service is about 1,050 lines in twelve small files,** so anyone can
  read all of it.

## How it's structured

- **`createApp()` builds an isolated instance without opening a port.** Each
  test gets fresh state on a random port, so tests can't interfere with each other.
- **Clock, latency, tokens, and logger settings are injected.** That makes time-dependent
  rules (the future-date check, idempotency TTL) testable without waiting.
- **The stores are the domain layer and HTTP stays in `app.js`.** Errors are
  thrown as RFC 9457 problems and rendered in one place.

## Concurrency without locks

Node runs JavaScript on one thread. Once the request body has been read, each
status update does "check `If-Match`, check the transition, write" in one
synchronous block. No other request can interleave, so the check and the write
are atomic.

The vendor can't rely on this. In a database it needs to be a conditional write,
such as `UPDATE ... SET status = ?, version = version + 1 WHERE id = ? AND version = ?`.
The contract tests (stale `If-Match` gets `412`, and a failed precondition
leaves the order unchanged) check the behaviour, not how it's achieved.

## How idempotency is implemented

- **Each key moves through three states:** new, in flight, done. The store
  keeps a fingerprint of the request body and the response to replay.
- **The fingerprint is a SHA-256 of canonical JSON** (keys sorted, written by
  the small `fast-json-stable-stringify` package, the fourth runtime dependency). A client
  that serialises the same order with keys in a different order still gets a
  replay, not a false `422`.
- **The key is checked before the body is validated.** A replay returns the
  original result, even if validating again now would fail. For example, a
  `placementDate` that was valid at the time is now more than 5 minutes off.
- **Failed creates release the key.** If validation fails, nothing was created,
  so the client can fix the body and retry with the same key. The alternative,
  caching the `400` as well, is also valid. I chose release because it's
  friendlier to a form that retries after the user corrects a field.
- **Expired keys are evicted cheaply.** Every key has the same 24-hour TTL, and
  a `Map` iterates in insertion order. So expired keys are always at the front,
  and eviction just drops from the front until it reaches a live key. This
  keeps memory bounded without a background timer.
- **`MOCK_LATENCY_MS` widens the "in flight" window.** With it set, the
  front-end can actually see the `409` + `Retry-After` path.
- **For the vendor:** the in-flight marker must be an atomic insert, for
  example a unique constraint on (client, key). That stops two concurrent
  requests from both proceeding.

## Pagination: keyset, not offset

- **The cursor holds the sort key of the last row** (`placementDate`, `orderId`),
  not an offset. New orders arriving between pages don't shift the results.
  There's a test for exactly that case.
- **The cursor includes a hash of the filters.** Reusing a cursor with different
  filters returns `400` instead of silently giving wrong results.
- **It is base64url-encoded,** so clients treat it as opaque and the vendor can
  change what's inside it.

## Harness features for the front-end

These sit outside the contract and only exist in the mock:

- Seed data with dates relative to today.
- `POST /__mock/reset` to restore the seed data.
- Simulated latency.
- CORS, so a dev server on another origin can call the mock.
- The spec served at `/openapi.yaml`, so tools can import it.
- Swagger UI at `/docs`, so the API can be read and tried in a browser
  without Postman. It shows `openapi.yaml` as written (`@fastify/swagger` in
  static mode), and its "Try it out" calls the server the page came from.
  This is the largest dependency cost in the project: about 27 of the
  packages are there for this page alone.
- Named dev tokens for each scenario: read-only, a second client, expired.

There is also a Postman collection in `postman/`. It is written by hand on
purpose. Importing the spec into Postman gives one empty request per
operation, but no flow: nothing generates the `Idempotency-Key`, and nothing
carries the order ID, `ETag` or cursor from one request to the next. The
collection does that with short scripts, so a reviewer can run the happy path
and every main error from top to bottom. The cost is that it can fall out of
step with the contract. It only asserts status codes and the one or two things
each request is there to show, which keeps that surface small.

## Observability and privacy

- **Every request gets an `X-Request-Id`.** The client's is echoed back if it
  sent one; otherwise the server generates one. The same ID appears in the
  response, in `problem.instance`, and in a structured JSON log line.
- **Logs contain the path only.** Query strings (which contain customer IDs)
  and tokens are never logged, and a test checks this.
- These hooks are what the real service would connect to metrics and tracing
  (OpenTelemetry).

## Tests: 88 in total

| File | What it covers |
| --- | --- |
| `contract.test.js` | Black-box tests over HTTP of every behaviour the contract promises. Set `BASE_URL` and the same suite runs against the vendor's server, which makes it an acceptance test for the vendor. Every response is also checked against `openapi.yaml`: the status code must be one the contract lists for that operation, and the body must match that status's schema. |
| `mock.test.js` | Mock-only features. Skipped automatically when `BASE_URL` is set. |
| `stores.test.js` | Unit tests, including every pair of statuses (5 × 5 transitions), TTL expiry with a fake clock, and validation driven by the contract (timestamp edge cases, `limit`, and a changed schema changing what is accepted). |

The response check lives in the shared test client (`test/helpers.js`), so
no test has to remember to call it. It replaced a hand-written check of the
`Order` shape, which was a second copy of the schema.

To check that the tests actually catch bugs, I broke the code on purpose seven
times and confirmed each change made at least one test fail:

- made the date range include its end
- skipped the body-fingerprint check
- never released a key after a failed create
- bumped the version on a no-op update
- made the cursor repeat the last row of the previous page
- returned a `status` value outside the contract's enum
- answered an unknown order with a status the contract doesn't list (`410`)

An eighth change, leaking the internal `version` field in order responses,
no longer fails a test, because it can no longer happen: Fastify writes
responses from the contract's schemas and leaves the field out.

## What I'd do next

**CI:** run `npm run check` (format, lint, spec lint, tests) and check for
breaking changes to the spec against `main` (oasdiff).

**For the vendor:** add the contract tests to their acceptance criteria, and
run property-based API fuzzing (Schemathesis) against their staging environment.

**Possible additions** that don't break existing clients: line items and order
source/channel on `Order`, `429` rate limiting, and webhooks for status changes.
