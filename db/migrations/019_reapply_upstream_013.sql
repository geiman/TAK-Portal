-- Fork reconciliation, like 018. schema_migrations is keyed by number, and
-- this fork already used 13 (api_requests, later api_tokens) before upstream's
-- 013_agency_id arrived. A database that recorded 13 skips it, so agencies.id
-- and users.agency_id are missing and every agency save and user create fails.
-- Repeat it here; it changes nothing where 013_agency_id already ran.

-- Permanent agency ID (survives suffix, name and abbreviation renames).
-- The app writes id explicitly (pgCache.persistAgenciesSql rewrites the whole
-- table on every save); the default only covers rows inserted without one
-- (for example a backup restore made before this column existed).
ALTER TABLE agencies ADD COLUMN IF NOT EXISTS id UUID;
UPDATE agencies SET id = gen_random_uuid() WHERE id IS NULL;
ALTER TABLE agencies ALTER COLUMN id SET DEFAULT gen_random_uuid();
ALTER TABLE agencies ALTER COLUMN id SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS agencies_id_key ON agencies (id);

-- Users carry the agency ID in the agency_id attribute; mirrored as a column.
ALTER TABLE users ADD COLUMN IF NOT EXISTS agency_id TEXT;
CREATE INDEX IF NOT EXISTS users_agency_id_idx ON users (agency_id);
