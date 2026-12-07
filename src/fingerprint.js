import { createHash } from "node:crypto";
import stableStringify from "fast-json-stable-stringify";

/**
 * SHA-256 of the value written as JSON with object keys sorted at every level,
 * so {"a":1,"b":2} and {"b":2,"a":1} give the same result. A stable identity
 * for a request body or a set of search filters.
 */
export function fingerprint(value) {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}
