// Idempotency-Key bookkeeping for POST /orders, following the IETF httpapi
// Idempotency-Key draft:
//   unknown key                   -> caller proceeds (key marked in-flight)
//   known key, different body     -> 422
//   known key, still in flight    -> 409
//   known key, same body, done    -> replay the stored response
//
// Keys are scoped per client, so two clients can't collide on the same key.

import { problems } from "./problems.js";

export const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

export class IdempotencyStore {
  // `${clientId} ${key}` -> { fingerprint, response | null, expiresAt }
  #entries = new Map();
  #ttlMs;
  #now;

  constructor({ ttlMs = DEFAULT_TTL_MS, now = Date.now } = {}) {
    this.#ttlMs = ttlMs;
    this.#now = now;
  }

  /**
   * Returns the stored response to replay, or null if the caller should do the work
   * and then call complete() or release().
   */
  begin(clientId, key, fingerprint) {
    this.#evictExpired();
    const id = `${clientId} ${key}`;
    const entry = this.#entries.get(id);
    if (!entry) {
      this.#entries.set(id, {
        fingerprint,
        response: null,
        expiresAt: this.#now() + this.#ttlMs,
      });
      return null;
    }
    if (entry.fingerprint !== fingerprint) {
      throw problems.idempotencyKeyReused();
    }
    if (entry.response === null) {
      throw problems.idempotencyInFlight();
    }
    return entry.response;
  }

  /** Stores the response to replay for later retries with the same key. */
  complete(clientId, key, response) {
    const entry = this.#entries.get(`${clientId} ${key}`);
    if (entry) {
      entry.response = response;
    }
  }

  /**
   * Forgets a key whose request failed without creating anything (e.g. a validation
   * error), so the client can fix the body and retry with the same key.
   */
  release(clientId, key) {
    this.#entries.delete(`${clientId} ${key}`);
  }

  get size() {
    return this.#entries.size;
  }

  clear() {
    this.#entries.clear();
  }

  // Every entry has the same TTL and a Map iterates in insertion order, so the
  // oldest entries are always first. Drop from the front until one is still valid.
  #evictExpired() {
    const now = this.#now();
    for (const [id, entry] of this.#entries) {
      if (entry.expiresAt > now) {
        break;
      }
      this.#entries.delete(id);
    }
  }
}
