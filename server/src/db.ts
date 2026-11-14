import pg from "pg";
import { DomainError } from "./domain/state.js";

export type ReadResult =
  | { status: "ok"; value: unknown; raw: string; updatedAt: string }
  | { status: "missing" }
  | { status: "corrupt"; raw: string; updatedAt: string; error: string };

// One organisation's data, loaded into memory for the duration of a transaction. Synchronous on
// purpose: the domain logic (state, snapshots, executions) reads and writes it without awaiting,
// and Db.withOrg persists whatever changed when the callback returns.
export interface Store {
  read(key: string): ReadResult;
  // Always stores serialized JSON; callers pass parsed values.
  write(key: string, value: unknown): void;
  remove(key: string): void;
}

export interface RawRow { value: string; updatedAt: string; version: number }

export interface Db {
  pool: pg.Pool;
  ping(): Promise<void>;
  createOrganisation(name: string): Promise<string>;
  ensureOrganisation(id: string, name: string): Promise<void>;
  getRaw(orgId: string, key: string): Promise<RawRow | undefined>;
  // Stores the serialized string verbatim (never re-serialized). Writing the value that is
  // already stored is a no-op and keeps the version. With baseVersion (the version the caller
  // last read; 0 = key was missing) the write is refused with 409 if someone changed the key since.
  putRaw(orgId: string, key: string, serialized: string, baseVersion?: number): Promise<{ updatedAt: string; version: number }>;
  remove(orgId: string, key: string, baseVersion?: number): Promise<void>;
  // Runs fn against the organisation's data inside ONE PostgreSQL transaction — all-or-nothing
  // across every key it touches. Writers for the same organisation are serialised.
  withOrg<T>(orgId: string, fn: (store: Store) => T): Promise<T>;
  close(): Promise<void>;
}

const UPSERT = `
  INSERT INTO kv_store (organisation_id, key, value) VALUES ($1, $2, $3)
  ON CONFLICT (organisation_id, key) DO UPDATE
    SET value = EXCLUDED.value, version = nextval('kv_store_version_seq'), updated_at = now()
  RETURNING updated_at, version`;

export function openDb(connectionString = process.env.DATABASE_URL): Db {
  if (!connectionString) throw new Error("DATABASE_URL is not set.");
  const pool = new pg.Pool({ connectionString, max: Number(process.env.DB_POOL_MAX || 10) });

  // Every data statement runs here: app.org_id scopes row-level security to one organisation
  // for this transaction only, and the advisory lock (when taken) queues writers per organisation
  // so a read-modify-write can never interleave with another write to the same organisation.
  async function inOrgTx<T>(orgId: string, lock: boolean, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.org_id', $1, true)", [orgId]);
      if (lock) await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [orgId]);
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  type Row = { key: string; value: string; updated_at: Date; version: string };
  const SELECT_ONE = "SELECT key, value, updated_at, version FROM kv_store WHERE organisation_id = $1 AND key = $2";
  const stale = (key: string, currentVersion: number) =>
    new DomainError(409, `"${key}" was changed by someone else since you loaded it. Reload to get the latest data.`, { code: "stale_write", key, currentVersion });

  return {
    pool,
    async ping() { await pool.query("SELECT 1"); },

    async createOrganisation(name) {
      const r = await pool.query<{ id: string }>("INSERT INTO organisations (name) VALUES ($1) RETURNING id", [name]);
      return r.rows[0].id;
    },
    async ensureOrganisation(id, name) {
      await pool.query("INSERT INTO organisations (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING", [id, name]);
    },

    getRaw(orgId, key) {
      return inOrgTx(orgId, false, async (client) => {
        const r = await client.query<Row>("SELECT key, value, updated_at, version FROM kv_store WHERE organisation_id = $1 AND key = $2", [orgId, key]);
        const row = r.rows[0];
        return row ? { value: row.value, updatedAt: row.updated_at.toISOString(), version: Number(row.version) } : undefined;
      });
    },
    putRaw(orgId, key, serialized, baseVersion) {
      return inOrgTx(orgId, true, async (client) => {
        const current = (await client.query<Row>(SELECT_ONE, [orgId, key])).rows[0];
        const currentVersion = current ? Number(current.version) : 0;
        if (current && current.value === serialized) return { updatedAt: current.updated_at.toISOString(), version: currentVersion };
        if (baseVersion !== undefined && baseVersion !== currentVersion) throw stale(key, currentVersion);
        const r = await client.query<{ updated_at: Date; version: string }>(UPSERT, [orgId, key, serialized]);
        return { updatedAt: r.rows[0].updated_at.toISOString(), version: Number(r.rows[0].version) };
      });
    },
    remove(orgId, key, baseVersion) {
      return inOrgTx(orgId, true, async (client) => {
        const current = (await client.query<Row>(SELECT_ONE, [orgId, key])).rows[0];
        if (!current) return;
        if (baseVersion !== undefined && baseVersion !== Number(current.version)) throw stale(key, Number(current.version));
        await client.query("DELETE FROM kv_store WHERE organisation_id = $1 AND key = $2", [orgId, key]);
      });
    },

    withOrg(orgId, fn) {
      return inOrgTx(orgId, true, async (client) => {
        const rows = (await client.query<Row>("SELECT key, value, updated_at, version FROM kv_store WHERE organisation_id = $1", [orgId])).rows;
        const current = new Map<string, { raw: string; updatedAt: string }>();
        const loaded = new Map<string, string>();
        for (const row of rows) {
          current.set(row.key, { raw: row.value, updatedAt: row.updated_at.toISOString() });
          loaded.set(row.key, row.value);
        }
        const dirty = new Map<string, string | null>(); // null = delete

        const store: Store = {
          read(key) {
            const row = current.get(key);
            if (!row) return { status: "missing" };
            try {
              return { status: "ok", value: JSON.parse(row.raw), raw: row.raw, updatedAt: row.updatedAt };
            } catch {
              return { status: "corrupt", raw: row.raw, updatedAt: row.updatedAt, error: "JSON parse failed" };
            }
          },
          write(key, value) {
            const raw = JSON.stringify(value);
            current.set(key, { raw, updatedAt: new Date().toISOString() });
            dirty.set(key, raw);
          },
          remove(key) {
            current.delete(key);
            dirty.set(key, null);
          },
        };

        const result = fn(store);
        for (const [key, raw] of dirty) {
          if (raw === loaded.get(key)) continue; // unchanged: keep its version so open sessions stay current
          if (raw === null) await client.query("DELETE FROM kv_store WHERE organisation_id = $1 AND key = $2", [orgId, key]);
          else await client.query(UPSERT, [orgId, key, raw]);
        }
        return result;
      });
    },

    async close() { await pool.end(); },
  };
}
