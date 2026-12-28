// routes/apiV1.routes.js
//
// Token-authenticated API for scripts and local AI agents (see
// docs/API-AND-MCP.md and tools/mcp-server). Mounted at /api/v1 behind
// services/apiTokenAuth.middleware.js.
//
// Reads answer directly. Writes never do: a validate endpoint runs every
// check, writes nothing, and records a pending request. A person approves it
// in the portal (Server Settings > API Requests); only then can the token run
// it with POST /requests/:id/execute, which re-runs every check and refuses
// if the result differs from what was approved.
//
// Other guard rails: tokens are never global admins and act as agency admins
// for their own agencies only; users created here are always regular users,
// with an email and no caller-chosen password; agency and mutual aid writes
// need their own token flags; passwords are never returned.

const express = require("express");
const router = express.Router();

const users = require("../services/users.service");
const accessSvc = require("../services/access.service");
const agenciesStore = require("../services/agencies.service");
const mutualAid = require("../services/mutualAid.service");
const permsSvc = require("../services/permissions.service");
const apiRequests = require("../services/apiRequests.service");
const apiActions = require("../services/apiActions.service");
const { publicApiMessage, adminErrorDetail } = require("../services/apiPublicError");
const usersRoutes = require("./users.routes");

function errMessage(err) {
  return publicApiMessage(err);
}

function requestInfo(req) {
  return { method: req.method, path: req.originalUrl || req.path, ip: req.ip };
}

function hasPerm(req, permissionId) {
  const eff = req.effectivePermissionSet;
  return !!(eff && permsSvc.can(eff, permissionId));
}

function requirePerm(permissionId) {
  return (req, res, next) => {
    if (!hasPerm(req, permissionId)) return res.status(403).json({ error: "This token is not allowed to do that." });
    return next();
  };
}

/** Token flag and portal permission an action needs; null when allowed. */
function actionDenied(req, def) {
  if (def.perm && !hasPerm(req, def.perm)) return "This token is not allowed to do that.";
  if (def.flag && !req.authentikUser?.apiToken?.[def.flag]) return def.flagMessage;
  return null;
}

function agencySummary(a) {
  return {
    name: a.name,
    suffix: a.suffix,
    abbreviation: a.groupPrefix || null,
    county: a.county || null,
    countyAbbrev: a.countyAbbrev || null,
    state: a.state || null,
    type: a.type || null,
    color: a.color || null,
    regionId: a.regionId || null,
    active: a.isActive !== false,
    usernameTokenPlacement: a.usernameTokenPlacement || "suffix",
  };
}

function templateSummaries(suffix) {
  return users.getTemplatesForAgency(suffix).map((t) => ({
    name: t.name,
    role: t.role,
    isDefault: !!t.isDefault,
    groups: t.groups,
  }));
}

// Allowlist, not a denylist: stored items carry the login password and an
// enrollmentQr whose URL embeds it, and new secret fields may be added later.
const MUTUAL_AID_PUBLIC_FIELDS = [
  "id", "type", "title", "groupId", "groupName", "groupMode", "username",
  "expireEnabled", "expireAt", "createdAt", "updatedAt", "delegatedAgencySuffixes",
  "canEdit", "canDelegate", "certStatusKnown", "activeUserCount", "certStatus", "certStatusLabel",
];

function publicMutualAid(item) {
  if (!item || typeof item !== "object") return null;
  const out = {};
  for (const k of MUTUAL_AID_PUBLIC_FIELDS) {
    if (item[k] !== undefined) out[k] = item[k];
  }
  return out;
}

const APPROVAL_HINT =
  "Nothing has been changed. A person must approve this request in TAK Portal (Server Settings > API Requests); " +
  "then call POST /api/v1/requests/:id/execute. Check progress with GET /api/v1/requests/:id.";

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

