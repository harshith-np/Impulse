import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildApp } from "./app.js";
import { openDb } from "./db.js";
import { createMailer } from "./mail.js";
import { migrate } from "./migrate.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT || 3001);
// Loopback by default; containers and hosted environments set HOST explicitly.
const host = process.env.HOST || "127.0.0.1";
const corsOrigins = (process.env.CORS_ORIGIN || "").split(",").map((s) => s.trim()).filter(Boolean);
const staticDir = process.env.STATIC_DIR || path.resolve(here, "../../web/dist");

const db = openDb();
const applied = await migrate(db.pool);
// PUBLIC_URL is the address users reach the app at; it goes into emailed links and decides
// whether the session cookie is HTTPS-only.
const publicUrl = (process.env.PUBLIC_URL || `http://localhost:${port}`).replace(/\/$/, "");
const mailer = createMailer({
  smtpUrl: process.env.SMTP_URL,
  from: process.env.MAIL_FROM || "Impulse <no-reply@impulse.localhost>",
  log: (msg) => console.log(msg),
});

const app = await buildApp({
  db, corsOrigins, staticDir, mailer, publicUrl,
  cookieSecure: publicUrl.startsWith("https://"),
  trustProxy: process.env.TRUST_PROXY === "true",
  // Attempts per minute per address on login, sign-up, reset and invitation routes.
  authRateLimitMax: Number(process.env.AUTH_RATE_LIMIT_MAX || 10),
});
if (applied.length) app.log.info({ applied }, "database migrations applied");

const shutdown = async () => {
  await app.close();
  await db.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

await app.listen({ port, host });
