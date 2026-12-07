// Contract tests: the behaviour openapi.yaml promises, checked over HTTP only.
//
// By default they run against an in-process mock. Point them at any other
// implementation (e.g. the vendor's OMS) with:
//   BASE_URL=https://oms.example.com/v1 WRITE_TOKEN=... SECOND_WRITE_TOKEN=... READ_TOKEN=... npm run test:contract
// Each test uses its own random customer ID, so a shared server's existing data doesn't matter.

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import {
  TOKENS,
  apiClient,
  assertOrder,
  assertProblem,
  createOrder,
  newKey,
  startTarget,
  uniqueCustomerId,
} from "./helpers.js";

let target;
let call;

before(async () => {
  target = await startTarget();
  call = apiClient(target.baseUrl);
});
after(() => target.close());

describe("authentication", () => {
  it("rejects a request without a token with 401 and WWW-Authenticate", async () => {
    const res = await call("GET", "/orders");
    assertProblem(res, 401, "unauthorized");
    assert.match(res.headers.get("www-authenticate"), /^Bearer/);
  });

  it("rejects an unknown token with 401", async () => {
    const res = await call("GET", "/orders", { token: "not-a-real-token" });
    assertProblem(res, 401, "unauthorized");
    assert.match(res.headers.get("www-authenticate"), /invalid_token/);
  });

  it("rejects a non-Bearer Authorization header with 401", async () => {
    const res = await call("GET", "/orders", {
      headers: { Authorization: "Basic dXNlcjpwYXNz" },
    });
    assertProblem(res, 401, "unauthorized");
  });

  it("rejects a write with a read-only token with 403", async () => {
    const res = await createOrder(
      call,
      { customerId: uniqueCustomerId() },
      { token: TOKENS.read },
    );
    assertProblem(res, 403, "insufficient-scope");
  });

  it("lets a read-only token search", async () => {
    const res = await call("GET", `/orders?customerId=${uniqueCustomerId()}`, {
      token: TOKENS.read,
    });
    assert.equal(res.status, 200);
  });
});

describe("POST /orders (create)", () => {
  it("creates a PENDING order with Location and ETag", async () => {
    const customerId = uniqueCustomerId();
    const before = Date.now();
    const res = await createOrder(call, { customerId });

    assert.equal(res.status, 201);
    assertOrder(res.body);
    assert.equal(res.body.customerId, customerId);
    assert.equal(res.body.status, "PENDING");
    assert.equal(res.headers.get("location"), `/v1/orders/${res.body.orderId}`);
    assert.ok(res.headers.get("etag"));
    assert.equal(res.headers.get("idempotent-replayed"), null);
    // placementDate defaults to "now"
    const placed = Date.parse(res.body.placementDate);
    assert.ok(placed >= before - 2000 && placed <= Date.now() + 2000);
  });

  it("accepts a client placementDate and returns it in UTC", async () => {
    const res = await createOrder(call, {
      customerId: uniqueCustomerId(),
      placementDate: "2026-03-01T11:30:00+02:00",
    });
    assert.equal(res.status, 201);
    assert.equal(
      Date.parse(res.body.placementDate),
      Date.parse("2026-03-01T09:30:00Z"),
    );
    assert.match(res.body.placementDate, /Z$/);
  });

  it("requires an Idempotency-Key", async () => {
    const res = await call("POST", "/orders", {
      token: TOKENS.write,
      body: { customerId: uniqueCustomerId() },
    });
    assertProblem(res, 400, "validation-error");
  });

  it("requires the Idempotency-Key to be a UUID", async () => {
    const res = await createOrder(
      call,
      { customerId: uniqueCustomerId() },
      { key: "abc" },
    );
    assertProblem(res, 400, "validation-error");
  });

  it("lists every invalid field in errors[]", async () => {
    const res = await createOrder(call, {
      placementDate: "yesterday",
      colour: "red",
    });
    assertProblem(res, 400, "validation-error");
    const fields = res.body.errors.map((e) => e.field).sort();
    assert.deepEqual(fields, ["colour", "customerId", "placementDate"]);
  });

  it("rejects a placementDate more than 5 minutes in the future", async () => {
    const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const res = await createOrder(call, {
      customerId: uniqueCustomerId(),
      placementDate: future,
    });
    assertProblem(res, 400, "validation-error");
  });

  it("rejects impossible dates such as 30 February", async () => {
    const res = await createOrder(call, {
      customerId: uniqueCustomerId(),
      placementDate: "2026-02-30T10:00:00Z",
    });
    assertProblem(res, 400, "validation-error");
  });

  it("rejects malformed JSON and non-object bodies", async () => {
    for (const body of ['{"customerId":', "[]", "null"]) {
      const res = await call("POST", "/orders", {
        token: TOKENS.write,
        body,
        headers: { "Idempotency-Key": newKey() },
      });
      assertProblem(res, 400, "validation-error");
    }
  });

  it("rejects a body that is not JSON with 415, on both write operations", async () => {
    for (const contentType of [
      "text/plain",
      "application/x-www-form-urlencoded",
    ]) {
      const create = await call("POST", "/orders", {
        token: TOKENS.write,
        body: "customerId=CUST-1",
        headers: { "Idempotency-Key": newKey(), "Content-Type": contentType },
      });
      assertProblem(create, 415, "unsupported-media-type");

      const update = await call("PUT", `/orders/${newKey()}/status`, {
        token: TOKENS.write,
        body: "status=CONFIRMED",
        headers: { "Content-Type": contentType },
      });
      assertProblem(update, 415, "unsupported-media-type");
    }
  });

  it("rejects a body over 64 KB with 413", async () => {
    const res = await createOrder(call, { customerId: "x".repeat(70_000) });
    assertProblem(res, 413, "content-too-large");
  });
});

