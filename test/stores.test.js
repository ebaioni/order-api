// Unit tests for the in-memory building blocks, with injected clocks and IDs.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { createApp } from "../src/app.js";
import { SPEC_URL } from "../src/contract.js";
import { fingerprint } from "../src/fingerprint.js";
import { IdempotencyStore } from "../src/idempotencyStore.js";
import {
  OrderStore,
  TRANSITIONS,
  ifMatchSatisfied,
} from "../src/orderStore.js";
import { ProblemError } from "../src/problems.js";

const problemStatus = (fn) => {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof ProblemError);
    return err.status;
  }
  assert.fail("expected a ProblemError");
};

describe("OrderStore lifecycle", () => {
  const statuses = Object.keys(TRANSITIONS);

  // Exhaustive: every (from, to) pair either succeeds or is a 409, as the table says.
  for (const from of statuses) {
    for (const to of statuses) {
      it(`${from} -> ${to}`, () => {
        const store = new OrderStore();
        const order = store.create({
          customerId: "C1",
          placementDate: new Date(),
          status: from,
        });
        if (from === to || TRANSITIONS[from].includes(to)) {
          assert.equal(store.updateStatus(order.orderId, to).status, to);
        } else {
          assert.equal(
            problemStatus(() => store.updateStatus(order.orderId, to)),
            409,
          );
        }
      });
    }
  }

  it("bumps the version only on a real change", () => {
    const store = new OrderStore();
    const { orderId } = store.create({
      customerId: "C1",
      placementDate: new Date(),
    });
    assert.equal(store.updateStatus(orderId, "PENDING").version, 1);
    assert.equal(store.updateStatus(orderId, "CONFIRMED").version, 2);
  });

  it("returns copies, so callers cannot mutate stored orders", () => {
    const store = new OrderStore();
    const created = store.create({
      customerId: "C1",
      placementDate: new Date(),
    });
    created.status = "DELIVERED";
    assert.equal(store.get(created.orderId).status, "PENDING");
  });
});

describe("If-Match", () => {
  const order = { version: 3 };
  it("matches the current strong ETag, a list containing it, or *", () => {
    assert.ok(ifMatchSatisfied('"3"', order));
    assert.ok(ifMatchSatisfied('"1", "3"', order));
    assert.ok(ifMatchSatisfied("*", order));
  });
  it("does not match stale or weak ETags", () => {
    assert.ok(!ifMatchSatisfied('"2"', order));
    assert.ok(!ifMatchSatisfied('W/"3"', order));
    assert.ok(!ifMatchSatisfied("3", order));
  });
});

describe("IdempotencyStore", () => {
  it("goes new -> in flight (409) -> done (replay)", () => {
    const store = new IdempotencyStore();
    assert.equal(store.begin("c", "k", "fp"), null);
    assert.equal(
      problemStatus(() => store.begin("c", "k", "fp")),
      409,
    );
    store.complete("c", "k", { status: 201 });
    assert.deepEqual(store.begin("c", "k", "fp"), { status: 201 });
  });

  it("rejects a different fingerprint with 422", () => {
    const store = new IdempotencyStore();
    store.begin("c", "k", "fp1");
    store.complete("c", "k", { status: 201 });
    assert.equal(
      problemStatus(() => store.begin("c", "k", "fp2")),
      422,
    );
  });

  it("forgets released keys", () => {
    const store = new IdempotencyStore();
    store.begin("c", "k", "fp1");
    store.release("c", "k");
    assert.equal(store.begin("c", "k", "fp2"), null);
  });

  it("expires keys after the TTL and evicts them", () => {
    let now = 0;
    const store = new IdempotencyStore({ ttlMs: 1000, now: () => now });
    store.begin("c", "old", "fp");
    store.complete("c", "old", { status: 201 });
    now = 500;
    store.begin("c", "newer", "fp");
    now = 1000; // "old" has expired, "newer" has not
    assert.equal(
      store.begin("c", "old", "other-fp"),
      null,
      "an expired key can be reused for anything",
    );
    assert.equal(store.size, 2); // "newer" plus the re-registered "old"
  });
});

