import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { openDb, type Db } from "../src/db.js";
import { hashPassword, verifyPassword } from "../src/accounts.js";
import { migrate } from "../src/migrate.js";
import { sanitiseCollection, sanitiseDatabase } from "../src/sanitise.js";
import { testDatabaseUrl } from "./helpers/db.js";

let db: Db;
before(async () => {
  db = openDb(await testDatabaseUrl());
  await migrate(db.pool);
});
after(async () => { await db.close(); });

test("sanitiseCollection: athletes lose identity, numbers stay", () => {
  const out = sanitiseCollection("athletes", [
    { id: "a1", name: "Jane Real", email: "jane@club.org", phone: "0400 000 000", athleteId: "17", dateOfBirth: "2004-07-19",
      notes: "Knee surgery 2023", height: "172", weight: "64", sport: "Cricket", category: "Rotational" },
  ]) as Record<string, unknown>[];
  assert.deepEqual(out[0], {
    id: "a1", name: "Athlete 1", email: "", phone: "", athleteId: "", dateOfBirth: "2004-01-01",
    notes: "", height: "172", weight: "64", sport: "Cricket", category: "Rotational",
  });
});

test("sanitiseCollection: free text cleared at any depth, other fields untouched", () => {
  const out = sanitiseCollection("trainingExecutions", [
    { id: "e1", status: "missed", missedReason: "illness", coachNotes: "Told me about family issue", sessionRPE: 7,
      exerciseExecutions: [{ exerciseName: "Squat", note: "felt pain left hip", sets: [{ reps: 5, comments: "x" }] }] },
  ]);
  assert.deepEqual(out, [
    { id: "e1", status: "missed", missedReason: "illness", coachNotes: "", sessionRPE: 7,
      exerciseExecutions: [{ exerciseName: "Squat", note: "", sets: [{ reps: 5, comments: "" }] }] },
  ]);
});

test("sanitiseDatabase: accounts, organisations and stored data are anonymised", async () => {
  const tag = crypto.randomUUID().slice(0, 8);
  const org = await db.createOrganisation(`Real Club ${tag}`);
  const user = await db.pool.query<{ id: string }>("INSERT INTO users (email, name, password_hash) VALUES ($1, 'Real Person', $2) RETURNING id", [`real-${tag}@club.org`, await hashPassword("their-real-password")]);
  await db.pool.query("INSERT INTO memberships (organisation_id, user_id, role) VALUES ($1, $2, 'coach')", [org, user.rows[0].id]);
  await db.pool.query("INSERT INTO sessions (token_hash, user_id, organisation_id, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')", [`t-${tag}`, user.rows[0].id, org]);
  await db.pool.query("INSERT INTO audit_log (organisation_id, user_id, action) VALUES ($1, $2, 'login')", [org, user.rows[0].id]);
  await db.putRaw(org, "athletes", JSON.stringify([{ id: "a1", name: "Jane Real", notes: "private" }]));
  await db.putRaw(org, "recoverySnapshot:0", JSON.stringify({ athletes: [{ name: "Jane Real" }], programs: [], logs: [] }));

  await sanitiseDatabase(db, { testerPassword: "uat-tester-password" });

  const u = (await db.pool.query("SELECT email, name, password_hash FROM users WHERE id = $1", [user.rows[0].id])).rows[0];
  assert.match(u.email, /^user-\d+@example\.test$/);
  assert.match(u.name, /^User \d+$/);
  assert.ok(await verifyPassword("uat-tester-password", u.password_hash));
  assert.equal(await verifyPassword("their-real-password", u.password_hash), false);
  assert.match((await db.pool.query("SELECT name FROM organisations WHERE id = $1", [org])).rows[0].name, /^Organisation \d+$/);
  assert.equal((await db.pool.query("SELECT role FROM memberships WHERE organisation_id = $1", [org])).rows[0].role, "coach");
  for (const table of ["sessions", "audit_log"]) assert.equal((await db.pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n, 0);

  const athletes = JSON.parse((await db.getRaw(org, "athletes"))!.value);
  assert.equal(athletes[0].name, "Athlete 1");
  assert.equal(athletes[0].notes, "");
  assert.equal(await db.getRaw(org, "recoverySnapshot:0"), undefined);

  // Without a tester password nobody can sign in.
  await sanitiseDatabase(db);
  const hash = (await db.pool.query("SELECT password_hash FROM users WHERE id = $1", [user.rows[0].id])).rows[0].password_hash;
  assert.equal(await verifyPassword("uat-tester-password", hash), false);
});