describe("POST /orders idempotency", () => {
  it("replays the original response for a retry with the same key and body", async () => {
    const customerId = uniqueCustomerId();
    const key = newKey();
    const first = await createOrder(call, { customerId }, { key });
    const retry = await createOrder(call, { customerId }, { key });

    assert.equal(retry.status, 201);
    assert.deepEqual(retry.body, first.body);
    assert.equal(retry.headers.get("idempotent-replayed"), "true");
    assert.equal(retry.headers.get("location"), first.headers.get("location"));

    const search = await call("GET", `/orders?customerId=${customerId}`, {
      token: TOKENS.read,
    });
    assert.equal(
      search.body.data.length,
      1,
      "the retry must not create a second order",
    );
  });

  it("treats bodies that differ only in key order as the same request", async () => {
    const customerId = uniqueCustomerId();
    const key = newKey();
    const placementDate = "2026-03-01T09:30:00Z";
    const first = await call("POST", "/orders", {
      token: TOKENS.write,
      headers: { "Idempotency-Key": key },
      body: `{"customerId":"${customerId}","placementDate":"${placementDate}"}`,
    });
    const retry = await call("POST", "/orders", {
      token: TOKENS.write,
      headers: { "Idempotency-Key": key },
      body: `{"placementDate":"${placementDate}","customerId":"${customerId}"}`,
    });
    assert.equal(retry.status, 201);
    assert.equal(retry.body.orderId, first.body.orderId);
  });

  it("returns 422 when a key is reused with a different body", async () => {
    const key = newKey();
    await createOrder(call, { customerId: uniqueCustomerId() }, { key });
    const res = await createOrder(
      call,
      { customerId: uniqueCustomerId() },
      { key },
    );
    assertProblem(res, 422, "idempotency-key-reused");
  });

  it("scopes keys per client: the same key from two clients creates two orders", async () => {
    const key = newKey();
    const body = { customerId: uniqueCustomerId() };
    const a = await createOrder(call, body, { key, token: TOKENS.write });
    const b = await createOrder(call, body, { key, token: TOKENS.write2 });
    assert.equal(a.status, 201);
    assert.equal(b.status, 201);
    assert.notEqual(a.body.orderId, b.body.orderId);
  });

  it("lets a client fix an invalid body and retry with the same key", async () => {
    const key = newKey();
    const bad = await createOrder(call, { customerId: "" }, { key });
    assertProblem(bad, 400, "validation-error");
    const good = await createOrder(
      call,
      { customerId: uniqueCustomerId() },
      { key },
    );
    assert.equal(good.status, 201);
  });
});

describe("GET /orders/{orderId}", () => {
  it("returns the order with an ETag", async () => {
    const created = await createOrder(call, { customerId: uniqueCustomerId() });
    const res = await call("GET", `/orders/${created.body.orderId}`, {
      token: TOKENS.read,
    });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, created.body);
    assert.equal(res.headers.get("etag"), created.headers.get("etag"));
  });

  it("returns 404 for an unknown or malformed ID", async () => {
    for (const id of [newKey(), "not-a-uuid"]) {
      assertProblem(
        await call("GET", `/orders/${id}`, { token: TOKENS.read }),
        404,
        "not-found",
      );
    }
  });
});

