import { test, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { openDb, type Db } from "../src/db.js";
import { migrate } from "../src/migrate.js";
import { testDatabaseUrl } from "./helpers/db.js";

let db: Db;
let orgId: string;
let app: FastifyInstance;

before(async () => {
  db = openDb(await testDatabaseUrl());
  await migrate(db.pool);
});
after(async () => { await db.close(); });

// Every test gets a brand-new organisation, so tests never see each other's data. A request
// can act as another organisation by sending x-test-org (test-only session override; real
// sessions and roles are covered in auth.test.ts).
beforeEach(async () => {
  orgId = await db.createOrganisation("test");
  app = await buildApp({
    db, logger: false,
    sessionOverride: (request) => ({
      userId: "00000000-0000-4000-8000-0000000000aa", email: "t@example.test", name: "Test", orgName: "test",
      orgId: (request.headers["x-test-org"] as string) || orgId, role: "owner",
    }),
  });
});
afterEach(async () => { await app.close(); });

const put = (key: string, value: unknown) =>
  app.inject({ method: "PUT", url: `/api/storage/${encodeURIComponent(key)}`, payload: { value: JSON.stringify(value) } });
const get = (key: string) => app.inject({ method: "GET", url: `/api/storage/${encodeURIComponent(key)}` });
async function read(key: string) {
  const res = await get(key);
  return res.statusCode === 404 ? undefined : JSON.parse(res.json().value);
}

// ---------- Phase 1 ----------
test("storage: window.storage contract", async () => {
  assert.equal((await get("athletes")).statusCode, 404);
  const w = await put("athletes", [{ id: "a1", name: "A", category: "Rotational" }]);
  assert.deepEqual({ ok: w.json().ok, durable: w.json().durable, tier: w.json().tier }, { ok: true, durable: true, tier: "window-storage" });
  const r = await get("athletes");
  assert.equal(typeof r.json().value, "string");
  assert.equal(JSON.parse(r.json().value)[0].category, "Rotational"); // legacy value preserved verbatim
  const d = await app.inject({ method: "DELETE", url: "/api/storage/athletes" });
  assert.deepEqual(d.json(), { ok: true, error: null });
  assert.equal((await get("athletes")).statusCode, 404);
});

test("storage: rejects unknown keys and invalid JSON", async () => {
  assert.equal((await put("evil", [])).statusCode, 400);
  const bad = await app.inject({ method: "PUT", url: "/api/storage/athletes", payload: { value: "{not json" } });
  assert.equal(bad.statusCode, 400);
  assert.equal(bad.json().durable, false);
  assert.equal((await put("recoverySnapshot:1", { athletes: [], programs: [], logs: [] })).statusCode, 200);
});

// ---------- Phase 2 ----------
test("import: migrates pre-v4, snapshots first, replaces atomically", async () => {
  await put("athletes", [{ id: "old", status: "active" }]);
  await put("programs", []);
  await put("logs", []);
  await put("sports", [{ id: "s-old" }]);
  await put("monitoringSettings", { x: 1 });

  const res = await app.inject({ method: "POST", url: "/api/backup/import", payload: { athletes: [{ id: "new" }], programs: [], logs: [] } });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().fromVersion, "pre-v4");
  assert.equal(res.json().preImportSnapshot.slotKey, "recoverySnapshot:0");

  assert.deepEqual(await read("athletes"), [{ id: "new", status: "active" }]);
  assert.deepEqual(await read("sports"), []); // full replacement, not a hybrid
  assert.equal(await read("monitoringSettings"), undefined); // absent -> UI default
  const snap = await read("recoverySnapshot:0");
  assert.equal(snap.athletes[0].id, "old");
  assert.equal(snap.schemaVersion, 4);
});

test("import: rejects future schema and invalid payloads without touching data", async () => {
  await put("athletes", [{ id: "keep" }]);
  const future = await app.inject({ method: "POST", url: "/api/backup/import", payload: { schemaVersion: 5, athletes: [], programs: [], logs: [] } });
  assert.equal(future.statusCode, 422);
  const invalid = await app.inject({ method: "POST", url: "/api/backup/import", payload: { athletes: {} } });
  assert.equal(invalid.statusCode, 422);
  assert.deepEqual(await read("athletes"), [{ id: "keep" }]);
  assert.equal(await read("recoverySnapshot:0"), undefined);
});

