-- The token (and the LLM behind it) sees only a safe error message; the full
-- detail, which may hold raw Authentik/TAK/database errors or an admin's
-- name, is kept here for the API Requests page.

ALTER TABLE api_requests ADD COLUMN IF NOT EXISTS error_detail TEXT;
