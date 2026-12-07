// Request rules that a schema cannot express.
//
// By the time these run, Fastify has already checked the request against
// openapi.yaml (required fields, types, patterns, formats, enums, limits).
// What is left depends on the current time or compares two fields.

import { problems } from "./problems.js";

export const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;

function throwIfAny(errors) {
  if (errors.length) {
    throw problems.validation(errors);
  }
}

/**
 * Turns a timestamp the contract accepted into a Date. A leap second
 * (23:59:60) is valid RFC 3339 but JavaScript cannot represent it, so it is
 * reported here.
 */
function toDate(field, value, errors) {
  if (value === undefined) {
    return undefined;
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    errors.push({ field, message: "must be a time this service can store" });
    return undefined;
  }
  return date;
}

/** POST /orders body -> { customerId, placementDate: Date } */
export function validateCreateOrder(body, now) {
  const errors = [];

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

/** GET /orders query -> { customerId?, placedFrom?, placedTo?, status?, limit, cursor? } */
export function validateSearchQuery(query) {
  const errors = [];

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