test("import: refuses to overwrite corrupt data unless explicitly allowed", async () => {
  await db.putRaw(orgId, "logs", "{corrupt");
  const body = { athletes: [], programs: [], logs: [] };
  assert.equal((await app.inject({ method: "POST", url: "/api/backup/import", payload: body })).statusCode, 409);
  const forced = await app.inject({ method: "POST", url: "/api/backup/import?allowCorruptOverwrite=true", payload: body });
  assert.equal(forced.statusCode, 200);
  assert.equal(forced.json().preImportSnapshot, null);
  assert.deepEqual(await read("logs"), []);
});

test("snapshots: fill empty slots, then rotate oldest; restore round-trips", async () => {
  await put("athletes", [{ id: "a", status: "active" }]);
  const slots: string[] = [];
  for (let i = 0; i < 4; i++) {
    const r = await app.inject({ method: "POST", url: "/api/snapshots" });
    assert.equal(r.statusCode, 201);
    slots.push(r.json().slotKey);
    await new Promise((res) => setTimeout(res, 5)); // distinct exportedAt
  }
  assert.deepEqual(slots, ["recoverySnapshot:0", "recoverySnapshot:1", "recoverySnapshot:2", "recoverySnapshot:0"]);

  await db.putRaw(orgId, "recoverySnapshot:1", "garbage");
  const list = (await app.inject({ method: "GET", url: "/api/snapshots" })).json().slots;
  assert.equal(list[1].status, "corrupt");
  assert.equal((await app.inject({ method: "POST", url: "/api/snapshots" })).json().slotKey, "recoverySnapshot:1"); // heals corrupt slot

  await put("athletes", [{ id: "changed" }]);
  const restore = await app.inject({ method: "POST", url: "/api/snapshots/0/restore" });
  assert.equal(restore.statusCode, 200, restore.body);
  assert.deepEqual(await read("athletes"), [{ id: "a", status: "active" }]);
});

test("export: produces a valid v4 backup", async () => {
  await put("athletes", [{ id: "a" }]);
  const res = await app.inject({ method: "GET", url: "/api/backup/export" });
  const body = res.json();
  assert.equal(body.schemaVersion, 4);
  assert.equal(body.appVersion, "Impulse 4.1");
  assert.deepEqual(body.programs, []);
  assert.deepEqual(body.athletes, [{ id: "a" }]);
});

// ---------- Phase 3 ----------
test("collections: PATCH merges partial edits and preserves createdAt", async () => {
  await put("athletes", [{ id: "a1", name: "Old", status: "archived", createdAt: "2024-01-01T00:00:00.000Z" }]);
  const res = await app.inject({ method: "PATCH", url: "/api/collections/athletes/a1", payload: { name: "New", createdAt: "1999-01-01" } });
  assert.equal(res.statusCode, 200);
  const rec = res.json();
  assert.equal(rec.name, "New");
  assert.equal(rec.status, "archived");
  assert.equal(rec.createdAt, "2024-01-01T00:00:00.000Z");
  assert.ok(rec.updatedAt);

  const created = await app.inject({ method: "POST", url: "/api/collections/athletes", payload: { name: "Fresh" } });
  assert.equal(created.statusCode, 201);
  assert.ok(created.json().id && created.json().createdAt);
  assert.equal((await app.inject({ method: "PATCH", url: "/api/collections/trainingExecutions/x", payload: {} })).statusCode, 409);
});

async function seedScheduled() {
  await put("athletes", [{ id: "ath", status: "active" }]);
  await put("programAssignments", [{ id: "asg", programId: "prg" }]);
  await put("logs", [{ id: "manual", athleteId: "ath", date: "2026-01-05", rpe: 5, duration: 30 }]);
  const base = { executionType: "scheduled", athleteId: "ath", assignmentId: "asg", date: "2026-01-05", sessionId: "s1" };
  const create = { programId: "prg", weekNumber: 1, dayNumber: 1, sessionNameAtExecution: "Lower", prescriptionSnapshot: { sessionId: "s1", v: 1 } };
  return { base, create };
}