router.get("/me", (req, res) => {
  const u = req.authentikUser;
  const agencies = agenciesStore.load();
  const allowed = new Set(u.allowedAgencySuffixes || []);
  const t = u.apiToken || {};
  // Only what the token needs about itself: not who made it or where it was last used.
  res.json({
    token: {
      id: t.id,
      name: t.name,
      allAgencies: !!t.allAgencies,
      expiresAt: t.expiresAt || null,
      permissions: {
        canCreateAgencies: !!t.canCreateAgencies,
        canCreateMutualAid: !!t.canCreateMutualAid,
        canCreateGroups: !!t.canCreateGroups,
        canCreateTemplates: !!t.canCreateTemplates,
        canSetDefaultTemplate: !!t.canSetDefaultTemplate,
        canUseSharedGroups: !!t.canUseSharedGroups,
        canCreateSharedGroups: !!t.canCreateSharedGroups,
        canAssignSharedGroups: !!t.canAssignSharedGroups,
        canAssignGroups: !!t.canAssignGroups,
      },
    },
    actingAs: u.displayName,
    agencies: agencies
      .filter((a) => allowed.has(accessSvc.normalizeSuffix(a?.suffix)))
      .map((a) => ({ name: a.name, suffix: a.suffix, abbreviation: a.groupPrefix || null })),
  });
});

// Agencies the token can see, with their user templates.
router.get("/agencies", (req, res) => {
  const visible = accessSvc.filterAgenciesForUser(req.authentikUser, agenciesStore.load());
  const includeTemplates = String(req.query.templates || "true").toLowerCase() !== "false";
  res.json(
    visible.map((a) => ({
      ...agencySummary(a),
      ...(includeTemplates ? { templates: templateSummaries(a.suffix) } : {}),
    }))
  );
});

router.get("/agencies/:ref/templates", (req, res) => {
  // Only visible agencies are searched, so out-of-scope and missing look the same.
  const visible = accessSvc.filterAgenciesForUser(req.authentikUser, agenciesStore.load());
  const resolved = apiActions.resolveAgency(req.params.ref, visible);
  if (resolved.error || !accessSvc.isSuffixAllowed(req.authentikUser, resolved.agency.suffix)) {
    return res.status(404).json({ error: resolved.error || "Agency not found." });
  }
  return res.json(templateSummaries(resolved.agency.suffix));
});

router.get("/users/search", requirePerm("page.users"), (req, res, next) => {
  // Reuse the Users page search (agency scoping included).
  req.url = "/search" + (req.url.includes("?") ? req.url.slice(req.url.indexOf("?")) : "");
  return usersRoutes(req, res, next);
});

// Groups the token can see, with whether the API may write to each one.
router.get("/groups", requirePerm("page.groups"), async (req, res) => {
  try {
    const groupsSvc = require("../services/groups.service");
    const { publicGroup, isListable, listSharedGroups } = require("../services/apiGroupActions.service");
    const pageSize = Math.min(Math.max(parseInt(req.query.pageSize, 10) || 50, 1), 100);
    const page = Math.min(Math.max(parseInt(req.query.page, 10) || 1, 1), 1000);
    const q = String(req.query.q || "").slice(0, 100);
    const scope = String(req.query.scope || "all");
    // Shared channels aren't in an agency admin's list, so a token that may
    // work with them asks for them by scope.
    const sharedOnly = scope === "shared";
    const t = req.authentikUser?.apiToken || {};
    if (sharedOnly && !t.canUseSharedGroups && !t.canCreateSharedGroups && !t.canAssignSharedGroups) {
      return res.status(403).json({ error: "This token has no shared group permission." });
    }
    const out = sharedOnly
      ? await listSharedGroups({ q, page, pageSize })
      : await groupsSvc.searchGroupsForAuthUser(req.authentikUser, { q, scope, page, pageSize, includeMutualAid: false });
    const agencies = agenciesStore.load();
    // Private and mutual aid groups are removed from each page, so a page can
    // hold fewer than pageSize groups and no total is given; follow hasNext.
    return res.json({
      groups: (out.groups || []).filter((g) => isListable(g, agencies)).map((g) => publicGroup(g, req.authentikUser, agencies)),
      page: Number(out.page || page),
      pageSize,
      hasNext: !!out.hasNext,
    });
  } catch (err) {
    return res.status(500).json({ error: errMessage(err) });
  }
});

