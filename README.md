# Order API – Contract & Mock Service

A contract-first mock of the retailer's new Order Management API.

- **Front-end:** build against the mock now, before the vendor's backend exists.
- **Vendor:** the contract and the contract tests define what a compliant
  implementation must do.

| What | Where |
| --- | --- |
| API contract (OpenAPI 3.1) | [`openapi.yaml`](openapi.yaml) |
| Mock service (Node.js and Fastify, in-memory, requests validated from the contract) | [`src/`](src/) |
| Contract tests (can run against any implementation) | [`test/contract.test.js`](test/contract.test.js) |
| Trade-offs (1–2 page summary) | [`TRADE-OFFS.md`](TRADE-OFFS.md) |
| Detailed design notes | [`docs/design-notes.md`](docs/design-notes.md) |

## Quick start

Requires Node.js 24 or later. With nvm, `nvm use` picks it up from [`.nvmrc`](.nvmrc).

```bash
npm install          # Fastify and the validation packages, plus dev tools
npm start            # http://localhost:8080/v1, with sample data
npm test             # 88 tests: contract, mock harness and unit
```

The mock runs on [Fastify](https://fastify.dev), which does the HTTP plumbing:
body parsing, CORS, request IDs and logging. The routes are generated from
`openapi.yaml` at start-up by
[`fastify-openapi-glue`](https://github.com/seriousme/fastify-openapi-glue):
paths, methods, required scopes and schemas all come from the contract, and
the code supplies one handler per `operationId`. Fastify validates every
request against those schemas with [Ajv](https://ajv.js.org), so a rule is
written once, in the contract (`ajv`, `ajv-formats` and `yaml` are for that). `fast-json-stable-stringify`
writes JSON with sorted keys, so two request bodies that differ only in key
order get the same fingerprint.

It listens on `localhost` only, and logs one JSON line per request.

### Browse and try the API in a browser

Open <http://localhost:8080/docs> (Swagger UI). Every operation needs a token,
so authorise first; without one, **Try it out** returns `401`.

1. Click **Authorize**, at the top right of the list of operations.
2. Paste a dev token, for example `dev-storefront`. Paste the token only:
   Swagger UI adds the word `Bearer` itself.
3. Click **Authorize**, then **Close**. The padlocks next to the operations
   are now closed.
4. Open an operation, click **Try it out**, then **Execute**.

The token is forgotten when the page is reloaded, so authorise again after a
reload. To use another token (see [Authentication](#authentication)), click
**Authorize**, then **Logout**, and paste the new one.

The raw contract is served at `http://localhost:8080/openapi.yaml`.
You can import that file into Insomnia or Swagger Editor to browse the operations.

### Postman collection

[`postman/order-api.postman_collection.json`](postman/order-api.postman_collection.json)
walks through the API. Import it into Postman, start the mock, then send the
requests top to bottom or use the Collection Runner.

| Folder | What it shows |
| --- | --- |
| Happy path | Reset, create an order, retry the create (replayed, no second order), read it, confirm it with `If-Match`, search by customer and date range, fetch the next page. |
| Errors | One request each for `401` (no token, expired token), `403`, `400` (missing key, invalid body), `422`, `404`, `409` and `412`. Run the Happy path first: three of them reuse its key and its order. |
| Mock helpers | Health, reset, download the spec. |

The scripts make a new `Idempotency-Key` for each create and carry the order
ID, `ETag` and cursor from one request to the next, so nothing is copied by
hand. To point the collection at another server, change its `baseUrl` variable.

It also runs from the command line, with
[Newman](https://github.com/postmanlabs/newman) (Postman's runner). Start the
mock in one terminal, then in another:

```bash
npm run test:postman
```

Newman is not installed with the project: the script fetches a pinned version
with `npx` the first time it runs. For a mock on another port, add
`-- --env-var baseUrl=http://localhost:8095`.

**If you paste `openapi.yaml` into Postman's online OpenAPI editor,** it reports
18 governance errors (`must match format "media-range"` and `property name must
be valid`, nine times each). They are a false positive: that tool rejects any
media type with a `+` suffix, and the nine shared error responses use
`application/problem+json`, the media type RFC 9457 registers for Problem
Details. I checked this in the tool: with `application/json` the errors
disappear, and with `application/hal+json` they come back. The contract keeps
the correct media type, and `npm run lint:spec` (Redocly) reports it as valid.

## Authentication

Send `Authorization: Bearer <token>`. The mock accepts these fixed development tokens:

| Token | Client | Scopes | Use it to… |
| --- | --- | --- | --- |
| `dev-storefront` | storefront | `orders:read`, `orders:write` | build the main flows |
| `dev-marketplace` | marketplace-ingest | `orders:read`, `orders:write` | check that idempotency keys are per client |
| `dev-reporting` | reporting | `orders:read` | test the read-only UI and `403` handling |
| `dev-expired` | — | — | test the "session expired" handling (always `401`) |

The real OMS will issue short-lived OAuth 2.0 tokens with the same scopes, so
client code stays the same.

## Endpoints

| Operation | Request | Scope |
| --- | --- | --- |
| Create order | `POST /v1/orders` + `Idempotency-Key` header | `orders:write` |
| Get order | `GET /v1/orders/{orderId}` | `orders:read` |
| Update status | `PUT /v1/orders/{orderId}/status` (optional `If-Match`) | `orders:write` |
| Search | `GET /v1/orders?customerId=&placedFrom=&placedTo=&status=&limit=&cursor=` | `orders:read` |

### Order lifecycle

Orders move through these statuses. Any other change returns `409`.

```
PENDING ──> CONFIRMED ──> SHIPPED ──> DELIVERED
   └────────────┴──> CANCELLED
```

### Errors

Every error is `application/problem+json` (RFC 9457).

- Branch on `type`, not on `title`.
- `errors[]` lists field problems for `400`.
- Request bodies must be JSON (`415` otherwise) and at most 64 KB (`413`).
- `instance` is the request ID. Quote it when reporting a bug.

## Try it

```bash
# 1. Make up a key for this order. The client chooses it. It is not the order ID:
#    the server generates that and returns it as "orderId".
KEY=$(uuidgen)

# 2. Create the order.
curl -i -X POST http://localhost:8080/v1/orders \
  -H 'Authorization: Bearer dev-storefront' \
  -H 'Content-Type: application/json' \
  -H "Idempotency-Key: $KEY" \
  -d '{"customerId":"CUST-1001"}'

# 3. Retry it: run the curl from step 2 again, leaving KEY as it is. The response
#    is the same order (same orderId) plus "Idempotent-Replayed: true". No second
#    order is created. A different key would create a new order.

# 4. Save the order ID for step 5. This sends the same request once more, so it
#    is another replay and creates nothing.
ORDER_ID=$(curl -s -X POST http://localhost:8080/v1/orders \
  -H 'Authorization: Bearer dev-storefront' \
  -H 'Content-Type: application/json' \
  -H "Idempotency-Key: $KEY" \
  -d '{"customerId":"CUST-1001"}' | grep -o '"orderId":"[^"]*"' | cut -d'"' -f4)
echo "$ORDER_ID"

# 5. Confirm the order. If-Match carries the ETag from the create response.
curl -i -X PUT "http://localhost:8080/v1/orders/$ORDER_ID/status" \
  -H 'Authorization: Bearer dev-storefront' \
  -H 'Content-Type: application/json' \
  -H 'If-Match: "1"' \
  -d '{"status":"CONFIRMED"}'

# 6. Search a customer's orders in a date range (placedFrom inclusive, placedTo
#    exclusive). Sample orders are dated in the last few days, so adjust the
#    range if you run this after 2026.
curl 'http://localhost:8080/v1/orders?customerId=CUST-1001&placedFrom=2026-01-01T00:00:00Z&placedTo=2027-01-01T00:00:00Z' \
  -H 'Authorization: Bearer dev-reporting'
```

Timestamps are RFC 3339. A `+` in a query-string offset must be URL-encoded as
`%2B`, for example `placedFrom=2026-12-01T00:00:00%2B02:00`. Browsers'
`URLSearchParams` does this for you.

## Harness features for the front-end

| Feature | How |
| --- | --- |
| Browsable docs | Swagger UI at `/docs` (no auth, mock only): read the contract and send requests with **Try it out**, against whichever port the mock is on. |
| Sample data on start | Seven orders for `CUST-1001`, `CUST-2002` and `CUST-3003`, dated relative to today. Turn off with `MOCK_SEED=false`. |
| Reset to the sample data | `POST /__mock/reset` (no auth, mock only) |
| Simulated latency | `MOCK_LATENCY_MS=800 npm start`, to see loading states and the `409` "in progress" response for a concurrent retry |
| CORS | Enabled for `*` by default, so a dev server on another port works. Restrict with `MOCK_CORS_ORIGIN=http://localhost:3000`. |
| Port | `PORT=9000 npm start` |
| Logs | One JSON line per request on stdout, with the request ID, client, status and duration. Query strings and tokens are never logged. |

The data is in memory and resets when the process restarts.

## For the vendor: checking compliance

The contract tests talk to the API over HTTP only and create their own data
under random customer IDs. You can run them against any deployment:

```bash
BASE_URL=https://oms-staging.example.com/v1 \
WRITE_TOKEN=... SECOND_WRITE_TOKEN=... READ_TOKEN=... \
npm run test:contract
```

The two write tokens must belong to different clients. One test checks that
idempotency keys don't collide between clients.

## Code style

The code follows [Prettier](https://prettier.io)'s default formatting and
ESLint's recommended rules, with a few readability rules on top: braces on
every `if`/`else`, no nested ternaries, `===` only, `const` by default
([`eslint.config.js`](eslint.config.js)). Prettier decides formatting, so there
is nothing to argue about in review; `eslint-config-prettier` stops ESLint from
contradicting it.

```bash
npm run format       # rewrite files in Prettier style
npm run lint         # ESLint (npm run lint:fix to auto-fix)
npm run lint:spec    # lint openapi.yaml with Redocly's recommended rules
npm run check        # format check + lint + spec lint + tests, as CI would run them
```

## Project layout

```
openapi.yaml            the contract (source of truth)
eslint.config.js        lint rules (formatting is Prettier defaults)
redocly.yaml            rules for linting the contract
src/
  server.js             entry point: reads env vars, starts the HTTP server
  app.js                the Fastify app: one handler per operation, error handling (routes come from openapi.yaml)
  auth.js               bearer token -> client and scopes; 401 vs 403
  contract.js           reads openapi.yaml; validates requests against its schemas (Ajv)
  validation.js         the rules a schema cannot express (time limits, comparing two fields)
  orderStore.js         in-memory orders, lifecycle rules, ETag / If-Match
  idempotencyStore.js   Idempotency-Key states: new, in flight, done (24h TTL)
  pagination.js         keyset cursor pagination
  fingerprint.js        SHA-256 of a request body, ignoring key order
  problems.js           RFC 9457 error catalogue
  seed.js               sample orders, dated relative to today
  devTokens.js          the fixed development tokens and their scopes
postman/                a Postman collection: happy path, errors, mock helpers
test/
  contract.test.js      HTTP-level behaviour; runs against the mock or BASE_URL
  mock.test.js          mock-only features (latency, seed, reset, CORS, logging)
  stores.test.js        unit tests (every lifecycle transition, TTL, validation from the contract)
```

## Known limitations (by design for a mock)

- No persistence.
- One process only.
- Tokens are fixed strings. Nothing is signed and nothing actually expires.
- No rate limiting.

See [`TRADE-OFFS.md`](TRADE-OFFS.md) for the reasoning behind these, and for what a real
implementation needs instead.