test("executions: snapshot frozen, missed conversion unlinks load atomically", async () => {
  const { base, create } = await seedScheduled();
  const c = await app.inject({ method: "POST", url: "/api/executions/upsert", payload: { ...base, create, patch: { status: "completed", discomfort: false, sessionRPE: 7, durationMinutes: 60 } } });
  assert.equal(c.statusCode, 201, c.body);
  const id = c.json().execution.id;

  const noDiscomfort = await app.inject({ method: "POST", url: "/api/executions/upsert", payload: { ...base, patch: { status: "partial", discomfort: null } } });
  assert.equal(noDiscomfort.statusCode, 422);
  const legacy = await app.inject({ method: "POST", url: "/api/executions/upsert", payload: { ...base, patch: { status: "modified" } } });
  assert.equal(legacy.statusCode, 422);

  const u = await app.inject({ method: "POST", url: "/api/executions/upsert", payload: { ...base, create: { ...create, prescriptionSnapshot: { v: 2 } }, patch: { status: "completed", coachNotes: "edit" } } });
  assert.equal(u.json().execution.id, id);
  assert.deepEqual(u.json().execution.prescriptionSnapshot, { sessionId: "s1", v: 1 });

  const link = await app.inject({ method: "POST", url: `/api/executions/${id}/link-load` });
  assert.equal(link.statusCode, 200, link.body);
  assert.equal(link.json().log.load, 420);
  assert.equal(link.json().log.trainingExecutionId, id);
  const logId = link.json().log.id;

  const missedNoReason = await app.inject({ method: "POST", url: "/api/executions/upsert", payload: { ...base, patch: { status: "missed" } } });
  assert.equal(missedNoReason.statusCode, 422);
  const missed = await app.inject({ method: "POST", url: "/api/executions/upsert", payload: { ...base, patch: { status: "missed", missedReason: "illness" } } });
  assert.equal(missed.json().removedLinkedLoadId, logId);
  assert.equal(missed.json().execution.linkedLoadLogId, null);
  const logs = await read("logs");
  assert.deepEqual(logs.map((l: { id: string }) => l.id), ["manual"]); // unrelated same-day load untouched
});

test("executions: logical delete removes duplicates and linked loads", async () => {
  const { base, create } = await seedScheduled();
  const c = await app.inject({ method: "POST", url: "/api/executions/upsert", payload: { ...base, create, patch: { status: "completed", discomfort: false, sessionRPE: 6, durationMinutes: 40 } } });
  const exec = c.json().execution;
  const link = await app.inject({ method: "POST", url: `/api/executions/${exec.id}/link-load` });
  const logId = link.json().log.id;
  // Inject a legacy duplicate with the same canonical key and a back-linked load.
  const execs = await read("trainingExecutions");
  await put("trainingExecutions", [...execs, { ...exec, id: "dup", linkedLoadLogId: null, updatedAt: "2000-01-01" }]);
  const logs = await read("logs");
  await put("logs", [...logs, { id: "dup-log", trainingExecutionId: "dup" }]);

  const summary = await app.inject({ method: "GET", url: `/api/executions/${exec.id}/delete-summary` });
  assert.equal(summary.json().candidateCount, 2);
  assert.deepEqual(new Set(summary.json().linkedLoadIds), new Set([logId, "dup-log"]));

  const keep = await app.inject({ method: "DELETE", url: `/api/executions/${exec.id}` });
  assert.equal(keep.statusCode, 200);
  assert.deepEqual(await read("trainingExecutions"), []);
  const kept = await read("logs");
  assert.equal(kept.length, 3);
  assert.ok(kept.every((l: { trainingExecutionId?: string | null }) => !l.trainingExecutionId));
});

test("executions: ad hoc validation", async () => {
  await put("athletes", [{ id: "ath" }]);
  const bad = await app.inject({ method: "POST", url: "/api/executions/upsert", payload: { executionType: "ad_hoc", athleteId: "ath", patch: { status: "completed", date: "2025-02-30", sessionNameAtExecution: "x", discomfort: false } } });
  assert.equal(bad.statusCode, 422);
  const future = await app.inject({ method: "POST", url: "/api/executions/upsert", payload: { executionType: "ad_hoc", athleteId: "ath", todayDateStr: "2026-01-01", patch: { status: "completed", date: "2026-02-01", sessionNameAtExecution: "x", discomfort: false } } });
  assert.equal(future.statusCode, 422);
  const ok = await app.inject({ method: "POST", url: "/api/executions/upsert", payload: { executionType: "ad_hoc", athleteId: "ath", todayDateStr: "2026-01-10", patch: { status: "completed", date: "2026-01-09", sessionNameAtExecution: "Run", discomfort: false } } });
  assert.equal(ok.statusCode, 201, ok.body);
  assert.equal(ok.json().execution.executionType, "ad_hoc");
  assert.equal(ok.json().execution.prescriptionSnapshot, null);
});

