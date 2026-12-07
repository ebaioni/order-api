import { problems } from "./problems.js";

// RFC 6750 bearer token syntax: "Bearer" then a b64token.
const BEARER = /^Bearer +([A-Za-z0-9\-._~+/]+=*)$/i;

/**
 * Returns authenticate(req, requiredScope) -> principal { clientId, scopes }.
 * Throws 401 if there is no token or it is malformed, unknown or expired.
 * Throws 403 if the token is valid but lacks the scope.
 */
export function createAuthenticator(tokens) {
  // A Map, not a plain object: a token like "constructor" must not match Object.prototype.
  const known = new Map(Object.entries(tokens));

  return function authenticate(req, requiredScope) {
    const header = req.headers.authorization;
    if (!header) {
      throw problems.unauthorized("Missing bearer token");
    }

    const match = BEARER.exec(header);
    if (!match) {
      throw problems.unauthorized(
        "The Authorization header must use the Bearer scheme",
        "invalid_request",
      );
    }

    const principal = known.get(match[1]);
    if (!principal) {
      throw problems.unauthorized(
        "The access token is invalid",
        "invalid_token",
      );
    }
    if (principal.expired) {
      throw problems.unauthorized(
        "The access token has expired",
        "invalid_token",
      );
    }
    if (!principal.scopes.includes(requiredScope)) {
      throw problems.forbidden(requiredScope);
    }

    return principal;
  };
}
