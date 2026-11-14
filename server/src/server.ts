import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildApp } from "./app.js";
import { openDb } from "./db.js";
import { DEFAULT_ORG_ID } from "./domain/constants.js";
import { migrate } from "./migrate.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT || 3001);
// Loopback by default: there is no authentication, so only expose it on a network deliberately.
const host = process.env.HOST || "127.0.0.1";
const corsOrigins = (process.env.CORS_ORIGIN || "").split(",").map((s) => s.trim()).filter(Boolean);
const staticDir = process.env.STATIC_DIR || path.resolve(here, "../../web/dist");

const db = openDb();
const applied = await migrate(db.pool);
// Until accounts exist, every request belongs to this one organisation.
await db.ensureOrganisation(DEFAULT_ORG_ID, "Default organisation");

const app = await buildApp({ db, corsOrigins, staticDir });
if (applied.length) app.log.info({ applied }, "database migrations applied");

const shutdown = async () => {
  await app.close();
  await db.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

await app.listen({ port, host });
