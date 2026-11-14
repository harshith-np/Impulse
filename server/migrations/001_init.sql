-- Organisations own all application data. Every kv_store row belongs to exactly one.
CREATE TABLE organisations (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name       TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One row per (organisation, storage key). `value` is the serialized JSON exactly as the
-- frontend sent it (TEXT, not JSONB, so legacy records are never normalised or rewritten).
-- `version` increments on every write; it backs stale-write detection.
CREATE TABLE kv_store (
  organisation_id UUID NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  key             TEXT NOT NULL,
  value           TEXT NOT NULL,
  version         BIGINT NOT NULL DEFAULT 1,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (organisation_id, key)
);

-- Second line of defence behind the application's own organisation filter: a connection can
-- only see or write rows of the organisation named in the transaction-local app.org_id setting.
-- FORCE makes this apply to the table owner too (the app connects as the owner).
ALTER TABLE kv_store ENABLE ROW LEVEL SECURITY;
ALTER TABLE kv_store FORCE ROW LEVEL SECURITY;
CREATE POLICY kv_store_organisation ON kv_store
  USING      (organisation_id = NULLIF(current_setting('app.org_id', true), '')::uuid)
  WITH CHECK (organisation_id = NULLIF(current_setting('app.org_id', true), '')::uuid);
