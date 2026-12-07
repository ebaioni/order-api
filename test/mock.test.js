// Behaviour specific to the mock harness: things a vendor implementation
// can't be driven into from outside (latency, seed data, the fixed tokens).

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  TOKENS,
  apiClient,
  assertProblem,
  createOrder,
  newKey,
  startTarget,
  uniqueCustomerId,
} from "./helpers.js";

async function withMock(options, fn) {
  const target = await startTarget(options);
  try {
    await fn(apiClient(target.baseUrl), target);
  } finally {
    await target.close();
  }
}

describe(
  "mock harness",
  { skip: process.env.BASE_URL && "BASE_URL is set: mock-only tests skipped" },
  () => {
    it("returns 409 with Retry-After for a concurrent retry while the first create is in flight", () =>
      withMock({ latencyMs: 150 }, async (call) => {
        const key = newKey();
        const body = { customerId: uniqueCustomerId() };
        const [a, b] = await Promise.all([
          createOrder(call, body, { key }),
          createOrder(call, body, { key }),
        ]);

        const statuses = [a.status, b.status].sort();
        assert.deepEqual(statuses, [201, 409]);
        const conflict = a.status === 409 ? a : b;
        assertProblem(conflict, 409, "idempotency-in-flight");
        assert.equal(conflict.headers.get("retry-after"), "1");

        // Once the first request finishes, the retry gets the replay.
        const retry = await createOrder(call, body, { key });
        assert.equal(retry.headers.get("idempotent-replayed"), "true");
      }));

    it("rejects the dev-expired token with 401", () =>
      withMock({}, async (call) => {
        const res = await call("GET", "/orders", { token: "dev-expired" });
        assertProblem(res, 401, "unauthorized");
        assert.match(res.headers.get("www-authenticate"), /expired/);
      }));

    it("seeds sample orders and /__mock/reset restores them", () =>
      withMock({ seed: true }, async (call, target) => {
        const seeded = await call("GET", "/orders?customerId=CUST-1001", {
          token: TOKENS.read,
        });
        assert.equal(seeded.body.data.length, 4);

        await createOrder(call, { customerId: "CUST-1001" });
        const root = target.baseUrl.replace(/\/v1$/, "");
        const reset = await fetch(`${root}/__mock/reset`, { method: "POST" });
        assert.equal(reset.status, 204);

        const after = await call("GET", "/orders?customerId=CUST-1001", {
          token: TOKENS.read,
        });
        assert.equal(after.body.data.length, 4);
      }));

    it("answers CORS preflight and exposes the custom headers", () =>
      withMock({}, async (call) => {
        const res = await call("OPTIONS", "/orders", {
          headers: {
            Origin: "http://localhost:3000",
            "Access-Control-Request-Method": "POST",
          },
        });
        assert.equal(res.status, 204);
        assert.equal(res.headers.get("access-control-allow-origin"), "*");
        assert.match(
          res.headers.get("access-control-allow-headers"),
          /Idempotency-Key/,
        );
        assert.match(res.headers.get("access-control-allow-methods"), /POST/);

        const created = await createOrder(call, {
          customerId: uniqueCustomerId(),
        });
        assert.match(
          created.headers.get("access-control-expose-headers"),
          /ETag/,
        );
      }));

    it("returns 404 for unknown routes and 405 with Allow for unsupported methods", () =>
      withMock({}, async (call) => {
        assertProblem(
          await call("GET", "/nope", { token: TOKENS.read }),
          404,
          "not-found",
        );
        const res = await call("DELETE", `/orders/${newKey()}`, {
          token: TOKENS.write,
        });
        assertProblem(res, 405, "method-not-allowed");
        assert.equal(res.headers.get("allow"), "GET");
      }));

    it("answers a URL that cannot be decoded with a 400 problem and a request ID", () =>
      withMock({}, async (_call, target) => {
        const res = await fetch(`${target.baseUrl}/orders/%`, {
          headers: { "X-Request-Id": "bad-url-1" },
        });
        assert.equal(res.status, 400);
        assert.match(
          res.headers.get("content-type"),
          /^application\/problem\+json/,
        );
        assert.equal(res.headers.get("x-request-id"), "bad-url-1");
        const body = await res.json();
        assert.match(body.type, /validation-error$/);
        assert.equal(body.instance, "bad-url-1");
      }));

    it("serves the OpenAPI spec and a health check", () =>
      withMock({}, async (_call, target) => {
        const root = target.baseUrl.replace(/\/v1$/, "");
        const spec = await fetch(`${root}/openapi.yaml`);
        assert.equal(spec.status, 200);
        assert.match(await spec.text(), /^openapi: 3\.1\.0/);
        const health = await fetch(`${root}/health`);
        assert.deepEqual(await health.json(), { status: "ok" });
      }));

    it("serves Swagger UI at /docs, pointing Try it out at this server", () =>
      withMock({}, async (_call, target) => {
        const root = target.baseUrl.replace(/\/v1$/, "");
        const page = await fetch(`${root}/docs`);
        assert.equal(page.status, 200);
        assert.match(page.headers.get("content-type"), /text\/html/);
        const document = await (await fetch(`${root}/docs/json`)).json();
        assert.equal(document.openapi, "3.1.0");
        assert.deepEqual(document.servers, [{ url: target.baseUrl }]);
      }));

    it("logs one structured line per request without the query string or token", () => {
      const lines = [];
      // Fastify's logger writes JSON lines to this stream instead of stdout.
      const stream = { write: (line) => lines.push(JSON.parse(line)) };
      return withMock({ logger: { stream } }, async (call) => {
        await call("GET", "/orders?customerId=CUST-SECRET", {
          token: TOKENS.read,
          headers: { "X-Request-Id": "log-1" },
        });
        const entry = lines.find((l) => l.requestId === "log-1");
        assert.equal(entry.path, "/v1/orders");
        assert.equal(entry.status, 200);
        assert.equal(entry.clientId, "reporting");
        assert.doesNotMatch(JSON.stringify(entry), /CUST-SECRET|dev-reporting/);
      });
    });
  },
);
