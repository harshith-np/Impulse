---
name: impulse-bff-builder
description: >
  Architects and generates a production-ready, 100% open-source Backend for Frontend (BFF)
  using Node.js, Fastify, TypeScript, Zod, and SQLite (better-sqlite3) that aligns 1:1 with
  the Impulse 4.1 React frontend (`impulse-athlete-system-159-2.jsx`, Schema Version 4).
version: 4.1.0
stack:
  runtime: Node.js (>=20.x)
  framework: Fastify + TypeScript
  validation: Zod
  database: SQLite (better-sqlite3 in WAL mode)
---

# Impulse 4.1 — Backend for Frontend (BFF) Builder Skill

## Purpose & When to Use
Use this skill whenever you need to build, extend, or maintain the Backend for Frontend (BFF) for the **Impulse Athlete Management System (`Impulse 4.1`, `SCHEMA_VERSION = 4`)**. It ensures strict alignment with the frontend's storage abstraction (`storageService`), schema migration pipeline, recovery snapshot slots, and domain invariants without requiring destructive rewrites of the React UI.

---

## Mandatory Workflow: Check -> Plan -> Execute Step-by-Step

Whenever invoked on a new or updated frontend file, you **MUST** follow this exact 3-stage workflow:

1. **CHECK (Audit the Frontend File First):**
   - Inspect `SCHEMA_VERSION`, `APP_VERSION`, and `BACKUP_COLLECTION_KEYS`.
   - Verify the `storageService` read/write return contracts (`loadKeyDetailed`, `saveKeyDetailed`, and `__notifySaveStatus`).
   - Identify any new collections in `REQUIRED_BACKUP_ARRAYS`, `OPTIONAL_BACKUP_ARRAYS`, and `OPTIONAL_BACKUP_OBJECTS`.
   - Check domain invariants (e.g., `mergeRecord`, `withTimestamps`, `LEGACY_ROTATIONAL_CATEGORY`, `prescriptionSnapshot` immutability, and `linkedLoadLogId` sync rules).

2. **PLAN (Draft the BFF Alignment Plan):**
   - Present a clear, phased implementation plan mapping the audited frontend state to Fastify routes, Zod schemas, and SQLite tables.
   - Wait for user confirmation or proceed phase-by-phase as instructed.

3. **EXECUTE STEP-BY-STEP:**
   - **Phase 1:** Drop-in Key-Value BFF & `window.storage` Client Bridge (Zero frontend refactoring).
   - **Phase 2:** Schema Validation, V3->V4 Migration Pipeline, Full Backup Import/Export, and 3-Slot Recovery Snapshot Engine (`recoverySnapshot:0..2`).
   - **Phase 3:** Granular Collection CRUD (`mergeRecord`) and Transactional Multi-Collection Domain Endpoints (Training Execution <-> Load Monitoring linkage, cascading deletes).

---

## Core Frontend Architecture Reference (Impulse 4.1)

### 1. The 19 Canonical Collections (`BACKUP_COLLECTION_KEYS`)
- **Required Arrays (3):**
  - `athletes`
  - `programs`
  - `logs`
- **Optional Arrays (13):**
  - `customExercises`
  - `macrocycles`
  - `testTypes`
  - `testResults`
  - `radarConfig`
  - `wellnessLogs`
  - `sports`
  - `benchmarks`
  - `coachDecisions`
  - `testingSessions`
  - `programAssignments`
  - `trainingExecutions`
  - `planningSeasons`
- **Optional Objects (3):**
  - `testTypeOverrides`
  - `manualCMJBaselines`
  - `monitoringSettings`

### 2. `storageService` & `window.storage` Contract
The React frontend routes all reads and writes through `storageService`, which prioritizes `window.storage`:
- `window.storage.get(key, false)`:
  - Must resolve to `{ value: "<serialized-json-string>" }` when the key exists, or `null` when missing (404).
  - `storageService.get(key)` wraps this into `{ status: "ok" | "missing" | "corrupt" | "error", value, tier: "window-storage", rawPresent, error }`.
