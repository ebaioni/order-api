// Entry point: `npm start`. Configuration comes from environment variables only.

import { createApp } from "./app.js";

const port = Number(process.env.PORT ?? 8080);

const { fastify } = createApp({
  seed: process.env.MOCK_SEED !== "false",
  latencyMs: Number(process.env.MOCK_LATENCY_MS ?? 0),
  corsOrigin: process.env.MOCK_CORS_ORIGIN ?? "*",
});

await fastify.listen({ port });
fastify.log.info(
  `Order API mock: http://localhost:${port}/v1 (try it in a browser: http://localhost:${port}/docs)`,
);

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => fastify.close().then(() => process.exit(0)));
}
