// Request validation.
//
// The shape of a request (required fields, types, patterns, formats, enums,
// limits) is checked against openapi.yaml by contract.js. This file adds only
// what a schema cannot say: rules that depend on the current time or that
// compare two fields. Every problem found is collected, then one 400 lists
// them all, so a form can highlight every bad field at once.

import { contract } from "./contract.js";
import { problems } from "./problems.js";

export const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;

function throwIfAny(errors) {
  if (errors.length) {
    throw problems.validation(errors);
  }
}

/**
 * Turns a timestamp the contract accepted into a Date. Skips fields that are
 * absent or already reported. A leap second (23:59:60) is valid RFC 3339 but
 * JavaScript cannot represent it, so it is reported here.
 */
function toDate(field, value, errors) {
  if (value === undefined || errors.some((error) => error.field === field)) {
    return undefined;
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    errors.push({ field, message: "must be a time this service can store" });
    return undefined;
  }
  return date;
}

/** POST /orders headers -> the Idempotency-Key */
export function validateCreateOrderHeaders(headers) {
  throwIfAny(contract.createOrder.headers(headers));
  return headers["idempotency-key"];
}

/** POST /orders body -> { customerId, placementDate: Date } */
export function validateCreateOrder(body, now) {
  const errors = contract.createOrder.body(body);

  const placementDate = toDate("placementDate", body.placementDate, errors);
  if (placementDate?.getTime() > now.getTime() + MAX_FUTURE_SKEW_MS) {
    errors.push({
      field: "placementDate",
      message: "must not be more than 5 minutes in the future",
    });
  }

  throwIfAny(errors);
  return { customerId: body.customerId, placementDate: placementDate ?? now };
}

/** PUT /orders/{id}/status body -> status */
export function validateStatusUpdate(body) {
  throwIfAny(contract.updateOrderStatus.body(body));
  return body.status;
}

/** GET /orders query string -> { customerId?, placedFrom?, placedTo?, status?, limit, cursor? } */
export function validateSearchQuery(params) {
  const query = Object.fromEntries(params);
  // Also turns `limit` into a number and fills in its default from the contract.
  const errors = contract.searchOrders.query(query);

  const placedFrom = toDate("placedFrom", query.placedFrom, errors);
  const placedTo = toDate("placedTo", query.placedTo, errors);
  if (placedFrom && placedTo && placedFrom >= placedTo) {
    errors.push({
      field: "placedTo",
      message: "must be later than placedFrom",
    });
  }

  throwIfAny(errors);
  return {
    customerId: query.customerId,
    placedFrom,
    placedTo,
    status: query.status,
    limit: query.limit,
    cursor: query.cursor,
  };
}
