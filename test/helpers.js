import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { createApp } from "../src/app.js";

// Tokens for the target under test. The defaults are the mock's dev tokens; set
// these env vars to run the contract suite against another implementation.
export const TOKENS = {
  write: process.env.WRITE_TOKEN ?? "dev-storefront",
  write2: process.env.SECOND_WRITE_TOKEN ?? "dev-marketplace",
  read: process.env.READ_TOKEN ?? "dev-reporting",
};

/**
 * Starts an in-process mock on a random port, or uses BASE_URL (e.g. the
 * vendor's server) when it is set. Returns { baseUrl, external, app, close }.
 */
export async function startTarget(appOptions = {}) {
  if (process.env.BASE_URL) {
    return {
      baseUrl: process.env.BASE_URL.replace(/\/$/, ""),
      external: true,
      close: async () => {},
    };
  }
  const app = createApp({ logger: () => {}, ...appOptions });
  const server = createServer(app.handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    external: false,
    app,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** Returns call(method, path, { token, body, headers }) -> { status, headers, body }. */
export function apiClient(baseUrl) {
  return async function call(method, path, { token, body, headers = {} } = {}) {
    const init = { method, headers: { ...headers } };
    if (token) {
      init.headers.Authorization = `Bearer ${token}`;
    }
    if (body !== undefined) {
      init.headers["Content-Type"] ??= "application/json";
      init.body = typeof body === "string" ? body : JSON.stringify(body);
    }
    const res = await fetch(baseUrl + path, init);
    const text = await res.text();
    let parsed = text;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {
      // not JSON: keep the raw text
    }
    return { status: res.status, headers: res.headers, body: parsed };
  };
}

/** A customer ID no other test (or earlier run against a shared server) has used. */
export const uniqueCustomerId = () => `TEST-${randomUUID().slice(0, 8)}`;
export const newKey = () => randomUUID();

export function createOrder(
  call,
  body,
  { token = TOKENS.write, key = newKey() } = {},
) {
  return call("POST", "/orders", {
    token,
    body,
    headers: { "Idempotency-Key": key },
  });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATUSES = ["PENDING", "CONFIRMED", "SHIPPED", "DELIVERED", "CANCELLED"];

/** Asserts the body matches the Order schema exactly (no extra fields). */
export function assertOrder(order) {
  assert.deepEqual(Object.keys(order).sort(), [
    "customerId",
    "orderId",
    "placementDate",
    "status",
  ]);
  assert.match(order.orderId, UUID);
  assert.equal(typeof order.customerId, "string");
  assert.ok(
    !Number.isNaN(Date.parse(order.placementDate)),
    `placementDate ${order.placementDate}`,
  );
  assert.ok(STATUSES.includes(order.status), `status ${order.status}`);
}

/** Asserts an RFC 9457 problem response with the given status and problem type. */
export function assertProblem(res, status, type) {
  assert.equal(res.status, status, JSON.stringify(res.body));
  assert.match(res.headers.get("content-type"), /^application\/problem\+json/);
  assert.equal(res.body.status, status);
  assert.equal(typeof res.body.title, "string");
  assert.ok(
    res.body.type.endsWith(`/${type}`),
    `expected type ${type}, got ${res.body.type}`,
  );
}