test("deleting a linked log clears the execution's forward link", async () => {
  const { base, create } = await seedScheduled();
  const c = await app.inject({ method: "POST", url: "/api/executions/upsert", payload: { ...base, create, patch: { status: "completed", discomfort: false, sessionRPE: 6, durationMinutes: 40 } } });
  const id = c.json().execution.id;
  const logId = (await app.inject({ method: "POST", url: `/api/executions/${id}/link-load` })).json().log.id;
  const del = await app.inject({ method: "DELETE", url: `/api/collections/logs/${logId}` });
  assert.equal(del.json().unlinkedExecutionId, id);
  assert.equal((await read("trainingExecutions"))[0].linkedLoadLogId, null);
});

test("healthz reports version and environment", async () => {
  const res = await app.inject({ method: "GET", url: "/healthz" });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.ok, true);
  assert.equal(body.schemaVersion, 4);
  assert.equal(typeof body.env, "string");
});

// ---------- Multi-tenancy ----------
test("isolation: one organisation can never read or change another's data", async () => {
  const other = await db.createOrganisation("other");
  const asOther = { "x-test-org": other };
  await put("athletes", [{ id: "a1", name: "Mine" }]);
  await put("programs", []);
  await put("logs", []);

  // Key-value, collection, execution and export routes all see an empty organisation.
  assert.equal((await app.inject({ method: "GET", url: "/api/storage/athletes", headers: asOther })).statusCode, 404);
  assert.deepEqual((await app.inject({ method: "GET", url: "/api/collections/athletes", headers: asOther })).json(), []);
  assert.equal((await app.inject({ method: "GET", url: "/api/collections/athletes/a1", headers: asOther })).statusCode, 404);
  assert.deepEqual((await app.inject({ method: "GET", url: "/api/executions", headers: asOther })).json(), []);
  assert.deepEqual((await app.inject({ method: "GET", url: "/api/backup/export", headers: asOther })).json().athletes, []);

  // Writes, deletes, imports and snapshots made as the other organisation leave mine untouched.
  assert.equal((await app.inject({ method: "PATCH", url: "/api/collections/athletes/a1", headers: asOther, payload: { name: "Hacked" } })).statusCode, 404);
  await app.inject({ method: "PUT", url: "/api/storage/athletes", headers: asOther, payload: { value: JSON.stringify([{ id: "b1", name: "Theirs" }]) } });
  await app.inject({ method: "DELETE", url: "/api/storage/programs", headers: asOther });
  const imp = await app.inject({ method: "POST", url: "/api/backup/import", headers: asOther, payload: { athletes: [{ id: "b2" }], programs: [], logs: [] } });
  assert.equal(imp.statusCode, 200, imp.body);
  assert.deepEqual(await read("athletes"), [{ id: "a1", name: "Mine" }]);
  assert.deepEqual(await read("programs"), []);
  const mySlots = (await app.inject({ method: "GET", url: "/api/snapshots" })).json().slots;
  assert.ok(mySlots.every((s: { status: string }) => s.status === "missing"));
  const theirSlots = (await app.inject({ method: "GET", url: "/api/snapshots", headers: asOther })).json().slots;
  assert.equal(theirSlots.filter((s: { status: string }) => s.status === "valid").length, 1);
});

test("isolation: row-level security blocks access even if application filtering is bypassed", async () => {
  const other = await db.createOrganisation("other");
  await put("athletes", [{ id: "a1" }]);

  // No organisation set on the connection: no rows are visible at all.
  assert.equal((await db.pool.query("SELECT count(*)::int AS n FROM kv_store")).rows[0].n, 0);

  const client = await db.pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.org_id', $1, true)", [other]);
    // Scoped to the other organisation: my row is invisible even with no WHERE clause...
    assert.equal((await client.query("SELECT count(*)::int AS n FROM kv_store")).rows[0].n, 0);
    // ...cannot be updated or deleted...
    assert.equal((await client.query("UPDATE kv_store SET value = '[]' WHERE organisation_id = $1", [orgId])).rowCount, 0);
    assert.equal((await client.query("DELETE FROM kv_store WHERE organisation_id = $1", [orgId])).rowCount, 0);
    // ...and a row cannot be written into my organisation.
    await assert.rejects(client.query("INSERT INTO kv_store (organisation_id, key, value) VALUES ($1, 'sports', '[]')", [orgId]), /row-level security/);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
  assert.deepEqual(await read("athletes"), [{ id: "a1" }]);
});

test("concurrency: parallel writes to one organisation are serialised, none lost", async () => {
  await put("athletes", []);
  const results = await Promise.all(
    Array.from({ length: 20 }, (_, i) => app.inject({ method: "POST", url: "/api/collections/athletes", payload: { name: `Athlete ${i}` } })),
  );
  assert.ok(results.every((r) => r.statusCode === 201));
  assert.equal((await read("athletes")).length, 20);
});

