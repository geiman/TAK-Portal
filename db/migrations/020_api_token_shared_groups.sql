-- Token permission: put shared groups (owned by no agency) in a template even
-- when none of the agency's templates use them yet. Off for existing tokens.
ALTER TABLE api_tokens ADD COLUMN IF NOT EXISTS can_use_shared_groups BOOLEAN NOT NULL DEFAULT false;
