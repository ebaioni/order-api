// The mock Order API on Fastify: one route per operation in openapi.yaml.
// createApp() does not open a port, so tests can build as many isolated
// instances as they like.

import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import cors from "@fastify/cors";
import Fastify, { LogController } from "fastify";
import { createAuthenticator } from "./auth.js";
import { DEV_TOKENS, SCOPES } from "./config.js";
import {
  SPEC_URL,
  contract,
  toFieldErrors,
  validatorCompiler,
} from "./contract.js";
import { fingerprint } from "./fingerprint.js";
import { IdempotencyStore } from "./idempotencyStore.js";
import { OrderStore, etagOf, toOrderResource } from "./orderStore.js";
import { decodeCursor, encodeCursor, paginate } from "./pagination.js";
import { ProblemError, problems } from "./problems.js";
import { seedOrders } from "./seed.js";
import { validateCreateOrder, validateSearchQuery } from "./validation.js";

const MAX_BODY_BYTES = 64 * 1024;
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"];

/** Uses the caller's X-Request-Id if it's reasonable, otherwise generates one. */
function requestIdFrom(req) {
  const incoming = req.headers["x-request-id"];
  return typeof incoming === "string" && /^[\x21-\x7e]{1,128}$/.test(incoming)
    ? incoming
    : randomUUID();
}

/** Turns what a request threw into an RFC 9457 problem. Returns undefined for a bug. */
function toProblem(error, request) {
  if (error instanceof ProblemError) {
    return error;
  }
  if (error.validation) {
    // The request did not match the contract's schema.
    const label =
      error.validationContext === "headers"
        ? request.routeOptions.config.headerName
        : undefined;
    return problems.validation(toFieldErrors(error.validation, label));
  }
  // Fastify could not read the body. Its status codes are kept (415, 413,
  // 400); only the body is put in the problem format.
  if (error.code === "FST_ERR_CTP_INVALID_MEDIA_TYPE") {
    return problems.unsupportedMediaType();
  }
  if (error.code === "FST_ERR_CTP_BODY_TOO_LARGE") {
    return problems.contentTooLarge(MAX_BODY_BYTES);
  }
  if (error.code?.startsWith("FST_ERR_CTP_")) {
    return problems.badRequest(error.message); // empty or malformed JSON
  }
  return undefined;
}

