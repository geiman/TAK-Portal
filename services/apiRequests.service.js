// services/apiRequests.service.js
//
// Storage and state machine for API write requests (see migration 013).
//
//   pending --approve--> approved --execute--> executing --> done | failed
//          \--reject--> rejected
//
// Every transition is a single conditional UPDATE, so two approvals or two
// executes can't both win. A request only runs if a person approved it in the
// portal; the token that proposed it is the only one that can run it.

const crypto = require("crypto");
const db = require("./db");

const PENDING_TTL_MINUTES = 30;
// A run sends a heartbeat at least every HEARTBEAT_MS while alive. One with
// no heartbeat for STUCK_AFTER_MINUTES died with its process.
const HEARTBEAT_MS = 30000;
const STUCK_AFTER_MINUTES = 10;
const APPROVED_TTL_MINUTES = 30;
const MAX_OPEN_PER_TOKEN = 20;
const SCHEMA_VERSION = 1;

function badRequest(message, statusCode = 400) {
  return require("./apiPublicError").publicError(message, statusCode);
}

/** JSON with object keys sorted at every level, so equal plans hash equally. */
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .filter((k) => value[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

function planDigest({ action, tokenId, plan }) {
  return crypto
    .createHash("sha256")
    .update(canonicalJson({ v: SCHEMA_VERSION, action, tokenId, plan }))
    .digest("hex");
}

function newId() {
  return crypto.randomBytes(16).toString("hex");
}

function effectiveStatus(row) {
  if (!row) return null;
  const open = row.status === "pending" || row.status === "approved";
  if (open && new Date(row.expires_at).getTime() <= Date.now()) return "expired";
  return row.status;
}

/** What the token (and so the LLM) may see: no payload, no decision note. */
function toTokenView(row) {
  if (!row) return null;
  return {
    id: row.id,
    action: row.action,
    status: effectiveStatus(row),
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    decidedAt: row.decided_at || null,
    executedAt: row.executed_at || null,
    preview: row.preview,
    result: row.result || null,
    error: row.error || null,
  };
}

/** What a portal reviewer sees, including the exact plan that will run. */
function toReviewView(row) {
  if (!row) return null;
  return {
    ...toTokenView(row),
    plan: row.plan,
    stuck:
      row.status === "executing" &&
      Date.now() - new Date(row.heartbeat_at || row.executed_at || 0).getTime() > STUCK_AFTER_MINUTES * 60000,
    tokenId: row.token_id,
    tokenName: row.token_name,
    agencySuffixes: row.agency_suffixes || [],
    decidedBy: row.decided_by || null,
    decisionNote: row.decision_note || null,
    errorDetail: row.error_detail || null,
    finishedAt: row.finished_at || null,
  };
}

async function createRequest(args, { withTransaction = db.withTransaction } = {}) {
  // Serialize per token so concurrent proposals can't all pass the count.
  return withTransaction(async (c) => {
    await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`api_requests:${args.token.id}`]);
    return insertRequest(args, { query: (sql, params) => c.query(sql, params) });
  });
}

async function insertRequest({ token, action, payload, plan, preview, agencySuffixes = [] }, { query }) {
  const open = await query(
    `SELECT count(*)::int AS n FROM api_requests
      WHERE token_id = $1 AND status IN ('pending', 'approved') AND expires_at > now()`,
    [token.id]
  );
  if ((open.rows[0]?.n || 0) >= MAX_OPEN_PER_TOKEN) {
    throw badRequest(
      `This token already has ${MAX_OPEN_PER_TOKEN} requests waiting. Approve, reject or let them expire first.`,
      429
    );
  }
  const id = newId();
  const digest = planDigest({ action, tokenId: token.id, plan });
  const r = await query(
    `INSERT INTO api_requests
       (id, token_id, token_name, action, schema_version, agency_suffixes, payload, plan, preview, plan_digest, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9::jsonb,$10, now() + ($11 || ' minutes')::interval)
     RETURNING *`,
    [
      id,
      token.id,
      token.name,
      action,
      SCHEMA_VERSION,
      agencySuffixes,
      JSON.stringify(payload),
      JSON.stringify(plan),
      JSON.stringify(preview),
      digest,
      String(PENDING_TTL_MINUTES),
    ]
  );
  return r.rows[0];
}

async function getRequest(id, { query = db.query } = {}) {
  const key = String(id || "").trim();
  if (!/^[a-f0-9]{32}$/.test(key)) return null;
  const r = await query("SELECT * FROM api_requests WHERE id = $1", [key]);
  return r.rows[0] || null;
}

