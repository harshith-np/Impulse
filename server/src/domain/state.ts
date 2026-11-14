// Full-state read/write over kv_store, plus the 3-slot Recovery Snapshot engine — server-side
// equivalents of App.jsx's buildFullBackupPayload / createRecoverySnapshot / applyBackupPayloadToPrimaryState.
import type { Store } from "../db.js";
import {
  APP_VERSION, ARRAY_COLLECTION_KEYS, BACKUP_COLLECTION_KEYS, OBJECT_COLLECTION_KEYS,
  RECOVERY_SNAPSHOT_SLOTS, REQUIRED_BACKUP_ARRAYS, SCHEMA_VERSION, type SnapshotSlot,
} from "./constants.js";
import { isPlainObject, migrateToCurrentSchema, validateBackupPayload, type Payload } from "./validation.js";

export class DomainError extends Error {
  constructor(public statusCode: number, message: string, public details?: unknown) { super(message); }
}

export function findCorruptKeys(store: Store): string[] {
  return BACKUP_COLLECTION_KEYS.filter((k) => store.read(k).status === "corrupt");
}

// Current primary state as a backup payload. A missing required array becomes [] (the
// frontend's own in-memory default); a missing optional key is omitted, which validates and
// restores to that collection's default — identical to how the UI treats it.
export function readCurrentState(store: Store): Payload {
  const payload: Payload = { schemaVersion: SCHEMA_VERSION, appVersion: APP_VERSION, exportedAt: new Date().toISOString(), app: "Impulse" };
  const corrupt: string[] = [];
  for (const key of BACKUP_COLLECTION_KEYS) {
    const r = store.read(key);
    if (r.status === "ok") payload[key] = r.value;
    else if (r.status === "corrupt") corrupt.push(key);
    else if ((REQUIRED_BACKUP_ARRAYS as readonly string[]).includes(key)) payload[key] = [];
  }
  if (corrupt.length) throw new DomainError(409, `Stored data is corrupt for: ${corrupt.join(", ")}.`, { corruptKeys: corrupt });
  return payload;
}

// Full-state replacement (never a merge): every collection resolves to the payload's value or
// its canonical default. monitoringSettings is DELETED when absent so the UI applies its own
// DEFAULT_MONITORING_SETTINGS on load rather than the server duplicating that constant.
// Callers must run this inside store.tx so the whole replacement is atomic.
export function applyPayloadToPrimaryState(store: Store, payload: Payload): void {
  for (const key of ARRAY_COLLECTION_KEYS) store.write(key, Array.isArray(payload[key]) ? payload[key] : []);
  for (const key of OBJECT_COLLECTION_KEYS) {
    if (isPlainObject(payload[key])) store.write(key, payload[key]);
    else if (key === "monitoringSettings") store.remove(key);
    else store.write(key, {});
  }
}

export function summarizeSnapshotPayload(payload: Payload) {
  const count = (k: string) => (Array.isArray(payload[k]) ? (payload[k] as unknown[]).length : 0);
  return {
    timestamp: (payload.exportedAt as string) || null,
    schemaVersion: payload.schemaVersion,
    appVersion: payload.appVersion,
    counts: { athletes: count("athletes"), programs: count("programs"), testResults: count("testResults"), trainingExecutions: count("trainingExecutions") },
    approxSize: JSON.stringify(payload).length,
  };
}

export type SlotInfo =
  | { slotKey: SnapshotSlot; status: "missing" }
  | { slotKey: SnapshotSlot; status: "corrupt"; error: string }
  | ({ slotKey: SnapshotSlot; status: "valid" } & ReturnType<typeof summarizeSnapshotPayload>);

export function listRecoverySnapshots(store: Store): SlotInfo[] {
  return RECOVERY_SNAPSHOT_SLOTS.map((slotKey): SlotInfo => {
    const r = store.read(slotKey);
    if (r.status === "missing") return { slotKey, status: "missing" };
    if (r.status === "corrupt") return { slotKey, status: "corrupt", error: r.error };
    const v = validateBackupPayload(r.value);
    if (!v.valid) return { slotKey, status: "corrupt", error: v.errors[0] };
    return { slotKey, status: "valid", ...summarizeSnapshotPayload(r.value as Payload) };
  });
}

// Validates first; targets the first missing/corrupt slot (healing it), else overwrites the
// oldest valid slot by exportedAt. Only that one slot is written.
export function createRecoverySnapshot(store: Store, payload: Payload = readCurrentState(store)) {
  const v = validateBackupPayload(payload);
  if (!v.valid) throw new DomainError(422, `Current state failed validation, snapshot skipped: ${v.errors[0]}`);
  const slots = listRecoverySnapshots(store);
  let target: SlotInfo | undefined = slots.find((s) => s.status !== "valid");
  if (!target) {
    target = [...slots].sort((a, b) => {
      const at = (a.status === "valid" && a.timestamp) || "", bt = (b.status === "valid" && b.timestamp) || "";
      return at < bt ? -1 : 1;
    })[0];
  }
  store.write(target.slotKey, payload);
  return { ok: true as const, slotKey: target.slotKey, ...summarizeSnapshotPayload(payload) };
}

export function prepareRecoverySnapshot(store: Store, slotKey: SnapshotSlot): { payload: Payload; fromVersion: number | "pre-v4" } {
  const r = store.read(slotKey);
  if (r.status === "missing") throw new DomainError(404, "Snapshot not found.");
  if (r.status === "corrupt") throw new DomainError(422, "Snapshot data is corrupted and cannot be read.");
  const v = validateBackupPayload(r.value);
  if (!v.valid) throw new DomainError(422, `Snapshot failed validation: ${v.errors[0]}`);
  const m = migrateToCurrentSchema(r.value as Payload);
  if (m.rejected) throw new DomainError(422, `Snapshot was created by a newer version of Impulse (schema v${m.fromVersion}, this server supports up to v${SCHEMA_VERSION}) and cannot safely be restored.`);
  if (!validateBackupPayload(m.migrated).valid) throw new DomainError(422, "Snapshot failed validation after migration.");
  return { payload: m.migrated, fromVersion: m.fromVersion };
}
