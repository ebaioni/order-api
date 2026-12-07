# Order API Mock – Trade-offs

**Goal:** let the front-end build now, and give the vendor an unambiguous target.
The contract ([`openapi.yaml`](openapi.yaml)) is the source of truth. The mock
and its contract tests show how to meet it. Full reasoning: [`docs/design-notes.md`](docs/design-notes.md).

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

- Basic auth sends a long-lived secret on every request and has no permissions.
  Moving off it later would change every client.
- A bearer token is just as easy to mock and has the same shape as the
  short-lived OAuth 2.0 tokens the vendor should issue. So the front-end won't
  change when the real backend arrives.
- Scopes (`orders:read`, `orders:write`) give least privilege from day one.
  `401` and `403` are kept distinct.
- **Trade-off:** the mock accepts fixed dev tokens and doesn't verify a
  signature or expiry. There is a `dev-expired` token so the UI can still test
  the 401 path. This is acceptable for a local harness and is documented.

## 3. Idempotency for create

A timeout followed by a retry must never create a second order. Duplicate
orders make overselling worse.

- **`Idempotency-Key` header is required** (a UUID, following the IETF draft).
  It's required because clients forget optional headers.
- **The server stores a body fingerprint with the response.** Same key and body:
  replay the original `201` (`Idempotent-Replayed: true`). Different body: `422`.
  First request still running: `409` + `Retry-After`.
- **Keys are scoped per client and kept for 24 hours.**
- **The fingerprint uses canonical JSON** (keys sorted), so a re-serialised
  retry still matches.
- **A failed validation releases the key,** so a form can fix a field and retry
  with the same key. Caching the `400` as well is equally valid; I chose the
  friendlier option.
- **Rejected:** client-chosen `orderId` with `PUT` (the vendor won't want
  clients generating IDs); deduplicating on business fields (a customer can
  legitimately place two identical orders).

## 4. Mock implementation

| Decision | Why | Trade-off |
| --- | --- | --- |
| Hand-written **stateful** mock, not generated from the spec (e.g. Prism) | A generated mock returns static examples and keeps no state. Here the real flows work: create → search, lifecycle `409`s, retries, `412`s. | More code to maintain (about 1,050 lines). |
| **Fastify**, with requests validated **from `openapi.yaml`** | The framework does the plumbing (routing, body parsing, CORS, request IDs, logging). A rule is written once, in the contract, so the mock can't drift from it. Code keeps only the 5-minute future limit and `placedFrom` < `placedTo`. | An install step, and about 50 packages to audit. **Without dependencies, all of this has to be written, and kept in step with the spec, by hand.** |
| In-memory and single-threaded | Node runs one piece of JavaScript at a time, so "check `If-Match`, check the transition, write" is atomic without locks. | Doesn't carry over to several instances: the database must give the same guarantee (see §6). |
| Harness extras outside the contract | Relative seed data, `POST /__mock/reset`, `MOCK_LATENCY_MS` for loading states and the in-flight `409`, CORS, the spec at `/openapi.yaml`, a Postman collection. | Must not leak into the real API: kept under `/__mock` and in env vars. |

## 5. Verification

**84 tests:** a black-box contract suite over HTTP, which also runs against the
vendor's server (`BASE_URL`) as their acceptance test;
mock-only tests; and unit tests, including all 25 status-transition pairs and
TTL expiry with a fake clock. **The tests catch real bugs:** five deliberately
injected ones (date range including its end, fingerprint check skipped, key not
released, no-op bumping the version, cursor repeating a row) were each caught.

## 6. At scale: same contract, different implementation

| When | Change |
| --- | --- |
| More than one instance | **Optimistic locking** in the database on the order's `version`: `UPDATE … SET status = ?, version = version + 1 WHERE id = ? AND version = ?`. No row updated: `412` if the client sent `If-Match`, otherwise re-read and re-check the transition. The server always does this, so two concurrent updates can't break the lifecycle. The idempotency key goes in a table with a unique `(client_id, key)`, written in the same transaction as the order, with a lease so a crashed request doesn't block its key for 24 hours. |
| Real storage | Postgres, indexed on `(customer_id, placement_date DESC, order_id)`, so a keyset page is an index range scan at any depth. Partition by month and archive old orders at high volume. |
| Real identity | OAuth 2.0 client credentials: JWTs checked locally against cached keys, same scopes. Per-client rate limits at the gateway (`429` + `Retry-After`). |
| Clients polling for changes | `OrderCreated` / `OrderStatusChanged` events via a transactional outbox, plus webhooks (R2 in Exercise 1). Reporting reads a model fed by those events. |
| Spec drift | Requests are already validated from the spec. Next: generate the routes from it too; in CI, a breaking-change check (oasdiff) and every test response validated against the schemas. |
| Smaller | UUIDv7 IDs, so inserts land at the end of the index. HMAC-signed cursors. `If-Match` required (`428`). |
