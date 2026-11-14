// Phase 1: drop-in key-value adapter behind the frontend's window.storage bridge.
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Db } from "../db.js";
import { ALLOWED_STORAGE_KEYS } from "../domain/constants.js";

const KeyParams = z.object({ key: z.string().min(1).max(64) });
const DeleteQuery = z.object({ baseVersion: z.coerce.number().int().nonnegative().optional() });
const PutBody = z.object({
  // The version the client last read for this key (0 = it was missing). Omitted = overwrite.
  baseVersion: z.number().int().nonnegative().optional(),
  value: z.string().refine((val) => {
    try { JSON.parse(val); return true; } catch { return false; }
  }, "Payload value must be valid serialized JSON"),
});

export async function storageRoutes(app: FastifyInstance, { db }: { db: Db }) {
  // Reject unknown keys up front: the frontend only ever uses the 19 collections + 3 snapshot slots.
  app.addHook("preHandler", async (request, reply) => {
    const parsed = KeyParams.safeParse(request.params);
    if (!parsed.success || !ALLOWED_STORAGE_KEYS.has(parsed.data.key)) {
      return reply.code(400).send({ ok: false, durable: false, tier: "none", error: "Unknown storage key." });
    }
  });

  app.get<{ Params: { key: string } }>("/api/storage/:key", async (request, reply) => {
    const row = await db.getRaw(request.orgId, request.params.key);
    if (!row) return reply.code(404).send({ status: "missing", value: null });
    // Raw string on purpose: the frontend does its own JSON.parse and reports "corrupt" itself.
    return { value: row.value, updatedAt: row.updatedAt, version: row.version };
  });

  app.put<{ Params: { key: string } }>("/api/storage/:key", async (request, reply) => {
    const parsed = PutBody.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ ok: false, durable: false, tier: "none", error: parsed.error.issues[0]?.message || "Invalid JSON" });
    }
    // Stored verbatim (not re-serialized) so a "Rotational" legacy category or any other field
    // is persisted byte-for-byte as the UI sent it.
    const { updatedAt, version } = await db.putRaw(request.orgId, request.params.key, parsed.data.value, parsed.data.baseVersion);
    return { ok: true, durable: true, tier: "window-storage", updatedAt, version, error: null };
  });

  app.delete<{ Params: { key: string } }>("/api/storage/:key", async (request) => {
    await db.remove(request.orgId, request.params.key, DeleteQuery.parse(request.query).baseVersion);
    return { ok: true, error: null };
  });
}
