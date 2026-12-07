// Keyset ("cursor") pagination over results sorted by compareOrders.
//
// The cursor records the sort key of the last item returned (placementDate,
// orderId), not an offset. New orders arriving between pages therefore don't
// shift results, so nothing is skipped or repeated. The cursor also carries a
// fingerprint of the filters, so it can't be reused with a different search.
// It is base64url so clients treat it as opaque.

import { problems } from "./problems.js";
import { compareOrders } from "./orderStore.js";

export function encodeCursor(order, filterKey) {
  const payload = { p: order.placementDate, i: order.orderId, f: filterKey };
  return Buffer.from(JSON.stringify(payload)).toString("base64url");
}

/** The cursor's payload, or undefined if the text is not a cursor of ours. */
function readCursor(cursor) {
  let payload;
  try {
    payload = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
  const isCursor =
    typeof payload?.p === "string" &&
    typeof payload?.i === "string" &&
    typeof payload?.f === "string";
  return isCursor ? payload : undefined;
}

export function decodeCursor(cursor, filterKey) {
  const payload = readCursor(cursor);
  if (!payload) {
    throw problems.validation([
      { field: "cursor", message: "is not a valid cursor" },
    ]);
  }
  if (payload.f !== filterKey) {
    throw problems.validation([
      { field: "cursor", message: "was issued for different search filters" },
    ]);
  }
  return { placementDate: payload.p, orderId: payload.i };
}

/** Returns one page of `sorted`, starting after the cursor position. */
export function paginate(sorted, { limit, after }) {
  const start = after
    ? sorted.findIndex((order) => compareOrders(order, after) > 0)
    : 0;
  if (start === -1) {
    return { items: [], hasMore: false };
  }
  const items = sorted.slice(start, start + limit);
  return { items, hasMore: start + limit < sorted.length };
}
