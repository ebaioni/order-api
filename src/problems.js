// RFC 9457 Problem Details. Every error the API returns is a ProblemError,
// thrown from wherever it is detected and rendered once in app.js.

const TYPE_BASE = "https://api.example.com/problems/";

export class ProblemError extends Error {
  constructor(status, type, title, { detail, errors, headers } = {}) {
    super(detail ?? title);
    this.status = status;
    this.type = TYPE_BASE + type;
    this.title = title;
    this.detail = detail;
    this.errors = errors;
    this.headers = headers ?? {};
  }

  toJSON(instance) {
    return {
      type: this.type,
      title: this.title,
      status: this.status,
      ...(this.detail && { detail: this.detail }),
      ...(instance && { instance }),
      ...(this.errors && { errors: this.errors }),
    };
  }
}

const REALM = 'Bearer realm="orders"';

export const problems = {
  validation: (errors, detail) =>
    new ProblemError(400, "validation-error", "Request validation failed", {
      errors,
      detail,
    }),

  badRequest: (detail) =>
    new ProblemError(400, "validation-error", "Request validation failed", {
      detail,
    }),

  // `detail` is also sent inside a quoted header value, so it must not
  // contain a double quote or a backslash (RFC 6750).
  unauthorized: (detail, error) =>
    new ProblemError(401, "unauthorized", "Authentication required", {
      detail,
      headers: {
        "WWW-Authenticate": error
          ? `${REALM}, error="${error}", error_description="${detail}"`
          : REALM,
      },
    }),

  forbidden: (scope) =>
    new ProblemError(403, "insufficient-scope", "Insufficient scope", {
      detail: `This operation requires scope ${scope}.`,
      headers: {
        "WWW-Authenticate": `${REALM}, error="insufficient_scope", scope="${scope}"`,
      },
    }),

  orderNotFound: () => new ProblemError(404, "not-found", "Order not found"),

  routeNotFound: () => new ProblemError(404, "not-found", "Resource not found"),

  methodNotAllowed: (allowed) =>
    new ProblemError(405, "method-not-allowed", "Method not allowed", {
      headers: { Allow: allowed.join(", ") },
    }),

  invalidTransition: (from, to) =>
    new ProblemError(409, "invalid-transition", "Invalid status transition", {
      detail: `Cannot change status from ${from} to ${to}.`,
    }),

  idempotencyInFlight: () =>
    new ProblemError(
      409,
      "idempotency-in-flight",
      "Request with this Idempotency-Key is in progress",
      {
        detail: "Retry after the original request completes.",
        headers: { "Retry-After": "1" },
      },
    ),

  idempotencyKeyReused: () =>
    new ProblemError(
      422,
      "idempotency-key-reused",
      "Idempotency-Key reused with a different request body",
      {
        detail: "Use a new Idempotency-Key for a different order.",
      },
    ),

  contentTooLarge: (maxBytes) =>
    new ProblemError(413, "content-too-large", "Request body too large", {
      detail: `Request body must be at most ${maxBytes} bytes.`,
    }),

  unsupportedMediaType: () =>
    new ProblemError(415, "unsupported-media-type", "Unsupported media type", {
      detail: "Content-Type must be application/json.",
    }),

  preconditionFailed: () =>
    new ProblemError(
      412,
      "precondition-failed",
      "Order was modified by another request",
      {
        detail: "Re-read the order and retry with its current ETag.",
      },
    ),

  internal: () => new ProblemError(500, "internal", "Internal server error"),
};