describe("PUT /orders/{orderId}/status", () => {
  async function newOrder() {
    const res = await createOrder(call, { customerId: uniqueCustomerId() });
    return { id: res.body.orderId, etag: res.headers.get("etag") };
  }
  const setStatus = (id, status, headers = {}) =>
    call("PUT", `/orders/${id}/status`, {
      token: TOKENS.write,
      body: { status },
      headers,
    });

  it("walks the happy path PENDING -> CONFIRMED -> SHIPPED -> DELIVERED", async () => {
    const { id } = await newOrder();
    for (const status of ["CONFIRMED", "SHIPPED", "DELIVERED"]) {
      const res = await setStatus(id, status);
      assert.equal(res.status, 200);
      assertOrder(res.body);
      assert.equal(res.body.status, status);
    }
  });

  it("changes the ETag on a real change and keeps it on a no-op", async () => {
    const { id, etag } = await newOrder();
    const confirmed = await setStatus(id, "CONFIRMED");
    assert.notEqual(confirmed.headers.get("etag"), etag);

    const again = await setStatus(id, "CONFIRMED");
    assert.equal(again.status, 200);
    assert.equal(again.headers.get("etag"), confirmed.headers.get("etag"));
  });

  it("rejects transitions outside the lifecycle with 409", async () => {
    const { id } = await newOrder();
    assertProblem(await setStatus(id, "DELIVERED"), 409, "invalid-transition");

    await setStatus(id, "CANCELLED");
    assertProblem(await setStatus(id, "CONFIRMED"), 409, "invalid-transition");
  });

  it("cannot cancel a shipped order", async () => {
    const { id } = await newOrder();
    await setStatus(id, "CONFIRMED");
    await setStatus(id, "SHIPPED");
    assertProblem(await setStatus(id, "CANCELLED"), 409, "invalid-transition");
  });

  it("honours If-Match: current ETag succeeds, stale ETag gets 412", async () => {
    const { id, etag } = await newOrder();
    const ok = await setStatus(id, "CONFIRMED", { "If-Match": etag });
    assert.equal(ok.status, 200);

    const stale = await setStatus(id, "CANCELLED", { "If-Match": etag });
    assertProblem(stale, 412, "precondition-failed");

    const check = await call("GET", `/orders/${id}`, { token: TOKENS.read });
    assert.equal(
      check.body.status,
      "CONFIRMED",
      "a failed precondition must not change the order",
    );
  });

  it("rejects an unknown status value with 400", async () => {
    const { id } = await newOrder();
    assertProblem(await setStatus(id, "LOST"), 400, "validation-error");
  });

  it("returns 404 for an unknown order", async () => {
    assertProblem(await setStatus(newKey(), "CONFIRMED"), 404, "not-found");
  });

  it("requires orders:write", async () => {
    const { id } = await newOrder();
    const res = await call("PUT", `/orders/${id}/status`, {
      token: TOKENS.read,
      body: { status: "CONFIRMED" },
    });
    assertProblem(res, 403, "insufficient-scope");
  });
});

