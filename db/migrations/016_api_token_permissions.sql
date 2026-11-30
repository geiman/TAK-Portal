-- Extra token permissions for onboarding work (groups, templates, bulk add).
-- All default to false, so existing tokens gain nothing. Every write a token
-- makes still needs a person's approval in the portal.

ALTER TABLE api_tokens ADD COLUMN IF NOT EXISTS can_create_groups BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE api_tokens ADD COLUMN IF NOT EXISTS can_create_templates BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE api_tokens ADD COLUMN IF NOT EXISTS can_assign_groups BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE api_tokens ADD COLUMN IF NOT EXISTS can_set_default_template BOOLEAN NOT NULL DEFAULT false;
