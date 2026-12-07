// The mock Order API: routing plus one handler per operation in openapi.yaml.
// createApp() has no side effects (no port, no timers), so tests can build as
// many isolated instances as they like.

import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { createAuthenticator } from "./auth.js";
import { DEV_TOKENS, SCOPES } from "./config.js";
import { SPEC_URL } from "./contract.js";
import { fingerprint } from "./fingerprint.js";
import {
  applyCors,
  readJsonBody,
  requestIdFrom,
  sendEmpty,
  sendJson,
  sendPreflight,
  sendProblem,
} from "./http.js";
import { IdempotencyStore } from "./idempotencyStore.js";
import { OrderStore, etagOf, toOrderResource } from "./orderStore.js";
import { decodeCursor, encodeCursor, paginate } from "./pagination.js";
import { ProblemError, problems } from "./problems.js";
import { seedOrders } from "./seed.js";
import {
  validateCreateOrder,
  validateCreateOrderHeaders,
  validateSearchQuery,
  validateStatusUpdate,
} from "./validation.js";

const jsonLogger = (entry) =>
  process.stdout.write(`${JSON.stringify(entry)}\n`);

export function createApp({
  tokens = DEV_TOKENS,
  now = () => new Date(),
  latencyMs = 0, // artificial delay, so the UI's loading states (and 409 in-flight) can be seen
  seed = false,
  corsOrigin = "*",
  logger = jsonLogger,
} = {}) {
  const orders = new OrderStore();
  const idempotency = new IdempotencyStore({ now: () => now().getTime() });
  const authenticate = createAuthenticator(tokens);
  const simulateLatency = () => (latencyMs > 0 ? sleep(latencyMs) : undefined);

  function reset() {
    orders.clear();
    idempotency.clear();
    if (seed) {
      seedOrders(orders, now());
    }
  }
  reset();

  // ---- Handlers: (ctx) => void, where ctx = { req, res, url, params, requestId, principal } ----

  async function createOrder(ctx) {
    const principal = (ctx.principal = authenticate(ctx.req, SCOPES.WRITE));

    const key = validateCreateOrderHeaders(ctx.req.headers);
    const body = await readJsonBody(ctx.req);

    // Check the key before validating: a replay must return the original result,
    // even if re-validating now would give a different answer (e.g. time has moved on).
    const replay = idempotency.begin(
      principal.clientId,
      key,
      fingerprint(body),
    );
    if (replay) {
      return sendJson(ctx.res, replay.status, replay.body, {
        ...replay.headers,
        "Idempotent-Replayed": "true",
      });
    }

    try {
      const input = validateCreateOrder(body, now());
      await simulateLatency(); // the key stays "in flight" during this window
      const order = orders.create(input);
      const response = {
        status: 201,
        body: toOrderResource(order),
        headers: {
          Location: `/v1/orders/${order.orderId}`,
          ETag: etagOf(order),
        },
      };
      idempotency.complete(principal.clientId, key, response);
      sendJson(ctx.res, response.status, response.body, response.headers);
    } catch (err) {
      // Nothing was created, so free the key: the client can fix the body and retry with it.
      idempotency.release(principal.clientId, key);
      throw err;
    }
  }

  async function searchOrders(ctx) {
    ctx.principal = authenticate(ctx.req, SCOPES.READ);
    const { limit, cursor, ...filters } = validateSearchQuery(
      ctx.url.searchParams,
    );

    const filterKey = fingerprint({
      customerId: filters.customerId,
      placedFrom: filters.placedFrom?.toISOString(),
      placedTo: filters.placedTo?.toISOString(),
      status: filters.status,
    });
    const after =
      cursor === undefined ? undefined : decodeCursor(cursor, filterKey);

    await simulateLatency();
    const { items, hasMore } = paginate(orders.search(filters), {
      limit,
      after,
    });
    sendJson(ctx.res, 200, {
      data: items.map(toOrderResource),
      page: {
        limit,
        nextCursor: hasMore ? encodeCursor(items.at(-1), filterKey) : null,
      },
    });
  }

  async function getOrder(ctx) {
    ctx.principal = authenticate(ctx.req, SCOPES.READ);
    await simulateLatency();
    const order = orders.get(ctx.params.orderId);
    if (!order) {
      throw problems.orderNotFound();
    }
    sendJson(ctx.res, 200, toOrderResource(order), { ETag: etagOf(order) });
  }

  async function updateOrderStatus(ctx) {
    ctx.principal = authenticate(ctx.req, SCOPES.WRITE);
    const status = validateStatusUpdate(await readJsonBody(ctx.req));
    await simulateLatency();
    // Everything below is synchronous, so the If-Match check and the write can't be interleaved.
    const order = orders.updateStatus(ctx.params.orderId, status, {
      ifMatch: ctx.req.headers["if-match"],
    });
    sendJson(ctx.res, 200, toOrderResource(order), { ETag: etagOf(order) });
  }

  // ---- Not part of the contract: conveniences for the front-end team ----

  async function serveSpec(ctx) {
    ctx.res.writeHead(200, { "Content-Type": "application/yaml" });
    ctx.res.end(await readFile(SPEC_URL));
  }

  function health(ctx) {
    sendJson(ctx.res, 200, { status: "ok" });
  }

  function resetMock(ctx) {
    reset();
    sendEmpty(ctx.res, 204);
  }

  // ---- Routing ----

  const routes = [
    {
      path: /^\/v1\/orders$/,
      methods: { POST: createOrder, GET: searchOrders },
    },
    { path: /^\/v1\/orders\/(?<orderId>[^/]+)$/, methods: { GET: getOrder } },
    {
      path: /^\/v1\/orders\/(?<orderId>[^/]+)\/status$/,
      methods: { PUT: updateOrderStatus },
    },
    { path: /^\/openapi\.yaml$/, methods: { GET: serveSpec } },
    { path: /^\/health$/, methods: { GET: health } },
    { path: /^\/__mock\/reset$/, methods: { POST: resetMock } },
  ];

  async function handler(req, res) {
    const startedAt = performance.now();
    const requestId = requestIdFrom(req);
    const url = new URL(req.url, "http://localhost");
    const ctx = { req, res, url, params: {}, requestId, principal: undefined };

    res.setHeader("X-Request-Id", requestId);
    applyCors(res, corsOrigin);

    // One structured line per request. Only the path is logged: query strings can
    // contain customer IDs, and tokens are never logged.
    res.on("finish", () =>
      logger({
        level: "info",
        msg: "request",
        requestId,
        method: req.method,
        path: url.pathname,
        status: res.statusCode,
        durationMs: Math.round(performance.now() - startedAt),
        clientId: ctx.principal?.clientId,
      }),
    );

    try {
      const route = routes.find((r) => r.path.test(url.pathname));
      if (!route) {
        throw problems.routeNotFound();
      }
      ctx.params = route.path.exec(url.pathname).groups ?? {};

      if (req.method === "OPTIONS") {
        return sendPreflight(res, Object.keys(route.methods));
      }
      const handle = route.methods[req.method];
      if (!handle) {
        throw problems.methodNotAllowed(Object.keys(route.methods));
      }

      await handle(ctx);
    } catch (err) {
      const problem = err instanceof ProblemError ? err : problems.internal();
      if (!(err instanceof ProblemError)) {
        logger({
          level: "error",
          msg: err.message,
          stack: err.stack,
          requestId,
        });
      }
      if (res.headersSent) {
        return res.destroy();
      }
      sendProblem(res, problem, requestId);
    }
  }

  return { handler, orders, idempotency, reset };
}
