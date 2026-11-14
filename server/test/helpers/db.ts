// Test database bootstrap. Tests need a real PostgreSQL (`npm run test:db -w server` starts a
// throwaway one on port 5433). They connect as a NON-superuser role, because superusers bypass
// row-level security and would make the isolation tests meaningless.
import pg from "pg";

const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL || "postgres://postgres:test@127.0.0.1:5433/postgres";
const ROLE = "impulse_test";
const DATABASE = "impulse_test";

export async function testDatabaseUrl(): Promise<string> {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  try {
    await admin.connect();
  } catch (err) {
    throw new Error(`Cannot reach the test PostgreSQL at ${new URL(ADMIN_URL).host}. Start it with "npm run test:db -w server". (${(err as Error).message})`);
  }
  try {
    const role = await admin.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [ROLE]);
    if (!role.rowCount) await admin.query(`CREATE ROLE ${ROLE} LOGIN PASSWORD 'test'`);
    const database = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [DATABASE]);
    if (!database.rowCount) await admin.query(`CREATE DATABASE ${DATABASE} OWNER ${ROLE}`);
  } finally {
    await admin.end();
  }
  const url = new URL(ADMIN_URL);
  url.username = ROLE;
  url.password = "test";
  url.pathname = `/${DATABASE}`;
  return url.toString();
}