- `window.storage.set(key, serializedValue, false)`:
  - Must resolve to a truthy object/boolean when durably persisted in SQLite.
  - `storageService.set(key, value)` wraps this into `{ ok: true, durable: true, tier: "window-storage", error: null }`, keeping the UI's global save-status indicator (`__notifySaveStatus`) in the `"ok"` state.
- `window.storage.delete(key, false)`:
  - Removes the key from the backing store and resolves to `{ ok: true, error: null }`.

### 3. Non-Negotiable Domain Invariants
1. **Partial-Edit Safe Merging (`mergeRecord` + `withTimestamps`):**
   - Edit modals (such as `AthleteModal`) only submit fields exposed in that form and omit fields like `status` or `createdAt`.
   - Updates **MUST** merge incoming fields onto the existing stored record (`{ ...existing, ...incoming }`), preserve `createdAt` (never invent a false historical `createdAt`), and refresh `updatedAt = new Date().toISOString()`.
2. **Idempotent Schema Migration (`migrateToCurrentSchema`):**
   - `SCHEMA_VERSION` is `4`.
   - Payloads without a finite number `schemaVersion` are treated as `"pre-v4"` (V3) and migrated via `migrateV3ToV4`: all `athletes` without a `status` receive `status: "active"`, and `schemaVersion` is set to `4`.
   - Payloads with `schemaVersion > 4` **MUST** be rejected (`rejected: true`) to prevent a older server from corrupting a newer schema.
3. **Isolated Recovery Snapshot Slots (`recoverySnapshot:0..2`):**
   - Snapshots are stored in three independent slots (`recoverySnapshot:0`, `recoverySnapshot:1`, `recoverySnapshot:2`) for blast-radius isolation.
   - Creating a snapshot validates the current state first, then writes to the first non-valid (`missing` or `corrupt`) slot, or overwrites the oldest valid slot by `exportedAt`.
4. **Legacy Category Compatibility (`LEGACY_ROTATIONAL_CATEGORY`):**
   - Stored records carrying `category: "Rotational"` (from System-157) **MUST NEVER** be destructively rewritten in storage; they are preserved as-is and mapped at read-time by the UI to `"Rotational Power"`.
5. **Training Execution & Load Monitoring Bidirectional Integrity:**
   - Scheduled executions are uniquely identified by `athleteId | assignmentId | date | sessionId`; Ad-Hoc executions (`executionType === "ad_hoc"`) are identified by their `id`.
   - Once an execution is created, its `prescriptionSnapshot` is **frozen** and must never be recalculated on subsequent edits.
   - Converting a linked execution to `status: "missed"` or deleting a logical execution must atomically unlink or delete its associated `logs` entry (`linkedLoadLogId` <-> `trainingExecutionId`).

---

## Phase 1 Implementation Blueprint: Drop-In Key-Value BFF