export function createApp({
  tokens = DEV_TOKENS,
  now = () => new Date(),
  latencyMs = 0, // artificial delay, so the UI's loading states (and 409 in-flight) can be seen
  seed = false,
  corsOrigin = "*",
  logger = true, // Fastify's logger option: true, false, or pino settings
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

  const app = Fastify({
    logger,
    logController: new LogController({
      disableRequestLogging: true, // replaced by the single line in onResponse below
      requestIdLogLabel: "requestId",
    }),
    genReqId: requestIdFrom,
    bodyLimit: MAX_BODY_BYTES,
  });
  app.setValidatorCompiler(validatorCompiler);
  // Fastify also accepts text/plain out of the box. The contract is JSON only.
  app.removeContentTypeParser("text/plain");
  app.decorateRequest("principal", null);

  // CORS: the front-end dev server (e.g. localhost:3000) calls the mock on
  // another origin. "*" is safe here because auth uses an Authorization
  // header, not cookies.
  app.register(cors, {
    origin: corsOrigin,
    methods: ["GET", "POST", "PUT"],
    allowedHeaders: [
      "Authorization",
      "Content-Type",
      "Idempotency-Key",
      "If-Match",
      "X-Request-Id",
    ],
    exposedHeaders: [
      "ETag",
      "Location",
      "Idempotent-Replayed",
      "X-Request-Id",
      "Retry-After",
      "WWW-Authenticate",
    ],
    maxAge: 600,
  });

  app.addHook("onRequest", async (request, reply) => {
    reply.header("X-Request-Id", request.id);
  });

  // One structured line per request. Only the path is logged: query strings
  // can contain customer IDs, and tokens are never logged.
  app.addHook("onResponse", async (request, reply) => {
    request.log.info(
      {
        method: request.method,
        path: request.url.split("?")[0],
        status: reply.statusCode,
        durationMs: Math.round(reply.elapsedTime),
        clientId: request.principal?.clientId,
      },
      "request",
    );
  });

  // Every error leaves through here, as an RFC 9457 problem.
  app.setErrorHandler((error, request, reply) => {
    let problem = toProblem(error, request);
    if (!problem) {
      request.log.error({ err: error }, "unhandled error");
      problem = problems.internal();
    }
    return reply
      .code(problem.status)
      .headers(problem.headers)
      .type("application/problem+json")
      .send(problem.toJSON(request.id));
  });

  app.setNotFoundHandler(() => {
    throw problems.routeNotFound();
  });

  // Runs before the body is read, so a caller without a valid token gets 401
  // or 403 whatever else is wrong with the request.
  const requireScope = (scope) => async (request) => {
    request.principal = authenticate(request, scope);
  };

  // ---- Handlers: one per operation in the contract ----

  async function createOrder(request, reply) {
    const { clientId } = request.principal;
    const key = request.headers["idempotency-key"];

    // Check the key before the time-dependent rules: a replay must return the
    // original result, even if the clock has moved on since. (The schema
    // check has already run. It does not depend on time, so a replay passes it again.)
    const replay = idempotency.begin(clientId, key, fingerprint(request.body));
    if (replay) {
      return reply
        .code(replay.status)
        .headers({ ...replay.headers, "Idempotent-Replayed": "true" })
        .send(replay.body);
    }

    try {
      const input = validateCreateOrder(request.body, now());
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
      idempotency.complete(clientId, key, response);
      return reply
        .code(response.status)
        .headers(response.headers)
        .send(response.body);
    } catch (err) {
      // Nothing was created, so free the key: the client can fix the body and retry with it.
      idempotency.release(clientId, key);
      throw err;
    }
  }

  async function searchOrders(request) {
    const { limit, cursor, ...filters } = validateSearchQuery(request.query);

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
    return {
      data: items.map(toOrderResource),
      page: {
        limit,
        nextCursor: hasMore ? encodeCursor(items.at(-1), filterKey) : null,
      },
    };
  }

  async function getOrder(request, reply) {
    await simulateLatency();
    const order = orders.get(request.params.orderId);
    if (!order) {
      throw problems.orderNotFound();
    }
    return reply.header("ETag", etagOf(order)).send(toOrderResource(order));
  }

  async function updateOrderStatus(request, reply) {
    await simulateLatency();
    // The store's check-and-write is synchronous, so the If-Match check and the write can't be interleaved.
    const order = orders.updateStatus(
      request.params.orderId,
      request.body.status,
      { ifMatch: request.headers["if-match"] },
    );
    return reply.header("ETag", etagOf(order)).send(toOrderResource(order));
  }

  // ---- Not part of the contract: conveniences for the front-end team ----

  async function serveSpec(_request, reply) {
    const spec = await readFile(SPEC_URL, "utf8");
    return reply.type("application/yaml").send(spec);
  }

  async function health() {
    return { status: "ok" };
  }

  async function resetMock(_request, reply) {
    reset();
    return reply.code(204).send();
  }

  // ---- Routing ----

  const routes = [
    {
      method: "POST",
      url: "/v1/orders",
      operation: "createOrder",
      scope: SCOPES.WRITE,
      handler: createOrder,
    },
    {
      method: "GET",
      url: "/v1/orders",
      operation: "searchOrders",
      scope: SCOPES.READ,
      handler: searchOrders,
    },
    {
      method: "GET",
      url: "/v1/orders/:orderId",
      operation: "getOrder",
      scope: SCOPES.READ,
      handler: getOrder,
    },
    {
      method: "PUT",
      url: "/v1/orders/:orderId/status",
      operation: "updateOrderStatus",
      scope: SCOPES.WRITE,
      handler: updateOrderStatus,
    },
    { method: "GET", url: "/openapi.yaml", handler: serveSpec },
    { method: "GET", url: "/health", handler: health },
    { method: "POST", url: "/__mock/reset", handler: resetMock },
  ];

  for (const { method, url, operation, scope, handler } of routes) {
    const options = { method, url, handler };
    if (operation) {
      // The request schemas come straight from the contract.
      options.schema = contract[operation].schema;
      options.config = { headerName: contract[operation].headerName };
      options.onRequest = requireScope(scope);
    }
    app.route(options);
  }

  // Fastify answers a known path with the wrong method with 404. A 405 that
  // lists the allowed methods is more useful to a client developer.
  for (const url of new Set(routes.map((route) => route.url))) {
    const allowed = routes
      .filter((route) => route.url === url)
      .map((route) => route.method);
    app.route({
      method: METHODS.filter((method) => !allowed.includes(method)),
      url,
      handler: () => {
        throw problems.methodNotAllowed(allowed);
      },
    });
  }

  return { fastify: app, orders, idempotency, reset };
}
