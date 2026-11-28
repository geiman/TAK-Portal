// routes/apiRequestsAdmin.routes.js
// Global-admin review of writes proposed by API tokens
// (Server Settings > API Requests). Mounted at /api/settings/api-requests.
// Approval needs a real portal session; a token can never approve.

const express = require("express");
const router = express.Router();
const apiRequests = require("../services/apiRequests.service");
const auditSvc = require("../services/auditLog.service");

function actorName(req) {
  const u = req.authentikUser;
  return u ? u.username || u.displayName || null : null;
}

function requestInfo(req) {
  return { method: req.method, path: req.originalUrl || req.path, ip: req.ip };
}

router.get("/", async (req, res) => {
  try {
    const status = req.query.status === "all" ? "all" : "open";
    const rows = await apiRequests.listRequests({ status });
    return res.json({ items: rows.map(apiRequests.toReviewView) });
  } catch (err) {
    return res.status(500).json({ error: err?.message || "Failed to list requests" });
  }
});

async function decide(req, res, approve) {
  try {
    // Belt and braces: the token API strips identity, but never let a token decide.
    if (req.authentikUser?.isApiToken) return res.status(403).json({ error: "Forbidden" });
    const note = typeof req.body?.note === "string" ? req.body.note : null;
    const row = await apiRequests.decide(req.params.id, { approve, decidedBy: actorName(req), note });
    if (!row) return res.status(409).json({ error: "Request is not pending (already decided, or expired)." });
    auditSvc.logEvent({
      actor: req.authentikUser,
      request: requestInfo(req),
      action: approve ? "API_REQUEST_APPROVED" : "API_REQUEST_REJECTED",
      targetType: "api_request",
      targetId: row.id,
      details: {
        summary: `${approve ? "Approved" : "Rejected"} ${row.action} from API token "${row.token_name}".`,
        action: row.action,
        api_token: row.token_name,
        plan_digest: row.plan_digest,
        note: row.decision_note,
      },
    });
    return res.json({ ok: true, item: apiRequests.toReviewView(row) });
  } catch (err) {
    return res.status(500).json({ error: err?.message || "Failed to update request" });
  }
}

router.post("/:id/approve", (req, res) => decide(req, res, true));
router.post("/:id/reject", (req, res) => decide(req, res, false));

router.post("/:id/mark-failed", async (req, res) => {
  try {
    const row = await apiRequests.markStuckFailed(req.params.id, { by: actorName(req) });
    if (!row) {
      return res.status(409).json({
        error: `Only a request that has been running for over ${apiRequests.STUCK_AFTER_MINUTES} minutes can be marked failed.`,
      });
    }
    auditSvc.logEvent({
      actor: req.authentikUser,
      request: requestInfo(req),
      action: "API_REQUEST_MARKED_FAILED",
      targetType: "api_request",
      targetId: row.id,
      details: { summary: `Marked stuck ${row.action} from API token "${row.token_name}" as failed.`, action: row.action },
    });
    return res.json({ ok: true, item: apiRequests.toReviewView(row) });
  } catch (err) {
    return res.status(500).json({ error: err?.message || "Failed to update request" });
  }
});

module.exports = router;
