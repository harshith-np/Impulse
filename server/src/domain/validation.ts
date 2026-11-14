// Exact ports of App.jsx's validateBackupPayload / migrateToCurrentSchema. These must stay
// behaviorally identical to the frontend so a payload accepted by one is accepted by the other.
import { OPTIONAL_BACKUP_ARRAYS, OPTIONAL_BACKUP_OBJECTS, REQUIRED_BACKUP_ARRAYS, SCHEMA_VERSION } from "./constants.js";

export type Payload = Record<string, unknown>;

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

export function validateBackupPayload(data: unknown): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!isPlainObject(data)) {
    return { valid: false, errors: ["File is not a valid Impulse backup (expected a JSON object)."] };
  }
  for (const key of REQUIRED_BACKUP_ARRAYS) {
    if (!Array.isArray(data[key])) errors.push(`Missing or invalid required field: "${key}" (expected an array).`);
  }
  for (const key of OPTIONAL_BACKUP_ARRAYS) {
    if (data[key] !== undefined && !Array.isArray(data[key])) errors.push(`"${key}" is present but is not an array.`);
  }
  for (const key of OPTIONAL_BACKUP_OBJECTS) {
    if (data[key] !== undefined && !isPlainObject(data[key])) errors.push(`"${key}" is present but is not an object.`);
  }
  if (data.schemaVersion !== undefined && typeof data.schemaVersion !== "number") {
    errors.push(`"schemaVersion" is present but is not a valid number.`);
  }
  return { valid: errors.length === 0, errors };
}

export function detectSchemaVersion(data: Payload): number | null {
  return typeof data.schemaVersion === "number" && Number.isFinite(data.schemaVersion) ? data.schemaVersion : null;
}

// Idempotent: an athlete that already has a status is left untouched.
export function migrateAthleteStatus(athletes: unknown): unknown {
  if (!Array.isArray(athletes)) return athletes;
  return athletes.map((a) => (isPlainObject(a) && a.status ? a : { ...(a as object), status: "active" }));
}

export type MigrationResult =
  | { migrated: Payload; fromVersion: number | "pre-v4"; rejected: false }
  | { migrated: null; fromVersion: number; rejected: true };

export function migrateToCurrentSchema(data: Payload): MigrationResult {
  const detected = detectSchemaVersion(data);
  if (detected == null) {
    return { migrated: { ...data, athletes: migrateAthleteStatus(data.athletes), schemaVersion: SCHEMA_VERSION }, fromVersion: "pre-v4", rejected: false };
  }
  if (detected > SCHEMA_VERSION) return { migrated: null, fromVersion: detected, rejected: true };
  return { migrated: { ...data, athletes: migrateAthleteStatus(data.athletes), schemaVersion: SCHEMA_VERSION }, fromVersion: detected, rejected: false };
}

// validate -> migrate -> re-validate, with the same user-facing messages App.jsx shows.
export function prepareIncomingPayload(data: unknown): { ok: true; payload: Payload; fromVersion: number | "pre-v4" } | { ok: false; error: string; errors?: string[] } {
  const validation = validateBackupPayload(data);
  if (!validation.valid) return { ok: false, error: `Not a valid Impulse backup: ${validation.errors[0]}`, errors: validation.errors };
  const result = migrateToCurrentSchema(data as Payload);
  if (result.rejected) {
    return { ok: false, error: `Backup was created by a newer version of Impulse (schema v${result.fromVersion}, this server supports up to v${SCHEMA_VERSION}) and cannot safely be restored.` };
  }
  const post = validateBackupPayload(result.migrated);
  if (!post.valid) return { ok: false, error: "Backup failed validation after migration — it may be corrupted. Nothing was changed.", errors: post.errors };
  return { ok: true, payload: result.migrated, fromVersion: result.fromVersion };
}
