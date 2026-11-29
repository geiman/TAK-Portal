-- Duplicate checks on user create compare lower(btrim(email)) (so addresses
-- synced from Authentik with stray spaces still count) and lower(username).
-- Neither expression is served by the existing indexes, which would turn every
-- check into a full scan of users.
CREATE INDEX IF NOT EXISTS users_email_trim_lower_active_idx
  ON users (lower(btrim(email)))
  WHERE pending_delete = false;

CREATE INDEX IF NOT EXISTS users_username_lower_idx
  ON users (lower(username));
