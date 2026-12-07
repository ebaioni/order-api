// Small helpers over node:http, so handlers read as plain request -> response code.

import { randomUUID } from "node:crypto";
import { problems } from "./problems.js";

const MAX_BODY_BYTES = 64 * 1024;

export function sendJson(res, status, body, headers = {}) {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

export function sendEmpty(res, status, headers = {}) {
  res.writeHead(status, headers);
  res.end();
}

export function sendProblem(res, problem, requestId) {
  res.writeHead(problem.status, {
    "Content-Type": "application/problem+json",
    ...problem.headers,
  });
  res.end(JSON.stringify(problem.toJSON(requestId)));
}

/** Reads and parses a JSON object body. Anything else (wrong type, too big, bad JSON) is a 400. */
export async function readJsonBody(req) {
  const contentType = req.headers["content-type"] ?? "";
  if (!/^application\/json\s*(;|$)/i.test(contentType)) {
    throw problems.badRequest("Content-Type must be application/json");
  }

  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      throw problems.badRequest(
        `Request body must be at most ${MAX_BODY_BYTES} bytes`,
      );
    }
    chunks.push(chunk);
  }

  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw problems.badRequest("Request body is not valid JSON");
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw problems.badRequest("Request body must be a JSON object");
  }
  return body;
}

/** Uses the caller's X-Request-Id if it's reasonable, otherwise generates one. */
export function requestIdFrom(req) {
  const incoming = req.headers["x-request-id"];
  return typeof incoming === "string" && /^[\x21-\x7e]{1,128}$/.test(incoming)
    ? incoming
    : randomUUID();
}

// CORS: the front-end dev server (e.g. localhost:3000) calls the mock on another
// origin, so the browser needs these. "*" is safe here because auth uses an
// Authorization header, not cookies.
export function applyCors(res, origin) {
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader(
    "Access-Control-Expose-Headers",
    "ETag, Location, Idempotent-Replayed, X-Request-Id, Retry-After, WWW-Authenticate",
  );
}

export function sendPreflight(res, allowedMethods) {
  sendEmpty(res, 204, {
    "Access-Control-Allow-Methods": [...allowedMethods, "OPTIONS"].join(", "),
    "Access-Control-Allow-Headers":
      "Authorization, Content-Type, Idempotency-Key, If-Match, X-Request-Id",
    "Access-Control-Max-Age": "600",
  });
}
