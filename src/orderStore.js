// In-memory order repository plus the order lifecycle rules.
//
// Node runs JavaScript on a single thread, so each method runs to completion
// without another request interleaving. That makes check-then-write steps
// (e.g. compare the ETag, then update) atomic without locks. A real
// implementation needs the database to give the same guarantee, for example
// with a conditional UPDATE ... WHERE version = ?.

import { randomUUID } from "node:crypto";
import { problems } from "./problems.js";

/** Allowed status changes. DELIVERED and CANCELLED are terminal. */
export const TRANSITIONS = {
  PENDING: ["CONFIRMED", "CANCELLED"],
  CONFIRMED: ["SHIPPED", "CANCELLED"],
  SHIPPED: ["DELIVERED"],
  DELIVERED: [],
  CANCELLED: [],
};

export const etagOf = (order) => `"${order.version}"`;

/**
 * If-Match uses strong comparison (RFC 9110): "*" matches any existing order,
 * otherwise one of the listed ETags must equal the current one. Weak ETags (W/"1") never match.
 */
export function ifMatchSatisfied(header, order) {
  return header
    .split(",")
    .map((tag) => tag.trim())
    .some((tag) => tag === "*" || tag === etagOf(order));
}

/** Sort order for search results: newest placementDate first, orderId breaks ties. */
export function compareOrders(a, b) {
  if (a.placementDate !== b.placementDate) {
    return a.placementDate < b.placementDate ? 1 : -1;
  }
  if (a.orderId === b.orderId) {
    return 0;
  }
  return a.orderId < b.orderId ? -1 : 1;
}

/** The public shape: the internal version number is exposed only via ETag. */
export const toOrderResource = ({
  orderId,
  customerId,
  placementDate,
  status,
}) => ({
  orderId,
  customerId,
  placementDate,
  status,
});

export class OrderStore {
  #orders = new Map();
  #newId;

  constructor({ newId = randomUUID } = {}) {
    this.#newId = newId;
  }

  /** status is only set by seed data. The API always creates PENDING orders. */
  create({ customerId, placementDate, status = "PENDING" }) {
    const order = {
      orderId: this.#newId(),
      customerId,
      // Stored as a UTC ISO string: one canonical format, and it sorts correctly as a string.
      placementDate: placementDate.toISOString(),
      status,
      version: 1,
    };
    this.#orders.set(order.orderId, order);
    return { ...order };
  }

  get(orderId) {
    const order = this.#orders.get(orderId);
    return order && { ...order };
  }

  /**
   * Checks in this order: exists (404), If-Match (412), transition allowed (409).
   * Setting the current status again is a no-op that keeps the version.
   */
  updateStatus(orderId, nextStatus, { ifMatch } = {}) {
    const order = this.#orders.get(orderId);
    if (!order) {
      throw problems.orderNotFound();
    }
    if (ifMatch !== undefined && !ifMatchSatisfied(ifMatch, order)) {
      throw problems.preconditionFailed();
    }
    if (order.status === nextStatus) {
      return { ...order };
    }
    if (!TRANSITIONS[order.status].includes(nextStatus)) {
      throw problems.invalidTransition(order.status, nextStatus);
    }
    order.status = nextStatus;
    order.version += 1;
    return { ...order };
  }

  /** All orders matching the filters, sorted. placedFrom is inclusive, placedTo exclusive. */
  search({ customerId, placedFrom, placedTo, status } = {}) {
    const from = placedFrom?.toISOString();
    const to = placedTo?.toISOString();
    const results = [];
    for (const order of this.#orders.values()) {
      if (customerId !== undefined && order.customerId !== customerId) {
        continue;
      }
      if (status !== undefined && order.status !== status) {
        continue;
      }
      if (from !== undefined && order.placementDate < from) {
        continue;
      }
      if (to !== undefined && order.placementDate >= to) {
        continue;
      }
      results.push({ ...order });
    }
    return results.sort(compareOrders);
  }

  clear() {
    this.#orders.clear();
  }
}
