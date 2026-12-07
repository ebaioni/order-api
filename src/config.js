// Fixed development tokens. They are deliberately not secret: they exist only so
// the front-end can exercise the auth paths (401, 403, scopes, per-client
// idempotency) against the mock. A real OMS issues short-lived OAuth 2.0
// access tokens carrying the same scopes.

export const SCOPES = { READ: "orders:read", WRITE: "orders:write" };

export const DEV_TOKENS = {
  // Storefront web app: full access.
  "dev-storefront": {
    clientId: "storefront",
    scopes: [SCOPES.READ, SCOPES.WRITE],
  },
  // Marketplace ingestion: a second writer, to show idempotency keys are per client.
  "dev-marketplace": {
    clientId: "marketplace-ingest",
    scopes: [SCOPES.READ, SCOPES.WRITE],
  },
  // Reporting / customer-service screens: read only, to exercise 403.
  "dev-reporting": { clientId: "reporting", scopes: [SCOPES.READ] },
  // Always rejected as expired, to exercise token-refresh handling in the UI.
  "dev-expired": {
    clientId: "storefront",
    scopes: [SCOPES.READ, SCOPES.WRITE],
    expired: true,
  },
};