### 1. `src/db.ts` (SQLite WAL Configuration)
```typescript
import Database from "better-sqlite3";
import path from "path";

const dbPath = process.env.DB_PATH || path.join(process.cwd(), "impulse.db");
export const db = new Database(dbPath);

db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

db.exec(`
  CREATE TABLE IF NOT EXISTS kv_store (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS recovery_snapshots (
    slot_key TEXT PRIMARY KEY,
    payload TEXT NOT NULL,
    exported_at TEXT NOT NULL
  );
`);
```

### 2. `src/server.ts` (Fastify Storage Adapter)
```typescript
import Fastify from "fastify";
import cors from "@fastify/cors";
import { z } from "zod";
import { db } from "./db.js";

const app = Fastify({
  logger: true,
  bodyLimit: 50 * 1024 * 1024, // 50MB for full-state backups and snapshots
});

await app.register(cors, {
  origin: true,
  methods: ["GET", "PUT", "POST", "PATCH", "DELETE"],
});

const getStmt = db.prepare<[string], { key: string; value: string; updated_at: string }>(
  "SELECT key, value, updated_at FROM kv_store WHERE key = ?"
);

const upsertStmt = db.prepare<[string, string, string]>(`
  INSERT INTO kv_store (key, value, updated_at)
  VALUES (?, ?, ?)
  ON CONFLICT(key) DO UPDATE SET
    value = excluded.value,
    updated_at = excluded.updated_at
`);

const deleteStmt = db.prepare<[string]>("DELETE FROM kv_store WHERE key = ?");

app.get<{ Params: { key: string } }>("/api/storage/:key", async (request, reply) => {
  const { key } = request.params;
  const row = getStmt.get(key);
  if (!row) {
    return reply.code(404).send({ status: "missing", value: null });
  }
  return reply.send({ value: row.value, updatedAt: row.updated_at });
});

const PutBodySchema = z.object({
  value: z.string().refine((val) => {
    try {
      JSON.parse(val);
      return true;
    } catch {
      return false;
    }
  }, "Payload value must be valid serialized JSON"),
});

app.put<{ Params: { key: string } }>("/api/storage/:key", async (request, reply) => {
  const { key } = request.params;
  const parsed = PutBodySchema.safeParse(request.body);
  if (!parsed.success) {
    return reply.code(400).send({
      ok: false,
      durable: false,
      tier: "none",
      error: parsed.error.issues[0]?.message || "Invalid JSON",
    });
  }
  const now = new Date().toISOString();
  upsertStmt.run(key, parsed.data.value, now);
  return reply.send({ ok: true, durable: true, tier: "window-storage", updatedAt: now, error: null });
});

app.delete<{ Params: { key: string } }>("/api/storage/:key", async (request, reply) => {
  const { key } = request.params;
  deleteStmt.run(key);
  return reply.send({ ok: true, error: null });
});
```

### 3. `src/storageBridge.js` (Frontend Entry Injection)
Import this file in the React entry point (`main.jsx` / `index.jsx`) before mounting `App`:
```javascript
const BFF_BASE_URL = import.meta.env?.VITE_BFF_URL || "http://localhost:3001";

window.storage = {
  async get(key) {
    const res = await fetch(`${BFF_BASE_URL}/api/storage/${encodeURIComponent(key)}`);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`BFF GET failed: ${res.status}`);
    return await res.json();
  },
  async set(key, serializedValue) {
    const res = await fetch(`${BFF_BASE_URL}/api/storage/${encodeURIComponent(key)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ value: serializedValue }),
    });
    if (!res.ok) throw new Error(`BFF PUT failed: ${res.status}`);
    const data = await res.json();
    return data.ok === true;
  },
  async delete(key) {
    const res = await fetch(`${BFF_BASE_URL}/api/storage/${encodeURIComponent(key)}`, {
      method: "DELETE",
    });
    if (!res.ok) throw new Error(`BFF DELETE failed: ${res.status}`);
    return true;
  },
};
```

---

## Phase 2 Implementation Blueprint: Validation, Migration & Snapshot Engine

### 1. `src/validation.ts` (Exact Port of `validateBackupPayload` & `migrateToCurrentSchema`)
```typescript
export const SCHEMA_VERSION = 4;
export const APP_VERSION = "Impulse 4.1";

export const REQUIRED_BACKUP_ARRAYS = ["athletes", "programs", "logs"] as const;
export const OPTIONAL_BACKUP_ARRAYS = [
  "customExercises", "macrocycles", "testTypes", "testResults", "radarConfig",
  "wellnessLogs", "sports", "benchmarks", "coachDecisions", "testingSessions",
  "programAssignments", "trainingExecutions", "planningSeasons",
] as const;
export const OPTIONAL_BACKUP_OBJECTS = [
  "testTypeOverrides", "manualCMJBaselines", "monitoringSettings",
] as const;
export const RECOVERY_SNAPSHOT_SLOTS = [
  "recoverySnapshot:0", "recoverySnapshot:1", "recoverySnapshot:2",
] as const;