describe("fingerprint", () => {
  it("ignores key order at every level, but not values", () => {
    assert.equal(fingerprint({ a: 1, b: 2 }), fingerprint({ b: 2, a: 1 }));
    assert.equal(
      fingerprint({ b: 1, a: { d: 2, c: 3 } }),
      fingerprint({ a: { c: 3, d: 2 }, b: 1 }),
    );
    assert.notEqual(fingerprint({ a: 1 }), fingerprint({ a: 2 }));
  });
});

describe("request validation from openapi.yaml", () => {
  // inject() sends a request straight into Fastify, without opening a port.
  const { fastify } = createApp({
    logger: false,
    now: () => new Date("2026-12-04T12:00:00Z"),
  });
  after(() => fastify.close());

  const create = (placementDate) =>
    fastify.inject({
      method: "POST",
      url: "/v1/orders",
      headers: {
        authorization: "Bearer dev-storefront",
        "idempotency-key": randomUUID(),
      },
      payload: { customerId: "CUST-1", placementDate },
    });
  const search = (queryString) =>
    fastify.inject({
      method: "GET",
      url: `/v1/orders?${queryString}`,
      headers: { authorization: "Bearer dev-reporting" },
    });

  it("accepts RFC 3339 date-times with Z or an offset", async () => {
    const utc = await create("2026-12-04T09:30:00Z");
    assert.equal(utc.json().placementDate, "2026-12-04T09:30:00.000Z");

    const offset = await create("2026-12-04T11:30:00.5+02:00");
    assert.equal(offset.json().placementDate, "2026-12-04T09:30:00.500Z");

    const leapDay = await create("2024-02-29T00:00:00Z");
    assert.equal(leapDay.statusCode, 201);
  });

  it("rejects dates, missing offsets, and impossible values", async () => {
    for (const value of [
      "2026-12-04",
      "2026-12-04T09:30:00",
      "2026-02-30T00:00:00Z",
      "2026-12-04T24:00:00Z",
      "2026-12-04T23:59:60Z", // leap second: valid RFC 3339, but not storable
      "now",
      42,
    ]) {
      const res = await create(value);
      assert.equal(res.statusCode, 400, String(value));
      assert.equal(res.json().errors[0].field, "placementDate");
    }
  });

  it("reads limit as a number and takes its default and range from the contract", async () => {
    assert.equal((await search("limit=5")).json().page.limit, 5);
    assert.equal((await search("")).json().page.limit, 20);
    for (const queryString of [
      "limit=0",
      "limit=101",
      "limit=1.5",
      "limit=abc",
      "limit=",
    ]) {
      const res = await search(queryString);
      assert.equal(res.statusCode, 400, queryString);
      assert.equal(res.json().errors[0].field, "limit");
    }
  });

  it("follows the contract: changing a schema changes what is accepted", async () => {
    const folder = mkdtempSync(join(tmpdir(), "order-api-"));
    const copy = join(folder, "openapi.yaml");
    const original = readFileSync(SPEC_URL, "utf8");
    writeFileSync(copy, original.replace("maxLength: 64", "maxLength: 3"));
    const stricter = createApp({ logger: false, specUrl: pathToFileURL(copy) });
    try {
      const request = {
        method: "POST",
        url: "/v1/orders",
        headers: {
          authorization: "Bearer dev-storefront",
          "idempotency-key": randomUUID(),
        },
        payload: { customerId: "CUST-1001" },
      };
      assert.equal((await fastify.inject(request)).statusCode, 201);

      const res = await stricter.fastify.inject(request);
      assert.equal(res.statusCode, 400);
      assert.equal(res.json().errors[0].field, "customerId");
    } finally {
      await stricter.fastify.close();
      rmSync(folder, { recursive: true });
    }
  });
});