// ---------- Stale-write protection ----------
const putAt = (key: string, value: unknown, baseVersion: number) =>
  app.inject({ method: "PUT", url: `/api/storage/${key}`, payload: { value: JSON.stringify(value), baseVersion } });
const versionOf = async (key: string) => { const r = await get(key); return r.statusCode === 404 ? 0 : r.json().version; };

test("conflict: a write based on stale data is refused and changes nothing", async () => {
  const v1 = (await putAt("athletes", [{ id: "a1" }], 0)).json().version; // 0 = "I saw it missing"
  // Coach B saves first; coach A (still holding v1) is refused.
  const b = await putAt("athletes", [{ id: "a1" }, { id: "b" }], v1);
  assert.equal(b.statusCode, 200);
  const a = await putAt("athletes", [{ id: "a1" }, { id: "a" }], v1);
  assert.equal(a.statusCode, 409);
  assert.equal(a.json().details.code, "stale_write");
  assert.equal(a.json().details.currentVersion, b.json().version);
  assert.deepEqual(await read("athletes"), [{ id: "a1" }, { id: "b" }]);
  // After re-reading, A's write goes through.
  assert.equal((await putAt("athletes", [{ id: "a1" }, { id: "b" }, { id: "a" }], await versionOf("athletes"))).statusCode, 200);
  // Believing a key is missing when it has since been created is also stale.
  assert.equal((await putAt("athletes", [], 0)).statusCode, 409);
  // Writes without baseVersion (scripts, older clients) still overwrite.
  assert.equal((await put("athletes", [])).statusCode, 200);
});

test("conflict: versions always increase and are never reused after delete", async () => {
  const first = (await put("sports", [])).json().version;
  const second = (await put("sports", [{ id: "s1" }])).json().version;
  assert.ok(second > first);
  assert.equal(await versionOf("sports"), second);
  await app.inject({ method: "DELETE", url: "/api/storage/sports" });
  const recreated = (await put("sports", [])).json().version;
  assert.ok(recreated > second);
  assert.equal((await putAt("sports", [{ id: "x" }], first)).statusCode, 409); // old version from before the delete
});

test("conflict: re-saving identical data is a no-op and does not invalidate others", async () => {
  const v = (await put("sports", [{ id: "s1" }])).json().version;
  assert.equal((await put("sports", [{ id: "s1" }])).json().version, v);
  // Even with a stale base, writing what is already stored is harmless and accepted.
  assert.equal((await putAt("sports", [{ id: "s1" }], 0)).statusCode, 200);
  assert.equal(await versionOf("sports"), v);
  // Server-side operations only bump the keys they actually change.
  await put("athletes", [{ id: "a1", name: "A" }]);
  const sportsBefore = await versionOf("sports");
  await app.inject({ method: "PATCH", url: "/api/collections/athletes/a1", payload: { name: "B" } });
  assert.equal(await versionOf("sports"), sportsBefore);
});

test("conflict: server-side changes and deletes make an open session stale", async () => {
  const v = (await put("athletes", [{ id: "a1", name: "A" }])).json().version;
  await app.inject({ method: "PATCH", url: "/api/collections/athletes/a1", payload: { name: "Edited elsewhere" } });
  assert.equal((await putAt("athletes", [{ id: "a1", name: "Mine" }], v)).statusCode, 409);
  assert.equal((await read("athletes"))[0].name, "Edited elsewhere");

  const s = (await put("sports", [{ id: "s1" }])).json().version;
  await put("sports", [{ id: "s2" }]);
  assert.equal((await app.inject({ method: "DELETE", url: `/api/storage/sports?baseVersion=${s}` })).statusCode, 409);
  assert.deepEqual(await read("sports"), [{ id: "s2" }]);
  assert.equal((await app.inject({ method: "DELETE", url: `/api/storage/sports?baseVersion=${await versionOf("sports")}` })).statusCode, 200);
  // A session that last saw the key present cannot recreate it over a delete made elsewhere.
  assert.equal((await putAt("sports", [{ id: "s1" }], s)).statusCode, 409);
});

test("conflict: of many simultaneous writers from the same version, exactly one wins", async () => {
  const v = (await put("logs", [])).json().version;
  const results = await Promise.all(Array.from({ length: 10 }, (_, n) => putAt("logs", [{ id: `w${n}` }], v)));
  assert.equal(results.filter((r) => r.statusCode === 200).length, 1);
  assert.equal(results.filter((r) => r.statusCode === 409).length, 9);
  assert.equal((await read("logs")).length, 1);
});
