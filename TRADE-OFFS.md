# Order API Mock – Trade-offs and Design Notes

**Goal:** let the front-end build now, and give the vendor an unambiguous target.
The contract ([`openapi.yaml`](openapi.yaml)) is the source of truth. The mock
and its contract tests show how to meet it.

Sections 1 to 6 are the trade-offs note. The [appendix](#appendix-design-notes)
after them is optional reading: smaller contract decisions, how the mock is
built, and how the tests were checked.

## 1. Contract: OpenAPI 3.1, REST

| Decision | Why | Trade-off |
| --- | --- | --- |
| OpenAPI, not GraphQL | A few resource operations. HTTP semantics (status codes, `ETag`, `Idempotency-Key`, `Location`) do real work. Mature tooling for client generation, validation and contract tests. | Less flexible querying. Not needed for this domain. |
| `PUT /orders/{id}/status`, not `PATCH /orders/{id}` | The brief asks for a status update, not a general edit. A dedicated resource can't change other fields, and `PUT` is idempotent, so retries are safe. | One more endpoint. |
| Explicit lifecycle, cancel only before shipping, no `DELETE` | The front-end and the vendor enforce the same rules. Illegal moves get `409`. Setting the current status again is a no-op `200`. | **The statuses are an assumption** to confirm with the vendor and the business. |
| Optional `If-Match` / `ETag` | Stops lost updates between operators and integrations (`412`). | Optional, so simple clients aren't forced to use it. Clients that skip it can still overwrite each other. |
| Errors as RFC 9457 Problem Details | One format. Clients branch on a stable `type`. `errors[]` gives field errors for forms. `instance` = the request ID, which links to the logs. | `409` means two things (invalid transition, or a create still in progress). They are told apart by `type`. |
| Search: half-open `[placedFrom, placedTo)`, UTC timestamps, keyset cursor | Back-to-back ranges never double-count. No timezone ambiguity across channels. Pages don't skip or repeat orders when new ones arrive. | A cursor can't jump to page _N_. That suits an infinite-scroll list. |
| Added `GET /orders/{id}` | Create returns a `Location` that should point at something real. The UI needs a detail view. | Small scope addition. |

## 2. Auth: bearer token with scopes, not Basic

- Basic auth sends a long-lived secret on every request and has no
  permissions. Moving off it later would change every client.
- A bearer token is as easy to mock and has the same shape as the OAuth 2.0
  tokens the vendor should issue, so the front-end won't change later.
- Scopes (`orders:read`, `orders:write`) give least privilege from day one.
  `401` and `403` are kept distinct.
- **Access is by scope, not by order owner.** A token can read or change
  every order its scope allows, so the marketplace client could cancel a
  storefront order. That is fine for first-party callers. Confining one needs
  an owner on the order (channel or customer), with `404` for anyone else's.
- **Trade-off:** the mock accepts fixed dev tokens and doesn't verify a
  signature or expiry. A `dev-expired` token lets the UI test the `401` path.

## 3. Idempotency for create

A timeout followed by a retry must never create a second order. Duplicate
orders make overselling worse.

- **`Idempotency-Key` header is required** (a UUID, following the IETF draft).
  It's required because clients forget optional headers.
- **The server stores a body fingerprint with the response.** Same key and body:
  replay the original `201` (`Idempotent-Replayed: true`). Different body: `422`.
  First request still running: `409` + `Retry-After`.
- **Keys are scoped per client and kept for 24 hours.** The fingerprint uses
  canonical JSON (keys sorted), so a re-serialised retry still matches.
- **A failed validation releases the key,** so a form can fix a field and retry
  with the same key. Caching the `400` is equally valid; this is friendlier.
- **Rejected:** client-chosen `orderId` with `PUT` (the vendor won't want
  clients generating IDs); deduplicating on business fields (two identical
  orders can be legitimate).

## 4. Mock implementation

| Decision | Why | Trade-off |
| --- | --- | --- |
| Hand-written **stateful** mock, not generated from the spec (e.g. Prism) | A generated mock returns static examples and keeps no state. Here the real flows work: create → search, lifecycle `409`s, retries, `412`s. | More code to maintain (about 1,050 lines). |
| **Fastify**, with routes and validation generated **from `openapi.yaml`** | The framework does the plumbing (body parsing, CORS, request IDs, logging). Paths, methods, scopes and schemas are written once, in the contract, so the mock can't drift from it. Code keeps only the 5-minute future limit and `placedFrom` < `placedTo`. | An install step, and about 85 packages to audit. **Without dependencies, all of this has to be written, and kept in step with the spec, by hand.** |
| In-memory and single-threaded | Node runs one piece of JavaScript at a time, so "check `If-Match`, check the transition, write" is atomic without locks. | Doesn't carry over to several instances: the database must give the same guarantee (see §6). |
| Harness extras outside the contract | Relative seed data, `POST /__mock/reset`, `MOCK_LATENCY_MS` for loading states and the in-flight `409`, CORS, Swagger UI at `/docs`, a Postman collection. | Must not leak into the real API: kept under `/__mock` and in env vars. |

## 5. Verification

**88 tests:** a black-box contract suite over HTTP, which also runs against the
vendor's server (`BASE_URL`) as their acceptance test; mock-only tests; and
unit tests (all 25 status-transition pairs, TTL expiry with a fake clock).
**Every response is checked against `openapi.yaml`:** documented status, body
matching the schema. **The tests catch real bugs:** seven deliberately injected
ones were each caught.

## 6. At scale: same contract, different implementation

| When | Change |
| --- | --- |
| More than one instance | **Optimistic locking** in the database on the order's `version`: `UPDATE … SET status = ?, version = version + 1 WHERE id = ? AND version = ?`. No row updated: `412` if the client sent `If-Match`, otherwise re-read and re-check the transition. The server always does this, so two concurrent updates can't break the lifecycle. The idempotency key goes in a table with a unique `(client_id, key)`, written in the same transaction as the order, with a lease so a crashed request doesn't block its key for 24 hours. |
| Real storage | Postgres, indexed on `(customer_id, placement_date DESC, order_id)`, so a keyset page is an index range scan at any depth. Partition by month and archive old orders at high volume. |
| Real identity | OAuth 2.0 client credentials: JWTs checked locally against cached keys, same scopes. Per-client rate limits at the gateway (`429` + `Retry-After`). |
| Clients polling for changes | `OrderCreated` / `OrderStatusChanged` events via a transactional outbox, plus webhooks (R2 in Exercise 1). Reporting reads a model fed by those events. |
| Smaller | Spec breaking-change check in CI (oasdiff). UUIDv7 IDs. HMAC-signed cursors. Required `If-Match`. |

---

## Appendix: design notes

How to run and use the mock is in the [README](README.md). These notes hold
the detail behind sections 1 to 6.

### Contract details

- **Version prefix `/v1`.** This leaves room to make breaking changes when the
  vendor's real model arrives.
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

### Deliberately out of scope

- Line items, amounts, addresses, and channel/source.
- Rate limiting (`429`).
- Webhooks for status changes.
- `DELETE`. Orders are cancelled, not deleted.

Each of these is easy to add in `v1` without breaking clients, because new
optional fields are a non-breaking change.

### How the mock is built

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
- **This costs nine direct dependencies.** `fastify`, `@fastify/cors` and
  `fastify-openapi-glue` are the server. `ajv`, `ajv-formats` and `yaml` read
  the contract and validate against it. `fast-json-stable-stringify` writes
  the canonical JSON for fingerprints. `@fastify/swagger` and
  `@fastify/swagger-ui` serve the `/docs` page. They need an `npm install`,
  and they are third-party code to audit and upgrade.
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
- **The service is twelve small files,** listed in the
  [README's project layout](README.md#project-layout), so anyone can read all of it.

### How it's structured

- **`createApp()` builds an isolated instance without opening a port.** Each
  test gets fresh state on a random port, so tests can't interfere with each other.
- **Clock, latency, tokens, and logger settings are injected.** That makes time-dependent
  rules (the future-date check, idempotency TTL) testable without waiting.
- **The stores are the domain layer and HTTP stays in `app.js`.** Errors are
  thrown as RFC 9457 problems and rendered in one place.

### How idempotency is implemented

- **Each key moves through three states:** new, in flight, done. The store
  keeps a fingerprint of the request body and the response to replay.
- **The fingerprint is a SHA-256 of canonical JSON** (keys sorted, written by
  the small `fast-json-stable-stringify` package). A client that serialises
  the same order with keys in a different order still gets a replay, not a
  false `422`.
- **A different body with the same key gets `422`, not the old order.** It is
  a client bug, and silently returning the old order would hide it.
- **The key is checked before the body is validated.** A replay returns the
  original result, even if validating again now would fail. For example, a
  `placementDate` that was valid at the time is now more than 5 minutes off.
- **Expired keys are evicted cheaply.** Every key has the same 24-hour TTL,
  which covers realistic retry windows, and a `Map` iterates in insertion
  order. So expired keys are always at the front, and eviction just drops
  from the front until it reaches a live key. This keeps memory bounded
  without a background timer.

### How the cursor is built

- **The cursor includes a hash of the filters.** Reusing a cursor with different
  filters returns `400` instead of silently giving wrong results.
- **It is base64url-encoded,** so clients treat it as opaque and the vendor can
  change what's inside it.

### Swagger UI and the Postman collection

Two of the [harness features](README.md#harness-features-for-the-front-end) have a cost worth explaining.

- **Swagger UI at `/docs`** shows `openapi.yaml` as written (`@fastify/swagger`
  in static mode), and its "Try it out" calls the server the page came from.
  It is the largest dependency cost in the project: 27 of the packages are
  there for this page alone.
- **The Postman collection is written by hand on purpose.** Importing the spec
  into Postman gives one empty request per operation, but no flow: nothing
  generates the `Idempotency-Key`, and nothing carries the order ID, `ETag` or
  cursor from one request to the next. The collection does that with short
  scripts, so a reviewer can run the happy path and every main error from top
  to bottom. The cost is that it can fall out of step with the contract. It
  only asserts status codes and the one or two things each request is there to
  show, which keeps that surface small.

### How the tests were checked

- **Every response is checked in one place.** The check lives in the shared
  test client (`test/helpers.js`), so no test has to remember to call it: the
  status code must be one the contract lists for that operation, and the body
  must match that status's schema. It replaced a hand-written check of the
  `Order` shape, which was a second copy of the schema.
- **The contract tests check behaviour, not how it is achieved.** A stale
  `If-Match` gets `412` and leaves the order unchanged, whether the
  implementation relies on a single thread, as the mock does, or on a
  conditional write in a database, as the vendor must.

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

### What I'd do next

**CI:** run `npm run check` (format, lint, spec lint, tests) on every change.

**For the vendor:** add the contract tests to their acceptance criteria, and
run property-based API fuzzing (Schemathesis) against their staging environment.

**Observability:** connect the request ID and the per-request log line to
metrics and tracing (OpenTelemetry).
