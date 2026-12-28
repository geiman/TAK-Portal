-- Token permissions: create county, state and region groups, and add users to
-- shared groups no agency owns. Off for existing tokens.
ALTER TABLE api_tokens ADD COLUMN IF NOT EXISTS can_create_shared_groups BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE api_tokens ADD COLUMN IF NOT EXISTS can_assign_shared_groups BOOLEAN NOT NULL DEFAULT false;
