import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";

export type ReadResult =
  | { status: "ok"; value: unknown; raw: string; updatedAt: string }
  | { status: "missing" }
  | { status: "corrupt"; raw: string; updatedAt: string; error: string };

export interface Store {
  db: Database.Database;
  getRaw(key: string): { value: string; updated_at: string } | undefined;
  read(key: string): ReadResult;
  // Always stores serialized JSON; callers pass parsed values.
  write(key: string, value: unknown): string;
  writeRaw(key: string, serialized: string): string;
  remove(key: string): void;
  // Runs fn inside one SQLite transaction — all-or-nothing across every key it touches.
  tx<T>(fn: () => T): T;
  close(): void;
}

export function openStore(dbPath = process.env.DB_PATH || path.join(process.cwd(), "data", "impulse.db")): Store {
  if (dbPath !== ":memory:") fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");

  // Recovery snapshots live in kv_store under recoverySnapshot:0..2 — the same keys the
  // frontend's own snapshot engine reads and writes — so there is one source of truth.
  db.exec(`
    CREATE TABLE IF NOT EXISTS kv_store (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  const getStmt = db.prepare<[string], { value: string; updated_at: string }>("SELECT value, updated_at FROM kv_store WHERE key = ?");
  const upsertStmt = db.prepare<[string, string, string]>(`
    INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `);
  const deleteStmt = db.prepare<[string]>("DELETE FROM kv_store WHERE key = ?");

  const store: Store = {
    db,
    getRaw: (key) => getStmt.get(key),
    read(key) {
      const row = getStmt.get(key);
      if (!row) return { status: "missing" };
      try {
        return { status: "ok", value: JSON.parse(row.value), raw: row.value, updatedAt: row.updated_at };
      } catch {
        return { status: "corrupt", raw: row.value, updatedAt: row.updated_at, error: "JSON parse failed" };
      }
    },
    writeRaw(key, serialized) {
      const now = new Date().toISOString();
      upsertStmt.run(key, serialized, now);
      return now;
    },
    write(key, value) { return store.writeRaw(key, JSON.stringify(value)); },
    remove(key) { deleteStmt.run(key); },
    tx(fn) { return db.transaction(fn)(); },
    close() { db.close(); },
  };
  return store;
}
