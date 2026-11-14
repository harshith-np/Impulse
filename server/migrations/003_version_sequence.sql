-- Versions come from one ever-increasing sequence instead of a per-row counter. A per-row
-- counter restarts at 1 when a key is deleted and written again, so a client holding "version 1"
-- from before the delete would wrongly pass the stale-write check. Sequence values never repeat.
CREATE SEQUENCE kv_store_version_seq;

-- The migration runs without an organisation set, so row-level security would hide every row
-- from MAX(); lift FORCE for this statement only (same transaction), then restore it.
ALTER TABLE kv_store NO FORCE ROW LEVEL SECURITY;
SELECT setval('kv_store_version_seq', (SELECT COALESCE(MAX(version), 0) + 1 FROM kv_store));
ALTER TABLE kv_store FORCE ROW LEVEL SECURITY;

ALTER TABLE kv_store ALTER COLUMN version SET DEFAULT nextval('kv_store_version_seq');