router.get("/mutual-aid", requirePerm("page.mutual_aid"), async (req, res) => {
  try {
    const items = await mutualAid.listForUserWithCertStatus(req.authentikUser);
    return res.json((items || []).map(publicMutualAid));
  } catch (err) {
    return res.status(500).json({ error: errMessage(err) });
  }
});

// ---------------------------------------------------------------------------
// Writes: validate and propose
// ---------------------------------------------------------------------------

function propose(action) {
  const def = apiActions.ACTIONS[action];
  return async (req, res) => {
    const denied = actionDenied(req, def);
    if (denied) return res.status(403).json({ error: denied });
    const authUser = req.authentikUser;
    let v;
    try {
      v = await def.validate(req.body || {}, authUser);
    } catch (err) {
      return res.status(err.statusCode || 400).json({ ok: false, error: errMessage(err) });
    }
    if (!v.ok) {
      return res.json({ ok: false, requestId: null, preview: v.preview, message: "Nothing to approve; fix the errors and validate again." });
    }
    try {
      const row = await apiRequests.createRequest({
        token: authUser.apiToken,
        action,
        payload: v.payload,
        plan: v.plan,
        preview: v.preview,
        agencySuffixes: v.agencySuffixes,
      });
      return res.json({
        ok: true,
        requestId: row.id,
        status: "pending",
        expiresAt: row.expires_at,
        preview: v.preview,
        message: APPROVAL_HINT,
      });
    } catch (err) {
      return res.status(err.statusCode || 500).json({ ok: false, error: errMessage(err) });
    }
  };
}

function needsApproval(validatePath) {
  return (req, res) =>
    res.status(410).json({
      error: `Direct creation was removed. Call POST /api/v1${validatePath}, have a person approve the request in the portal, then POST /api/v1/requests/:id/execute.`,
    });
}

router.post("/users/validate", propose("create_users"));
router.post("/users", needsApproval("/users/validate"));
router.post("/agencies/validate", propose("create_agency"));
router.post("/agencies", needsApproval("/agencies/validate"));
router.post("/mutual-aid/validate", propose("create_mutual_aid"));
router.post("/mutual-aid", needsApproval("/mutual-aid/validate"));
router.post("/groups/validate", propose("create_group"));
router.post("/shared-groups/validate", propose("create_shared_group"));
router.post("/templates/validate", propose("create_template"));
router.post("/group-members/validate", propose("add_group_members"));

// ---------------------------------------------------------------------------
// Requests: status and execute
// ---------------------------------------------------------------------------

async function ownRequest(req) {
  const row = await apiRequests.getRequest(req.params.id);
  // Another token's request looks the same as a missing one.
  if (!row || row.token_id !== req.authentikUser?.apiToken?.id) return null;
  return row;
}

router.get("/requests/:id", async (req, res) => {
  try {
    const row = await ownRequest(req);
    if (!row) return res.status(404).json({ error: "Request not found." });
    return res.json(apiRequests.toTokenView(row));
  } catch (err) {
    return res.status(500).json({ error: errMessage(err) });
  }
});

