// Phase 2: full-state export/import and the 3-slot Recovery Snapshot engine.
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Db, Store } from "../db.js";
import { RECOVERY_SNAPSHOT_SLOTS } from "../domain/constants.js";
import {
  DomainError, applyPayloadToPrimaryState, createRecoverySnapshot, findCorruptKeys,
  listRecoverySnapshots, prepareRecoverySnapshot, readCurrentState,
} from "../domain/state.js";
import { prepareIncomingPayload } from "../domain/validation.js";

const SlotParams = z.object({ slot: z.enum(["0", "1", "2"]) });
const ImportQuery = z.object({ allowCorruptOverwrite: z.enum(["true", "false"]).optional() });

// Takes a pre-change snapshot of current state; with allowCorruptOverwrite the snapshot is
// skipped ONLY when current state is genuinely corrupt (there is nothing valid to protect) —
// the server-side analogue of the UI's "Start Fresh from corruption" path.
function snapshotBeforeReplace(store: Store, allowCorruptOverwrite: boolean) {
  const corrupt = findCorruptKeys(store);
  if (corrupt.length) {
    if (!allowCorruptOverwrite) {
      throw new DomainError(409, `Current data is corrupt (${corrupt.join(", ")}), so no recovery snapshot can be taken. Retry with ?allowCorruptOverwrite=true to replace it anyway.`, { corruptKeys: corrupt });
    }
    return null;
  }
  return createRecoverySnapshot(store);
}

export async function backupRoutes(app: FastifyInstance, { db }: { db: Db }) {
  app.get("/api/backup/export", async (request, reply) => {
    const payload = await db.withOrg(request.orgId, readCurrentState);
    const stamp = String(payload.exportedAt).slice(0, 10);
    reply.header("Content-Disposition", `attachment; filename="impulse-backup-${stamp}.json"`);
    return payload;
  });

  app.post("/api/backup/import", async (request, reply) => {
    const query = ImportQuery.parse(request.query);
    const prepared = prepareIncomingPayload(request.body);
    if (!prepared.ok) return reply.code(422).send({ ok: false, error: prepared.error, errors: prepared.errors });
    // Snapshot + full replacement in ONE transaction: if anything throws, neither the snapshot
    // slot nor any primary collection changes — never a hybrid dataset.
    const snapshot = await db.withOrg(request.orgId, (store) => {
      const snap = snapshotBeforeReplace(store, query.allowCorruptOverwrite === "true");
      applyPayloadToPrimaryState(store, prepared.payload);
      return snap;
    });
    return { ok: true, fromVersion: prepared.fromVersion, preImportSnapshot: snapshot, reloadRequired: true };
  });

  app.get("/api/snapshots", async (request) => ({ slots: await db.withOrg(request.orgId, listRecoverySnapshots) }));

  app.post("/api/snapshots", async (request, reply) => {
    const result = await db.withOrg(request.orgId, (store) => createRecoverySnapshot(store));
    return reply.code(201).send(result);
  });

  app.get<{ Params: { slot: string } }>("/api/snapshots/:slot", async (request) => {
    const { slot } = SlotParams.parse(request.params);
    return db.withOrg(request.orgId, (store) => prepareRecoverySnapshot(store, RECOVERY_SNAPSHOT_SLOTS[Number(slot)]));
  });

  app.delete<{ Params: { slot: string } }>("/api/snapshots/:slot", async (request) => {
    const { slot } = SlotParams.parse(request.params);
    await db.remove(request.orgId, RECOVERY_SNAPSHOT_SLOTS[Number(slot)]);
    return { ok: true };
  });

  app.post<{ Params: { slot: string } }>("/api/snapshots/:slot/restore", async (request) => {
    const { slot } = SlotParams.parse(request.params);
    const query = ImportQuery.parse(request.query);
    const slotKey = RECOVERY_SNAPSHOT_SLOTS[Number(slot)];
    return db.withOrg(request.orgId, (store) => {
      // Read the chosen slot into memory BEFORE snapshotting current state — the pre-restore
      // snapshot may legitimately rotate into this very slot.
      const { payload, fromVersion } = prepareRecoverySnapshot(store, slotKey);
      const preRestoreSnapshot = snapshotBeforeReplace(store, query.allowCorruptOverwrite === "true");
      applyPayloadToPrimaryState(store, payload);
      return { ok: true, restoredFrom: slotKey, fromVersion, preRestoreSnapshot, reloadRequired: true };
    });
  });
}
