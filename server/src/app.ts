import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import fs from "node:fs";
import { ZodError } from "zod";
import { createAccounts, type SessionContext } from "./accounts.js";
import type { Db } from "./db.js";
import { APP_VERSION, SCHEMA_VERSION } from "./domain/constants.js";
import { DomainError } from "./domain/state.js";
import type { Mailer } from "./mail.js";
import { SESSION_COOKIE, authRoutes } from "./routes/auth.js";
import { backupRoutes } from "./routes/backup.js";
import { collectionRoutes } from "./routes/collections.js";
import { executionRoutes } from "./routes/executions.js";
import { orgRoutes } from "./routes/org.js";
import { storageRoutes } from "./routes/storage.js";

declare module "fastify" {
  interface FastifyRequest {
    session: SessionContext | null;
    // The organisation a data route acts on. Set only by the guard below, from the session.
    orgId: string;
  }
}

export interface AppOptions {
  db: Db;
  mailer?: Mailer;
  publicUrl?: string;
  cookieSecure?: boolean;
  trustProxy?: boolean;
  authRateLimitMax?: number;
  logger?: boolean;
  corsOrigins?: string[];
  staticDir?: string | null;
  // TEST ONLY: supplies the session directly instead of reading the cookie.
  sessionOverride?: (request: FastifyRequest) => SessionContext | null;
}

// Routes only an owner may call, beyond the "viewers cannot write" rule.
const OWNER_ONLY: { method: string; pattern: RegExp; audit?: string }[] = [
  { method: "POST", pattern: /^\/api\/backup\/import$/, audit: "backup_imported" },
  { method: "POST", pattern: /^\/api\/snapshots\/[0-2]\/restore$/, audit: "snapshot_restored" },
  { method: "DELETE", pattern: /^\/api\/snapshots\/[0-2]$/ },
];

export async function buildApp(options: AppOptions): Promise<FastifyInstance> {
  const {
    db, logger = true, corsOrigins = [], staticDir = null, publicUrl = "http://localhost:3001",
    cookieSecure = false, trustProxy = false, authRateLimitMax = 10, sessionOverride,
    mailer = { async send() {} },
  } = options;
  const accounts = createAccounts(db.pool);
  const app = Fastify({ logger, trustProxy, bodyLimit: 50 * 1024 * 1024 }); // 50MB: full-state backups and snapshots

  await app.register(cookie);
  await app.register(rateLimit, { global: false });
  // The content-security policy lists exactly the third parties App.jsx loads at runtime:
  // jsPDF from cdnjs, Google Fonts, and embedded YouTube / Vimeo / Google Drive video.
  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "https://cdnjs.cloudflare.com"],
        styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
        fontSrc: ["'self'", "https://fonts.gstatic.com", "data:"],
        imgSrc: ["'self'", "data:", "blob:", "https:"],
        mediaSrc: ["'self'", "blob:", "https:"],
        frameSrc: ["https://www.youtube.com", "https://player.vimeo.com", "https://drive.google.com"],
        connectSrc: ["'self'"],
        workerSrc: ["'self'", "blob:"],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
        upgradeInsecureRequests: null,
      },
    },
  });
  if (corsOrigins.length) {
    await app.register(cors, { origin: corsOrigins, credentials: true, methods: ["GET", "PUT", "POST", "PATCH", "DELETE"] });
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

  // ---- The one place that decides who a request is and what it may touch ----
  app.decorateRequest("session", null);
  app.decorateRequest("orgId", "");
  app.addHook("onRequest", async (request, reply) => {
    const path = request.url.split("?")[0];
    if (!path.startsWith("/api/") || path === "/api/health") return;
    const method = request.method;
    const isWrite = method !== "GET" && method !== "HEAD" && method !== "OPTIONS";

    // Cross-site request forgery: a browser always sends Origin on cross-origin writes. Refuse
    // any write whose Origin is neither this host nor an explicitly allowed origin.
    const origin = request.headers.origin;
    if (isWrite && origin) {
      let originHost = "";
      try { originHost = new URL(origin).host; } catch { /* malformed: treated as foreign */ }
      if (originHost !== request.headers.host && !corsOrigins.includes(origin)) {
        return reply.code(403).send({ ok: false, error: "Cross-origin request refused." });
      }
    }

    if (sessionOverride) request.session = sessionOverride(request);
    else {
      const token = request.cookies[SESSION_COOKIE];
      request.session = token ? await accounts.getSession(token) : null;
    }
    if (path.startsWith("/api/auth/")) return; // public; handlers check the session themselves

    const session = request.session;
    if (!session) return reply.code(401).send({ ok: false, code: "unauthenticated", error: "Not signed in." });
    if (path === "/api/org" || path.startsWith("/api/org/")) return; // role checks live in the routes

    // Data routes from here on.
    if (!session.orgId || !session.role) return reply.code(403).send({ ok: false, code: "no_organisation", error: "You do not belong to an organisation yet." });
    if (isWrite && session.role === "viewer") return reply.code(403).send({ ok: false, code: "read_only", error: "Your role is read-only." });
    if (session.role !== "owner" && OWNER_ONLY.some((r) => r.method === method && r.pattern.test(path))) {
      return reply.code(403).send({ ok: false, code: "owner_only", error: "Only an owner can do this." });
    }
    request.orgId = session.orgId;
  });

  app.addHook("onResponse", async (request, reply) => {
    if (reply.statusCode >= 300 || !request.session) return;
    const path = request.url.split("?")[0];
    const rule = OWNER_ONLY.find((r) => r.audit && r.method === request.method && r.pattern.test(path));
    if (rule) await accounts.audit(request.session.orgId, request.session.userId, rule.audit!).catch((err) => request.log.error(err));
  });

  // Each plugin gets its own encapsulated scope so the storage key-guard hook stays local.
  await app.register(authRoutes, { accounts, mailer, publicUrl, cookieSecure, rateLimitMax: authRateLimitMax });
  await app.register(orgRoutes, { accounts, mailer, publicUrl });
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