async function listRequests({ status = "open", limit = 100 } = {}, { query = db.query } = {}) {
  const lim = Math.min(500, Math.max(1, Number(limit) || 100));
  if (status === "open") {
    // Executing requests always show, however old, so a stuck one is visible.
    const r = await query(
      `SELECT * FROM api_requests
        WHERE status = 'executing'
           OR (status IN ('pending', 'approved') AND expires_at > now() - interval '1 day')
        ORDER BY created_at DESC LIMIT $1`,
      [lim]
    );
    return r.rows;
  }
  const r = await query("SELECT * FROM api_requests ORDER BY created_at DESC LIMIT $1", [lim]);
  return r.rows;
}

/** Approve or reject a pending, unexpired request. Returns the row, or null if it wasn't pending. */
async function decide(id, { approve, decidedBy, note = null }, { query = db.query } = {}) {
  const r = await query(
    `UPDATE api_requests
        SET status = $2,
            decided_by = $3,
            decided_at = now(),
            decision_note = $4,
            -- The token gets a fresh window to run it from approval.
            expires_at = CASE WHEN $2 = 'approved' THEN now() + ($5 || ' minutes')::interval ELSE expires_at END
      WHERE id = $1 AND status = 'pending' AND expires_at > now()
      RETURNING *`,
    [id, approve ? "approved" : "rejected", decidedBy, note ? String(note).slice(0, 500) : null, String(APPROVED_TTL_MINUTES)]
  );
  return r.rows[0] || null;
}

/**
 * Atomically move an approved, unexpired request of this token to
 * "executing". Only one caller can win; returns the row or null.
 */
async function claimForExecute(id, tokenId, { query = db.query } = {}) {
  const r = await query(
    `UPDATE api_requests
        SET status = 'executing', executed_at = now(), heartbeat_at = now()
      WHERE id = $1 AND token_id = $2 AND status = 'approved' AND expires_at > now()
      RETURNING *`,
    [id, tokenId]
  );
  return r.rows[0] || null;
}

/** Record that a run is alive. False if it is no longer executing (e.g. marked failed). */
async function heartbeat(id, { query = db.query } = {}) {
  const r = await query(
    "UPDATE api_requests SET heartbeat_at = now() WHERE id = $1 AND status = 'executing' RETURNING id",
    [id]
  );
  return r.rows.length > 0;
}

// error is shown to the token; errorDetail only to portal reviewers.
async function finish(id, { ok, result = null, error = null, errorDetail = null }, { query = db.query } = {}) {
  const r = await query(
    `UPDATE api_requests
        SET status = $2, result = $3::jsonb, error = $4, error_detail = $5, finished_at = now()
      WHERE id = $1 AND status = 'executing'
      RETURNING *`,
    [
      id,
      ok ? "done" : "failed",
      result == null ? null : JSON.stringify(result),
      error ? String(error).slice(0, 2000) : null,
      errorDetail ? String(errorDetail).slice(0, 8000) : null,
    ]
  );
  return r.rows[0] || null;
}

/**
 * Let an admin close out a request left "executing" by a crash. It is marked
 * failed, never re-run: some of its changes may already have happened.
 */
async function markStuckFailed(id, { by }, { query = db.query } = {}) {
  const r = await query(
    `UPDATE api_requests
        SET status = 'failed', finished_at = now(),
            error = $2, error_detail = $4
      WHERE id = $1 AND status = 'executing'
        AND COALESCE(heartbeat_at, executed_at) < now() - ($3 || ' minutes')::interval
      RETURNING *`,
    [
      id,
      // Token-visible, so no admin name here.
      "Marked failed by a portal admin after it stopped while running. Some changes may have been made; check before proposing it again.",
      String(STUCK_AFTER_MINUTES),
      `Marked failed by ${String(by || "an admin").slice(0, 100)}.`,
    ]
  );
  return r.rows[0] || null;
}

module.exports = {
  SCHEMA_VERSION,
  HEARTBEAT_MS,
  STUCK_AFTER_MINUTES,
  PENDING_TTL_MINUTES,
  APPROVED_TTL_MINUTES,
  MAX_OPEN_PER_TOKEN,
  canonicalJson,
  planDigest,
  effectiveStatus,
  toTokenView,
  toReviewView,
  createRequest,
  getRequest,
  listRequests,
  decide,
  claimForExecute,
  heartbeat,
  finish,
  markStuckFailed,
};
