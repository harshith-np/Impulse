import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import cors from "@fastify/cors";
import fastifyStatic from "@fastify/static";
import fs from "node:fs";
import { ZodError } from "zod";
import type { Db } from "./db.js";
import { APP_VERSION, DEFAULT_ORG_ID, SCHEMA_VERSION } from "./domain/constants.js";
import { DomainError } from "./domain/state.js";
import { backupRoutes } from "./routes/backup.js";
import { collectionRoutes } from "./routes/collections.js";
import { executionRoutes } from "./routes/executions.js";
import { storageRoutes } from "./routes/storage.js";

declare module "fastify" {
  interface FastifyRequest { orgId: string }
}

export interface AppOptions {
  db: Db;
  // Which organisation a request acts on. Defaults to the single default organisation;
  // replaced by the session's organisation once accounts exist.
  resolveOrg?: (request: FastifyRequest) => string | Promise<string>;
  logger?: boolean;
  corsOrigins?: string[];
  staticDir?: string | null;
}

export async function buildApp({ db, resolveOrg = () => DEFAULT_ORG_ID, logger = true, corsOrigins = [], staticDir = null }: AppOptions): Promise<FastifyInstance> {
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
    await db.ping();
    return {
      ok: true, app: "Impulse", appVersion: APP_VERSION, schemaVersion: SCHEMA_VERSION,
      env: process.env.APP_ENV || "local", build: process.env.BUILD_SHA || "dev",
    };
  };
  app.get("/api/health", health);
  // Unprefixed alias for container health checks and uptime monitors.
  app.get("/healthz", health);

  // Every data route is scoped to exactly one organisation, decided here and nowhere else.
  app.decorateRequest("orgId", "");
  app.addHook("onRequest", async (request) => {
    if (request.url.startsWith("/api/")) request.orgId = await resolveOrg(request);
  });

  // Each plugin gets its own encapsulated scope so the storage key-guard hook stays local.
  await app.register(storageRoutes, { db });
  await app.register(backupRoutes, { db });
  await app.register(collectionRoutes, { db });
  await app.register(executionRoutes, { db });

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