router.post("/requests/:id/execute", async (req, res) => {
  const authUser = req.authentikUser;
  let row;
  try {
    row = await ownRequest(req);
  } catch (err) {
    return res.status(500).json({ error: errMessage(err) });
  }
  if (!row) return res.status(404).json({ error: "Request not found." });
  const status = apiRequests.effectiveStatus(row);
  if (status !== "approved") {
    const why = {
      pending: "It has not been approved yet. Ask a person to approve it in the portal, then try again.",
      rejected: "It was rejected in the portal.",
      expired: "It expired. Validate again to make a new request.",
      executing: "It is already running.",
      done: "It already ran.",
      failed: "It already ran and failed.",
    }[status];
    return res.status(409).json({ error: `Request is ${status}. ${why || ""}`.trim(), status });
  }

  const def = apiActions.ACTIONS[row.action];
  if (!def) return res.status(400).json({ error: "Unknown action." });
  if (Number(row.schema_version) !== apiRequests.SCHEMA_VERSION) {
    return res.status(409).json({ error: "This request was made by an older portal version. Validate again to make a new request." });
  }
  const denied = actionDenied(req, def);
  if (denied) return res.status(403).json({ error: denied });

  // Exactly one caller moves it to "executing".
  const claimed = await apiRequests.claimForExecute(row.id, authUser.apiToken.id).catch(() => null);
  if (!claimed) return res.status(409).json({ error: "Request is no longer approved (already run, or expired)." });

  // Keep the run visibly alive so it can't be mistaken for a stuck one.
  const beat = setInterval(() => apiRequests.heartbeat(claimed.id).catch(() => {}), apiRequests.HEARTBEAT_MS);
  if (typeof beat.unref === "function") beat.unref();
  try {
    // Re-run every check against current data; the plan must match what was approved.
    const v = await def.validate(claimed.payload, authUser);
    const digest = v.ok
      ? apiRequests.planDigest({ action: claimed.action, tokenId: claimed.token_id, plan: v.plan })
      : null;
    if (!v.ok || digest !== claimed.plan_digest) {
      const msg = "Something changed since this request was approved (for example a username or email was taken, or a template changed). Nothing was changed; validate again to make a new request.";
      await apiRequests.finish(claimed.id, { ok: false, error: msg, result: { preview: v.preview } });
      return res.status(409).json({ error: msg, preview: v.preview });
    }
    let result = await def.execute(claimed.payload, v.plan, authUser, {
      request: requestInfo(req),
      requestId: claimed.id,
      approvedBy: claimed.decided_by,
      // Heartbeat between steps; false means an admin marked it failed, so stop.
      stillRunning: () => apiRequests.heartbeat(claimed.id).catch(() => false),
    });
    // Per-row raw errors are for reviewers only.
    const { adminErrors, ...publicResult } = result || {};
    result = publicResult;
    // A batch where no row was created is a failure, not "done".
    const ok = !result?.nothingDone;
    await apiRequests.finish(claimed.id, {
      ok,
      result,
      error: ok ? null : "No rows were created; see the result for each row's reason.",
      errorDetail: adminErrors?.length ? adminErrors.join("\n") : null,
    });
    // Re-read: if an admin marked it failed meanwhile, finish() didn't apply.
    const latest = await apiRequests.getRequest(claimed.id).catch(() => null);
    return res.json({ ...apiRequests.toTokenView(latest || claimed), result });
  } catch (err) {
    let msg = publicApiMessage(err, { strict: true });
    // Agency and mutual aid creation span several systems and aren't atomic.
    if (claimed.action !== "create_users") {
      msg += " Some parts may already exist (for example groups); check the Agencies, Mutual Aid and Groups pages before trying again.";
    }
    await apiRequests.finish(claimed.id, { ok: false, error: msg, errorDetail: adminErrorDetail(err) }).catch(() => {});
    return res.status(err.statusCode || 400).json({ error: msg });
  } finally {
    clearInterval(beat);
  }
});

router.use((req, res) => res.status(404).json({ error: "Unknown API endpoint." }));

// eslint-disable-next-line no-unused-vars
router.use((err, req, res, next) => {
  res.status(500).json({ error: errMessage(err) });
});

module.exports = router;
module.exports._internal = { publicMutualAid };
