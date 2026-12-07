// The mock Order API on Fastify. The routes are generated from openapi.yaml
// (fastify-openapi-glue): this file supplies one handler per operation.
// createApp() does not open a port, so tests can build as many isolated
// instances as they like.

import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import cors from "@fastify/cors";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import Fastify, { LogController } from "fastify";
import openapiGlue from "fastify-openapi-glue";
import { createAuthenticator } from "./auth.js";
import {
  SPEC_URL,
  loadSpec,
  toFieldErrors,
  validatorCompiler,
} from "./contract.js";
import { DEV_TOKENS } from "./devTokens.js";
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

/** Node lower-cases header names. This gives back the contract's spelling, for error messages. */
function contractSpelling(headersSchema) {
  const names = Object.keys(headersSchema.properties);
  return (name) =>
    names.find((header) => header.toLowerCase() === name) ?? name;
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
        ? contractSpelling(request.routeOptions.schema.headers)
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

/** Sends a problem as the response. The request ID goes in the body, as `instance`. */
function sendProblem(reply, problem, requestId) {
  return reply
    .code(problem.status)
    .headers(problem.headers)
    .type("application/problem+json")
    .send(problem.toJSON(requestId));
}

export function createApp({
  tokens = DEV_TOKENS,
  now = () => new Date(),
  latencyMs = 0, // artificial delay, so the UI's loading states (and 409 in-flight) can be seen
  seed = false,
  corsOrigin = "*",
  logger = true, // Fastify's logger option: true, false, or pino settings
  specUrl = SPEC_URL,
} = {}) {
  const spec = loadSpec(specUrl);
  const basePath = new URL(spec.servers[0].url).pathname; // "/v1"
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
    // Fastify rejects a URL it cannot decode (such as "/v1/orders/%") itself,
    // before any route or hook runs. Without this it would answer in its own
    // error format, with no request ID.
    frameworkErrors(error, request, reply) {
      let problem;
      if (error.code === "FST_ERR_BAD_URL") {
        problem = problems.badRequest("The URL is not valid.");
        // The usual log line is written by a hook, and hooks don't run here.
        // The URL is left out: it could not be split into path and query.
        request.log.info(
          { method: request.method, status: 400 },
          "invalid URL",
        );
      } else {
        request.log.error({ err: error }, "unhandled framework error");
        problem = problems.internal();
      }
      reply.header("X-Request-Id", request.id);
      return sendProblem(reply, problem, request.id);
    },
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
    return sendProblem(reply, problem, request.id);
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
          Location: `${basePath}/orders/${order.orderId}`,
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
    const yaml = await readFile(specUrl, "utf8");
    return reply.type("application/yaml").send(yaml);
  }

  async function health() {
    return { status: "ok" };
  }

  async function resetMock(_request, reply) {
    reset();
    return reply.code(204).send();
  }

  // ---- Routing ----

  // One route per operation in openapi.yaml: its path, method, required scope
  // and request schemas all come from the contract.
  const handlers = { createOrder, searchOrders, getOrder, updateOrderStatus };
  app.register(openapiGlue, {
    specification: spec,
    prefix: basePath,
    operationResolver(operationId, method, path) {
      const handler = handlers[operationId];
      if (!handler) {
        // Stops the server from starting, instead of failing on the first request.
        throw new Error(`openapi.yaml: no handler for ${operationId}`);
      }
      const { security } = spec.paths[path][method.toLowerCase()];
      const [scope] = security[0].bearerAuth;
      return { handler, onRequest: requireScope(scope) };
    },
  });

  // Fastify answers a known path with the wrong method with 404. A 405 that
  // lists the allowed methods is more useful to a client developer.
  for (const [path, pathItem] of Object.entries(spec.paths)) {
    const allowed = METHODS.filter((method) => pathItem[method.toLowerCase()]);
    app.route({
      method: METHODS.filter((method) => !allowed.includes(method)),
      url: basePath + path.replace(/\{(\w+)\}/g, ":$1"), // {orderId} -> :orderId
      handler: () => {
        throw problems.methodNotAllowed(allowed);
      },
    });
  }

  // Swagger UI at /docs. "static" mode shows openapi.yaml as it is written,
  // instead of a document generated from the routes.
  app.register(swagger, {
    mode: "static",
    specification: { path: fileURLToPath(specUrl) },
  });
  app.register(swaggerUi, {
    routePrefix: "/docs",
    // "Try it out" must call this server, whatever port it is running on.
    transformSpecification: (document, request) => ({
      ...document,
      servers: [{ url: `${request.protocol}://${request.host}${basePath}` }],
    }),
  });

  app.get("/openapi.yaml", serveSpec);
  app.get("/health", health);
  app.post("/__mock/reset", resetMock);

  return { fastify: app, orders, idempotency, reset };
}