export function validateBackupPayload(data: unknown): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return { valid: false, errors: ["File is not a valid Impulse backup (expected a JSON object)."] };
  }
  const obj = data as Record<string, unknown>;

  for (const key of REQUIRED_BACKUP_ARRAYS) {
    if (!Array.isArray(obj[key])) {
      errors.push(`Missing or invalid required field: "${key}" (expected an array).`);
    }
  }
  for (const key of OPTIONAL_BACKUP_ARRAYS) {
    if (obj[key] !== undefined && !Array.isArray(obj[key])) {
      errors.push(`"${key}" is present but is not an array.`);
    }
  }
  for (const key of OPTIONAL_BACKUP_OBJECTS) {
    if (
      obj[key] !== undefined &&
      (typeof obj[key] !== "object" || obj[key] === null || Array.isArray(obj[key]))
    ) {
      errors.push(`"${key}" is present but is not an object.`);
    }
  }
  if (obj.schemaVersion !== undefined && typeof obj.schemaVersion !== "number") {
    errors.push(`"schemaVersion" is present but is not a valid number.`);
  }
  return { valid: errors.length === 0, errors };
}

export function migrateAthleteStatus(athletes: unknown): unknown {
  if (!Array.isArray(athletes)) return athletes;
  return athletes.map((a) => (a && typeof a === "object" && "status" in a && a.status ? a : { ...a, status: "active" }));
}

export function migrateToCurrentSchema(data: Record<string, unknown>) {
  const detected =
    typeof data.schemaVersion === "number" && Number.isFinite(data.schemaVersion)
      ? data.schemaVersion
      : null;

  if (detected === null) {
    return {
      migrated: { ...data, athletes: migrateAthleteStatus(data.athletes), schemaVersion: SCHEMA_VERSION },
      fromVersion: "pre-v4" as const,
      rejected: false,
    };
  }
  if (detected > SCHEMA_VERSION) {
    return { migrated: null, fromVersion: detected, rejected: true };
  }
  return {
    migrated: { ...data, athletes: migrateAthleteStatus(data.athletes), schemaVersion: SCHEMA_VERSION },
    fromVersion: detected,
    rejected: false,
  };
}
```

### 2. Atomic Full-State Restore & Snapshot Rotation Routes
- **`GET /api/backup/export`**: Reads all 19 `BACKUP_COLLECTION_KEYS` from `kv_store`, attaches `{ schemaVersion: 4, appVersion: "Impulse 4.1", exportedAt: new Date().toISOString(), app: "Impulse" }`, and returns the full JSON backup.
- **`POST /api/backup/import`**:
  1. Validates incoming JSON with `validateBackupPayload`.
  2. Runs `migrateToCurrentSchema` and rejects if `rejected === true`.
  3. Re-validates the migrated payload.
  4. Automatically creates a pre-import Recovery Snapshot of the current database state; if the snapshot fails to persist durably, aborts the import immediately.
  5. Wraps all 19 collection replacements in a single `db.transaction(...)` so full-state replacement is 100% atomic (never leaving a hybrid dataset).

---

## Phase 3 Implementation Blueprint: Granular & Transactional Domain Routes

When optimizing individual views away from full-array writes, implement these endpoints:

1. **`PATCH /api/collections/:collection/:id` (Partial-Form Merge):**
   - Loads the target array from `kv_store`, finds record `id`, merges `{ ...existing, ...incoming }`, preserves `existing.createdAt`, updates `updatedAt = nowISO()`, and writes atomically inside a SQLite transaction.
2. **`POST /api/executions/upsert` (Canonical Execution Upsert):**
   - Enforces `isStatusWriteAllowed`, `isMissedReasonValid`, and `isDiscomfortRequiredAndMissing`.
   - Preserves `existing.prescriptionSnapshot` verbatim on updates; only generates a new snapshot when creating a brand-new execution.
3. **`POST /api/executions/:id/link-load` & `DELETE /api/executions/:id/link-load`:**
   - Atomically creates/updates/deletes the linked `logs` entry (`trainingExecutionId = execution.id`) and updates `execution.linkedLoadLogId` in a single SQLite transaction.
4. **`DELETE /api/executions/:id` (`deleteTrainingExecutionSafely`):**
   - Resolves all raw execution candidates sharing the canonical logical key (`buildTrainingExecutionRecordKey`), discovers all forward- and back-linked load IDs, and atomically deletes or unlinks them in one SQLite transaction.