describe("GET /orders (search)", () => {
  const search = (query) =>
    call("GET", `/orders?${new URLSearchParams(query)}`, {
      token: TOKENS.read,
    });

  it("filters by customer and sorts newest first", async () => {
    const customerId = uniqueCustomerId();
    await createOrder(call, {
      customerId,
      placementDate: "2026-01-01T10:00:00Z",
    });
    await createOrder(call, {
      customerId,
      placementDate: "2026-01-03T10:00:00Z",
    });
    await createOrder(call, {
      customerId,
      placementDate: "2026-01-02T10:00:00Z",
    });
    await createOrder(call, {
      customerId: uniqueCustomerId(),
      placementDate: "2026-01-02T10:00:00Z",
    });

    const res = await search({ customerId });
    assert.equal(res.status, 200);
    res.body.data.forEach(assertOrder);
    assert.deepEqual(
      res.body.data.map((o) => o.placementDate.slice(0, 10)),
      ["2026-01-03", "2026-01-02", "2026-01-01"],
    );
    assert.deepEqual(res.body.page, { limit: 20, nextCursor: null });
  });

  it("treats the date range as half-open [placedFrom, placedTo)", async () => {
    const customerId = uniqueCustomerId();
    for (const placementDate of [
      "2026-02-01T00:00:00Z",
      "2026-02-01T12:00:00Z",
      "2026-02-02T00:00:00Z",
    ]) {
      await createOrder(call, { customerId, placementDate });
    }
    const res = await search({
      customerId,
      placedFrom: "2026-02-01T00:00:00Z",
      placedTo: "2026-02-02T00:00:00Z",
    });
    assert.deepEqual(
      res.body.data.map((o) => Date.parse(o.placementDate)),
      [Date.parse("2026-02-01T12:00:00Z"), Date.parse("2026-02-01T00:00:00Z")],
    );
  });

  it("accepts offsets in the range and compares instants, not strings", async () => {
    const customerId = uniqueCustomerId();
    await createOrder(call, {
      customerId,
      placementDate: "2026-02-01T09:00:00Z",
    });
    // 10:00+02:00 is 08:00Z, so the order at 09:00Z is inside the range.
    const res = await search({
      customerId,
      placedFrom: "2026-02-01T10:00:00+02:00",
    });
    assert.equal(res.body.data.length, 1);
  });

  it("filters by status", async () => {
    const customerId = uniqueCustomerId();
    const a = await createOrder(call, { customerId });
    await createOrder(call, { customerId });
    await call("PUT", `/orders/${a.body.orderId}/status`, {
      token: TOKENS.write,
      body: { status: "CONFIRMED" },
    });

    const res = await search({ customerId, status: "CONFIRMED" });
    assert.deepEqual(
      res.body.data.map((o) => o.orderId),
      [a.body.orderId],
    );
  });

  it("paginates with a cursor, without gaps or duplicates", async () => {
    const customerId = uniqueCustomerId();
    const dates = [
      "2026-04-01",
      "2026-04-02",
      "2026-04-02",
      "2026-04-03",
      "2026-04-04",
    ];
    for (const day of dates) {
      await createOrder(call, {
        customerId,
        placementDate: `${day}T08:00:00Z`,
      });
    }

    const seen = [];
    let cursor;
    let pages = 0;
    do {
      const res = await search({
        customerId,
        limit: "2",
        ...(cursor && { cursor }),
      });
      assert.equal(res.status, 200);
      assert.ok(res.body.data.length <= 2);
      seen.push(...res.body.data);
      cursor = res.body.page.nextCursor;
      pages += 1;
    } while (cursor);

    assert.equal(pages, 3);
    assert.equal(seen.length, 5);
    assert.equal(new Set(seen.map((o) => o.orderId)).size, 5);
  });

  it("does not repeat orders when a new one arrives between pages", async () => {
    const customerId = uniqueCustomerId();
    for (const day of ["01", "02", "03"]) {
      await createOrder(call, {
        customerId,
        placementDate: `2026-05-${day}T08:00:00Z`,
      });
    }

    const first = await search({ customerId, limit: "2" });
    await createOrder(call, {
      customerId,
      placementDate: "2026-05-10T08:00:00Z",
    }); // newer: sorts before page 1
    const second = await search({
      customerId,
      limit: "2",
      cursor: first.body.page.nextCursor,
    });

    const ids = [...first.body.data, ...second.body.data].map((o) => o.orderId);
    assert.equal(new Set(ids).size, ids.length);
    assert.equal(second.body.data[0].placementDate.slice(0, 10), "2026-05-01");
  });

  it("rejects a cursor used with different filters", async () => {
    const customerId = uniqueCustomerId();
    for (let i = 0; i < 3; i += 1) {
      await createOrder(call, { customerId });
    }
    const first = await search({ customerId, limit: "1" });
    const res = await search({
      customerId: uniqueCustomerId(),
      limit: "1",
      cursor: first.body.page.nextCursor,
    });
    assertProblem(res, 400, "validation-error");
  });

  it("validates query parameters", async () => {
    const bad = [
      { placedFrom: "2026-02-02T00:00:00Z", placedTo: "2026-02-01T00:00:00Z" },
      { placedFrom: "2026-02-02" },
      { status: "LOST" },
      { limit: "0" },
      { limit: "101" },
      { cursor: "garbage" },
      { customerId: "has spaces" },
    ];
    for (const query of bad) {
      assertProblem(await search(query), 400, "validation-error");
    }
  });

  it("returns an empty page when nothing matches", async () => {
    const res = await search({ customerId: uniqueCustomerId() });
    assert.deepEqual(res.body, {
      data: [],
      page: { limit: 20, nextCursor: null },
    });
  });
});

describe("cross-cutting", () => {
  it("echoes X-Request-Id and puts it in problem.instance", async () => {
    const res = await call("GET", `/orders/${newKey()}`, {
      token: TOKENS.read,
      headers: { "X-Request-Id": "trace-123" },
    });
    assert.equal(res.headers.get("x-request-id"), "trace-123");
    assert.equal(res.body.instance, "trace-123");
  });

  it("generates an X-Request-Id when the client sends none", async () => {
    const res = await call("GET", "/orders", { token: TOKENS.read });
    assert.ok(res.headers.get("x-request-id"));
  });
});
