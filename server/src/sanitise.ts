// Removes personal data from a copy of production so it can be used in UAT.
//
// What changes:
//   - users: email -> user-N@example.test, name -> "User N", password -> testerPassword (or unusable)
//   - organisations: name -> "Organisation N"
//   - sessions, invitations, password resets, audit log: deleted
//   - athletes: name -> "Athlete N"; email, phone, mobile, athleteId cleared; dateOfBirth -> 1 Jan
//     of the same year (keeps ages and age groups roughly right)
//   - every record in every collection: free-text fields (notes, comments, summaries) cleared
//   - recovery snapshots: deleted (they are full copies of the unsanitised data)
// Training numbers (loads, RPE, test results, wellness scores) are kept: they are what UAT tests.
import type { Db } from "./db.js";
import { hashPassword } from "./accounts.js";
import { BACKUP_COLLECTION_KEYS, RECOVERY_SNAPSHOT_SLOTS } from "./domain/constants.js";

const FREE_TEXT_FIELD = /^(notes?|coachNotes|programNotes|comments?|summary|rationale|description)$/i;
const ATHLETE_CONTACT_FIELDS = ["email", "phone", "mobile", "athleteId"];

type Json = unknown;

function blankFreeText(value: Json): Json {
  if (Array.isArray(value)) return value.map(blankFreeText);
  if (value && typeof value === "object") {
    const out: Record<string, Json> = {};
    for (const [k, v] of Object.entries(value as Record<string, Json>)) {
      out[k] = FREE_TEXT_FIELD.test(k) && typeof v === "string" ? "" : blankFreeText(v);
    }
    return out;
  }
  return value;
}

export function sanitiseAthletes(athletes: Json): Json {
  if (!Array.isArray(athletes)) return athletes;
  return athletes.map((a, i) => {
    if (!a || typeof a !== "object") return a;
    const out: Record<string, Json> = { ...(a as Record<string, Json>), name: `Athlete ${i + 1}` };
    for (const f of ATHLETE_CONTACT_FIELDS) if (typeof out[f] === "string") out[f] = "";
    if (typeof out.dateOfBirth === "string") {
      const year = out.dateOfBirth.match(/^(\d{4})-/);
      out.dateOfBirth = year ? `${year[1]}-01-01` : "";
    }
    return out;
  });
}

// One stored collection value -> its sanitised form.
export function sanitiseCollection(key: string, value: Json): Json {
  const blanked = blankFreeText(value);
  return key === "athletes" ? sanitiseAthletes(blanked) : blanked;
}

export async function sanitiseDatabase(db: Db, opts: { testerPassword?: string } = {}) {
  const pool = db.pool;
  // A value that is not a valid scrypt hash, so nobody can sign in unless a tester password is given.
  const passwordHash = opts.testerPassword ? await hashPassword(opts.testerPassword) : "disabled";

  const users = await pool.query<{ id: string }>("SELECT id FROM users ORDER BY created_at, id");
  for (const [i, u] of users.rows.entries()) {
    await pool.query("UPDATE users SET email = $2, name = $3, password_hash = $4 WHERE id = $1", [u.id, `user-${i + 1}@example.test`, `User ${i + 1}`, passwordHash]);
  }
  for (const table of ["sessions", "invitations", "password_resets", "audit_log"]) await pool.query(`DELETE FROM ${table}`);

  const orgs = await pool.query<{ id: string }>("SELECT id FROM organisations ORDER BY created_at, id");
  for (const [i, o] of orgs.rows.entries()) {
    await pool.query("UPDATE organisations SET name = $2 WHERE id = $1", [o.id, `Organisation ${i + 1}`]);
    await db.withOrg(o.id, (store) => {
      for (const key of BACKUP_COLLECTION_KEYS) {
        const r = store.read(key);
        if (r.status === "ok") store.write(key, sanitiseCollection(key, r.value));
        else if (r.status === "corrupt") store.remove(key); // unreadable, so it cannot be cleaned
      }
      for (const slot of RECOVERY_SNAPSHOT_SLOTS) store.remove(slot);
    });
  }
  return { users: users.rowCount ?? 0, organisations: orgs.rowCount ?? 0 };
}
