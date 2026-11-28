-- Pending writes from API tokens. The token (driven by a local LLM that reads
-- outside email and spreadsheets) can only propose a change; a person approves
-- it in the portal (Server Settings > API Requests) before the token can run
-- it. The row stores the exact effective plan and its digest, so the change
-- that runs is the one that was approved, and it can run only once.

CREATE TABLE IF NOT EXISTS api_requests (
  id TEXT PRIMARY KEY,
  token_id TEXT NOT NULL REFERENCES api_tokens (id),
  token_name TEXT NOT NULL,
  action TEXT NOT NULL,
  schema_version INT NOT NULL DEFAULT 1,
  agency_suffixes TEXT[] NOT NULL DEFAULT '{}',
  payload JSONB NOT NULL,
  plan JSONB NOT NULL,
  preview JSONB NOT NULL,
  plan_digest TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected', 'executing', 'done', 'failed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  decided_by TEXT,
  decided_at TIMESTAMPTZ,
  decision_note TEXT,
  executed_at TIMESTAMPTZ,
  -- Updated while a run is alive; only a run with no heartbeat for a while
  -- counts as stuck and may be marked failed.
  heartbeat_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  result JSONB,
  error TEXT
);

CREATE INDEX IF NOT EXISTS api_requests_token_status_idx ON api_requests (token_id, status);
CREATE INDEX IF NOT EXISTS api_requests_status_created_idx ON api_requests (status, created_at DESC);
