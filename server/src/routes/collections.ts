// Phase 3a: granular collection CRUD with mergeRecord semantics. Each write is a single database
// transaction (read array -> modify -> write), so concurrent requests can't interleave.
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Db, Store } from "../db.js";
import { ARRAY_COLLECTION_KEYS, OBJECT_COLLECTION_KEYS } from "../domain/constants.js";
import { mergeRecord, uid, withTimestamps, type Rec } from "../domain/records.js";
import { DomainError } from "../domain/state.js";
import { isPlainObject } from "../domain/validation.js";

// Training executions carry frozen snapshots and bidirectional load links; they may only be
// written through /api/executions, never the generic CRUD below.
const GUARDED = new Set(["trainingExecutions"]);

export function readArray(store: Store, key: string): Rec[] {
  const r = store.read(key);
  if (r.status === "missing") return [];
  if (r.status === "corrupt") throw new DomainError(409, `Stored "${key}" is corrupt.`);
  if (!Array.isArray(r.value)) throw new DomainError(409, `Stored "${key}" is not an array.`);
  return r.value as Rec[];
}
export function readObject(store: Store, key: string): Record<string, unknown> | null {
  const r = store.read(key);
  if (r.status === "missing") return null;
  if (r.status === "corrupt" || !isPlainObject(r.value)) throw new DomainError(409, `Stored "${key}" is corrupt.`);
  return r.value;
}

const Params = z.object({ collection: z.string(), id: z.string().min(1).optional() });
const RecordBody = z.record(z.string(), z.unknown());

function resolveCollection(params: unknown, { forWrite }: { forWrite: boolean }) {
  const p = Params.parse(params);
  const isArray = ARRAY_COLLECTION_KEYS.includes(p.collection);
  const isObject = OBJECT_COLLECTION_KEYS.includes(p.collection);
  if (!isArray && !isObject) throw new DomainError(404, `Unknown collection "${p.collection}".`);
  if (forWrite && GUARDED.has(p.collection)) throw new DomainError(409, `"${p.collection}" must be modified through /api/executions.`);
  return { ...p, kind: isArray ? ("array" as const) : ("object" as const) };
}

export async function collectionRoutes(app: FastifyInstance, { db }: { db: Db }) {
  app.get("/api/collections/:collection", async (request) => {
    const c = resolveCollection(request.params, { forWrite: false });
    return db.withOrg(request.orgId, (store) => (c.kind === "array" ? readArray(store, c.collection) : readObject(store, c.collection) ?? {}));
  });

  app.get("/api/collections/:collection/:id", async (request) => {
    const c = resolveCollection(request.params, { forWrite: false });
    return db.withOrg(request.orgId, (store) => {
      if (c.kind === "array") {
        const rec = readArray(store, c.collection).find((r) => r.id === c.id);
        if (!rec) throw new DomainError(404, "Record not found.");
        return rec;
      }
      const obj = readObject(store, c.collection) ?? {};
      if (!(c.id! in obj)) throw new DomainError(404, "Entry not found.");
      return obj[c.id!];
    });
  });

  // Create-or-merge. A body without an id is a new record.
  app.post("/api/collections/:collection", async (request, reply) => {
    const c = resolveCollection(request.params, { forWrite: true });
    if (c.kind !== "array") throw new DomainError(405, "Use PATCH /api/collections/:collection/:key for object collections.");
    const body = RecordBody.parse(request.body);
    const incoming: Rec = { ...body, id: typeof body.id === "string" && body.id ? body.id : uid() };
    const result = await db.withOrg(request.orgId, (store) => {
      const list = readArray(store, c.collection);
      const { record, isNew } = mergeRecord(list, incoming);
      store.write(c.collection, isNew ? [record, ...list] : list.map((r) => (r.id === record.id ? record : r)));
      return { record, isNew };
    });
    return reply.code(result.isNew ? 201 : 200).send(result.record);
  });

  // Partial-form merge onto an existing record (array collections) or one entry of an object
  // collection (e.g. testTypeOverrides[testTypeId] — merged, never replaced).
  app.patch("/api/collections/:collection/:id", async (request) => {
    const c = resolveCollection(request.params, { forWrite: true });
    const body = RecordBody.parse(request.body);
    return db.withOrg(request.orgId, (store) => {
      if (c.kind === "array") {
        const list = readArray(store, c.collection);
        if (!list.some((r) => r.id === c.id)) throw new DomainError(404, "Record not found.");
        const { record } = mergeRecord(list, { ...body, id: c.id });
        store.write(c.collection, list.map((r) => (r.id === c.id ? record : r)));
        return record;
      }
      const obj = { ...(readObject(store, c.collection) ?? {}) };
      const prev = obj[c.id!];
      obj[c.id!] = isPlainObject(prev) ? { ...prev, ...body } : body;
      store.write(c.collection, obj);
      return obj[c.id!];
    });
  });

  app.delete("/api/collections/:collection/:id", async (request) => {
    const c = resolveCollection(request.params, { forWrite: true });
    return db.withOrg(request.orgId, (store) => {
      if (c.kind === "object") {
        const obj = { ...(readObject(store, c.collection) ?? {}) };
        if (!(c.id! in obj)) throw new DomainError(404, "Entry not found.");
        delete obj[c.id!];
        store.write(c.collection, obj);
        return { ok: true };
      }
      const list = readArray(store, c.collection);
      const target = list.find((r) => r.id === c.id);
      if (!target) throw new DomainError(404, "Record not found.");
      store.write(c.collection, list.filter((r) => r.id !== c.id));
      // deleteLoadLogSafely: deleting a linked load clears the owning execution's forward link.
      let unlinkedExecutionId: string | null = null;
      if (c.collection === "logs" && typeof target.trainingExecutionId === "string") {
        unlinkedExecutionId = target.trainingExecutionId;
        const executions = readArray(store, "trainingExecutions");
        store.write("trainingExecutions", executions.map((e) => (e.id === unlinkedExecutionId ? withTimestamps({ ...e, linkedLoadLogId: null }, false) : e)));
      }
      return { ok: true, unlinkedExecutionId };
    });
  });
}
