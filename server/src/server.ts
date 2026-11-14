import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildApp } from "./app.js";
import { openStore } from "./db.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT || 3001);
// Loopback by default: there is no authentication, so only expose it on a network deliberately.
const host = process.env.HOST || "127.0.0.1";
const corsOrigins = (process.env.CORS_ORIGIN || "").split(",").map((s) => s.trim()).filter(Boolean);
const staticDir = process.env.STATIC_DIR || path.resolve(here, "../../web/dist");

const store = openStore();
const app = await buildApp({ store, corsOrigins, staticDir });

const shutdown = async () => {
  await app.close();
  store.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

await app.listen({ port, host });
