import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Validator } from "@seriousme/openapi-schema-validator";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { createApp } from "../src/app.js";
import { SPEC_URL } from "../src/contract.js";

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
  const app = createApp({ logger: false, ...appOptions });
  await app.fastify.listen({ port: 0, host: "127.0.0.1" });
  return {
    baseUrl: `http://127.0.0.1:${app.fastify.server.address().port}/v1`,
    external: false,
    app,
    close: () => app.fastify.close(),
  };
}

// ---- Every response is checked against openapi.yaml ----

// The contract with every $ref replaced by what it points to, so a response's
// schema can be read straight from its operation.
const validator = new Validator();
const { valid, errors } = await validator.validate(fileURLToPath(SPEC_URL));
assert.ok(
  valid,
  `openapi.yaml is not valid OpenAPI: ${JSON.stringify(errors)}`,
);
const spec = validator.resolveRefs();
const ajv = addFormats(new Ajv2020({ allErrors: true, strict: false }));

/** The contract's operation for a request, or undefined if it has none (a 405 probe, say). */
function findOperation(method, path) {
  const pathname = path.split("?")[0];
  for (const [template, pathItem] of Object.entries(spec.paths)) {
    // "/orders/{orderId}" -> /^\/orders\/[^/]+$/
    const pattern = new RegExp(`^${template.replace(/\{[^}]+\}/g, "[^/]+")}$`);
    if (pattern.test(pathname)) {
      return pathItem[method.toLowerCase()];
    }
  }
  return undefined;
}

/**
 * Fails unless the response is one the contract documents for the operation:
 * the status code must be listed, and the body must match that status's schema.
 */
function assertInContract(method, path, res) {
  const operation = findOperation(method, path);
  if (!operation) {
    return;
  }
  const where = `${method} ${path} -> ${res.status}`;
  const documented = operation.responses[res.status];
  assert.ok(documented, `${where}: this status is not in the contract`);

  const mediaType = res.headers.get("content-type")?.split(";")[0];
  const schema = documented.content[mediaType]?.schema;
  assert.ok(schema, `${where}: ${mediaType} is not in the contract`);

  const validate = ajv.compile(schema); // Ajv caches this per schema
  assert.ok(validate(res.body), `${where}: ${ajv.errorsText(validate.errors)}`);
}

// "Bearer", then name="value" parameters separated by commas. RFC 6750 allows
// no double quote or backslash inside a value: a client could not tell where
// the value ends.
const BEARER_CHALLENGE = /^Bearer(\s+\w+="[^"\\]*"(\s*,\s*\w+="[^"\\]*")*)?$/;

/** Fails if the response has a WWW-Authenticate header a client cannot parse. */
function assertChallengeWellFormed(method, path, res) {
  const challenge = res.headers.get("www-authenticate");
  if (challenge !== null) {
    assert.match(
      challenge,
      BEARER_CHALLENGE,
      `${method} ${path} -> ${res.status}: malformed WWW-Authenticate`,
    );
  }
}

/**
 * Returns call(method, path, { token, body, headers }) -> { status, headers, body }.
 * Every response is checked against the contract before it is returned.
 */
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
    const result = { status: res.status, headers: res.headers, body: parsed };
    assertInContract(method, path, result);
    assertChallengeWellFormed(method, path, result);
    return result;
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
