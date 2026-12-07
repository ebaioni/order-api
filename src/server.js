// Entry point: `npm start`. Configuration comes from environment variables only.

import { createServer } from "node:http";
import { createApp } from "./app.js";

const port = Number(process.env.PORT ?? 8080);

const app = createApp({
  seed: process.env.MOCK_SEED !== "false",
  latencyMs: Number(process.env.MOCK_LATENCY_MS ?? 0),
  corsOrigin: process.env.MOCK_CORS_ORIGIN ?? "*",
});

const server = createServer(app.handler);

server.listen(port, () => {
  console.log(
    `Order API mock listening on http://localhost:${port}/v1 (spec: http://localhost:${port}/openapi.yaml)`,
  );
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
