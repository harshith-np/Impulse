// One-off: copy the data of a pre-PostgreSQL Impulse SQLite database into an organisation.
//
//   npm run import:sqlite -w server -- <path-to-impulse.db> [--org <organisation-uuid>] [--name "Club name"]
//
// Without --org a new organisation is created. Values are copied byte-for-byte. Existing keys
// in the target organisation are overwritten, so import into a fresh organisation unless you
// mean to replace its data.
import { DatabaseSync } from "node:sqlite";
import { openDb } from "../db.js";
import { ALLOWED_STORAGE_KEYS } from "../domain/constants.js";
import { migrate } from "../migrate.js";

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args.splice(i, 2)[1] : undefined;
};
const orgArg = flag("--org");
const name = flag("--name") || "Imported organisation";
const file = args[0];
if (!file) {
  console.error('Usage: import-sqlite <path-to-impulse.db> [--org <uuid>] [--name "Club name"]');
  process.exit(1);
}

const sqlite = new DatabaseSync(file, { readOnly: true });
const rows = sqlite.prepare("SELECT key, value FROM kv_store").all() as { key: string; value: string }[];
sqlite.close();

const db = openDb();
try {
  await migrate(db.pool);
  let orgId = orgArg;
  if (orgId) await db.ensureOrganisation(orgId, name);
  else orgId = await db.createOrganisation(name);

  let imported = 0;
  const skipped: string[] = [];
  for (const row of rows) {
    if (!ALLOWED_STORAGE_KEYS.has(row.key)) { skipped.push(row.key); continue; }
    await db.putRaw(orgId, row.key, row.value);
    imported++;
  }
  console.log(`Imported ${imported} keys into organisation ${orgId}.`);
  if (skipped.length) console.log(`Skipped unknown keys: ${skipped.join(", ")}`);
} finally {
  await db.close();
}
