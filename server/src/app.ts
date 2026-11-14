import Fastify, { type FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import fastifyStatic from "@fastify/static";
import fs from "node:fs";
import { ZodError } from "zod";
import type { Store } from "./db.js";
import { APP_VERSION, SCHEMA_VERSION } from "./domain/constants.js";
import { DomainError } from "./domain/state.js";
import { backupRoutes } from "./routes/backup.js";
import { collectionRoutes } from "./routes/collections.js";
import { executionRoutes } from "./routes/executions.js";
import { storageRoutes } from "./routes/storage.js";

export interface AppOptions {
  store: Store;
  logger?: boolean;
  corsOrigins?: string[];
  staticDir?: string | null;
}

export async function buildApp({ store, logger = true, corsOrigins = [], staticDir = null }: AppOptions): Promise<FastifyInstance> {
  const app = Fastify({ logger, bodyLimit: 50 * 1024 * 1024 }); // 50MB: full-state backups and snapshots

  if (corsOrigins.length) {
    await app.register(cors, { origin: corsOrigins, methods: ["GET", "PUT", "POST", "PATCH", "DELETE"] });
  }

  app.setErrorHandler((err, request, reply) => {
    if (err instanceof DomainError) return reply.code(err.statusCode).send({ ok: false, error: err.message, details: err.details });
    if (err instanceof ZodError) return reply.code(400).send({ ok: false, error: err.issues[0]?.message || "Invalid request", issues: err.issues });
    const e = err as { statusCode?: number; message?: string };
    if (e.statusCode && e.statusCode < 500) return reply.code(e.statusCode).send({ ok: false, error: e.message });
    request.log.error(err);
    return reply.code(500).send({ ok: false, durable: false, tier: "none", error: "Internal server error" });
  });

  const health = async () => {
    store.db.prepare("SELECT 1").get();
    return {
      ok: true, app: "Impulse", appVersion: APP_VERSION, schemaVersion: SCHEMA_VERSION,
      env: process.env.APP_ENV || "local", build: process.env.BUILD_SHA || "dev",
    };
  };
  app.get("/api/health", health);
  // Unprefixed alias for container health checks and uptime monitors.
  app.get("/healthz", health);

  // Each plugin gets its own encapsulated scope so the storage key-guard hook stays local.
  await app.register(storageRoutes, { store });
  await app.register(backupRoutes, { store });
  await app.register(collectionRoutes, { store });
  await app.register(executionRoutes, { store });

  // Production: serve the built frontend from the same origin (no CORS needed).
  if (staticDir && fs.existsSync(staticDir)) {
    await app.register(fastifyStatic, { root: staticDir, wildcard: false });
    app.setNotFoundHandler((request, reply) => {
      if (request.method === "GET" && !request.url.startsWith("/api/")) return reply.sendFile("index.html");
      return reply.code(404).send({ ok: false, error: "Not found" });
    });
  }

  return app;
}
