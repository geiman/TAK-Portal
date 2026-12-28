// services/apiActions.service.js
//
// Writes the token API can propose. Each action has:
//   validate(payload, authUser) -> { ok, plan, preview, agencySuffixes }
//     runs every check and writes nothing; `plan` is the exact effective
//     change (resolved usernames, group IDs, ...) that a person approves.
//   execute(payload, plan, authUser, ctx) -> result
//     makes the change. Only called after the request was approved and a
//     fresh validate produced the same plan digest.
//
// Payloads come from an LLM reading outside email and spreadsheets, so they
// are treated as hostile: fields are allowlisted and every check is server-side.

const crypto = require("crypto");
const users = require("./users.service");
const accessSvc = require("./access.service");
const agenciesStore = require("./agencies.service");
const mutualAid = require("./mutualAid.service");
const { publicApiMessage, adminErrorDetail } = require("./apiPublicError");
const auditSvc = require("./auditLog.service");
const auditDetails = require("./auditDetails.service");
const apiTokens = require("./apiTokens.service");
const groupPolicy = require("./groupPolicy.service");
const directoryRepo = require("./directoryRepo.service");

const MAX_BATCH = 200;
const MAX_FIELD_LENGTH = 256;

function fail(message, statusCode = 400) {
  return require("./apiPublicError").publicError(message, statusCode);
}

// ---------------------------------------------------------------------------
// Agency resolution: accept suffix, abbreviation (group prefix) or full name.
// Callers pass only the agencies the token can see, so an out-of-scope agency
// reads as "not found" and its name never appears in an error.
// ---------------------------------------------------------------------------
function resolveAgency(ref, agencies, { suffixOnly = false } = {}) {
  const key = String(ref || "").trim().toLowerCase();
  if (!key) return { error: "Agency is required." };
  const list = Array.isArray(agencies) ? agencies : [];
  const fields = suffixOnly ? ["suffix"] : ["suffix", "groupPrefix", "name"];
  // Collect across every field: "rcso" could be one agency's suffix and
  // another's abbreviation, and picking either silently would be a guess.
  const matches = list.filter((a) => fields.some((f) => String(a?.[f] || "").trim().toLowerCase() === key));
  if (matches.length === 1) return { agency: matches[0] };
  if (matches.length > 1) {
    return { error: `Agency "${ref}" matches more than one agency; send agencySuffix instead.` };
  }
  return { error: `Agency "${ref}" not found.` };
}

function visibleAgencies(authUser, agencies) {
  return accessSvc.filterAgenciesForUser(authUser, agencies);
}

// ---------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------
const USER_FIELDS = [
  "agency", "agencySuffix", "agencyAbbreviation", "template", "templateName", "permissions",
  "badge", "badgeNumber", "username", "firstName", "lastName", "email", "password",
  "radioCallsign", "role",
];

function buildUserPayload(raw, authUser, agencies) {
  const r = raw && typeof raw === "object" ? raw : {};
  for (const f of USER_FIELDS) {
    const v = r[f];
    if (v == null) continue;
    if (typeof v !== "string" && typeof v !== "number") return { error: `${f} must be text.` };
    if (String(v).length > MAX_FIELD_LENGTH) {
      return { error: `${f} must be ${MAX_FIELD_LENGTH} characters or fewer.` };
    }
  }
  // A caller-chosen password would let a hostile spreadsheet create an account
  // whose password the attacker knows. Users set their own from the email.
  if (r.password != null && String(r.password) !== "") {
    return { error: "The API does not accept passwords; the user sets one from the onboarding email." };
  }
  if (!String(r.email ?? "").trim()) {
    return { error: "Email is required; the user sets their password from the onboarding email." };
  }

  const resolved =
    r.agencySuffix != null
      ? resolveAgency(r.agencySuffix, visibleAgencies(authUser, agencies), { suffixOnly: true })
      : resolveAgency(r.agency ?? r.agencyAbbreviation, visibleAgencies(authUser, agencies));
  if (resolved.error) return { error: resolved.error };
  const agency = resolved.agency;
  if (!accessSvc.isSuffixAllowed(authUser, agency.suffix)) return { error: "Agency not found." };

  let template = String(r.template ?? r.templateName ?? "").trim();
  if (!template) {
    const tpls = users.getTemplatesForAgency(agency.suffix);
    const def = tpls.find((t) => t.isDefault) || (tpls.length === 1 ? tpls[0] : null);
    if (!def) {
      const names = tpls.map((t) => t.name).filter(Boolean);
      return {
        error: names.length
          ? `Template is required for ${agency.name}. Options: ${names.join(", ")}`
          : `Agency ${agency.name} has no templates; create one in the portal first.`,
      };
    }
    template = def.name;
  }
  if (template.toLowerCase() === "manual group selection") {
    return { error: "Manual group selection is not available through the API; use a template." };
  }

  const permissions = String(r.permissions || "user").trim().toLowerCase();
  if (permissions && permissions !== "user") {
    return { error: "The API only creates regular users. Grant admin roles in the portal." };
  }

  // Same ATAK role list CSV import enforces, so a row can't store an unknown role label.
  // ?? not ||, so a numeric 0 is checked rather than read as "no role".
  const roleRaw = String(r.role ?? "");
  const role = users.resolveAllowedTakRoleInput(roleRaw);
  if (!role.ok) {
    return { error: `Invalid role "${roleRaw.trim()}". Expected one of: ${users.ALLOWED_TAK_ROLES.join(", ")}` };
  }

  return {
    payload: {
      badge: r.badge ?? r.badgeNumber ?? r.username,
      agencySuffix: agency.suffix,
      firstName: r.firstName,
      lastName: r.lastName,
      email: r.email,
      radioCallsign: r.radioCallsign,
      templateIndex: template,
      role: role.role || undefined,
      permissions: "user",
    },
  };
}

function rowsFromBody(body) {
  if (Array.isArray(body?.users)) return body.users;
  if (Array.isArray(body)) return body;
  if (body && typeof body === "object" && Object.keys(body).length) return [body];
  return [];
}

function createdByFor(authUser) {
  return { username: authUser.username, displayName: authUser.displayName || authUser.username };
}

function userOpts(authUser) {
  return {
    createdBy: createdByFor(authUser),
    creationMethod: "api",
    allowAllAgencies: false,
    allowedAgencySuffixesForAssign: authUser.allowedAgencySuffixes || [],
  };
}

// Only the fields a person needs to judge the row; the raw input is kept apart.
const USER_INPUT_FIELDS = ["badge", "badgeNumber", "username", "agency", "agencySuffix", "agencyAbbreviation",
  "firstName", "lastName", "email", "template", "templateName", "radioCallsign", "role", "permissions"];

// The template's groups must pass the API group policy; checked at validate
// and again right before each row is written.
async function checkRowGroups(groupIds, authUser, agencies) {
  const ids = Array.isArray(groupIds) ? groupIds : [];
  const groups = ids.length ? await directoryRepo.getGroupsByPks(ids) : [];
  return groupPolicy.checkUserGroupsForApi(ids, groups, authUser, { agencies });
}

// Run by createUser inside its transaction, right before the membership
// write, on share-locked group rows: a group made private or admin after the
// earlier checks is refused here rather than assigned.
function groupGuardFor(authUser) {
  return async (groupIds, client) => {
    const groups = await directoryRepo.getGroupsByPksForShare(groupIds, client);
    const res = groupPolicy.checkUserGroupsForApi(groupIds, groups, authUser, { agencies: agenciesStore.load() });
    if (res.errors.length) {
      const e = new Error(res.errors.join(" "));
      e.code = "GROUP_POLICY";
      throw e;
    }
  };
}

// The existing account's username is shown only if the token could see it.
async function redactEmailConflict(err, authUser) {
  if (err?.code !== "EMAIL_ALREADY_EXISTS") return err;
  let visible = false;
  try {
    const existing = err.existingUsername ? await directoryRepo.getUserByUsername(err.existingUsername) : null;
    visible =
      !!existing?.agency &&
      accessSvc.isSuffixAllowed(authUser, existing.agency) &&
      !require("./portalHidden.util").isUserHidden(existing);
  } catch (_) {
    visible = false;
  }
  if (visible) return err;
  const e = new Error("A user with this email address already exists.");
  e.code = err.code;
  return e;
}

function pickUserInput(raw) {
  const out = {};
  for (const f of USER_INPUT_FIELDS) if (raw && raw[f] != null) out[f] = raw[f];
  return out;
}

async function validateUsers(body, authUser) {
  const rows = rowsFromBody(body);
  if (!rows.length) throw fail("Send { users: [ ... ] } with at least one user.");
  if (rows.length > MAX_BATCH) throw fail(`At most ${MAX_BATCH} users per request.`);

  const agencies = agenciesStore.load();
  const seenUsernames = new Map();
  const seenEmails = new Map();
  const results = [];
  const okInputs = [];
  const planRows = [];
  const suffixes = new Set();

  for (let i = 0; i < rows.length; i++) {
    const out = { index: i, ok: false };
    try {
      const built = buildUserPayload(rows[i], authUser, agencies);
      if (built.error) throw new Error(built.error);
      const check = await users.createUser(built.payload, { dryRun: true, ...userOpts(authUser) }).catch(async (e) => {
        throw await redactEmailConflict(e, authUser);
      });
      const groupCheck = await checkRowGroups(check.effect.groupIds, authUser, agencies);
      if (groupCheck.errors.length) throw new Error(groupCheck.errors.join(" "));
      const uname = String(check.preview.username || "").toLowerCase();
      const mail = String(check.preview.email || "").trim().toLowerCase();
      if (seenUsernames.has(uname)) {
        throw new Error(`Same username as row ${seenUsernames.get(uname)} in this request (${check.preview.username}).`);
      }
      if (mail && seenEmails.has(mail)) {
        throw new Error(`Same email as row ${seenEmails.get(mail)} in this request (${check.preview.email}).`);
      }
      seenUsernames.set(uname, i);
      if (mail) seenEmails.set(mail, i);
      suffixes.add(check.preview.agencySuffix);
      okInputs.push(pickUserInput(rows[i]));
      // The full effect createUser would write: every stored attribute and
      // group ID. Execute refuses any row whose effect differs.
      planRows.push(check.effect);
      Object.assign(out, {
        ok: true,
        username: check.preview.username,
        preview: { ...check.preview, password: undefined, sharedGroups: groupCheck.shared },
        warnings: [
          ...(Array.isArray(check.warnings) ? check.warnings : []),
          ...(groupCheck.shared.length
            ? [`Also joins shared groups no agency owns: ${groupCheck.shared.map((g) => g.name).join(", ")}.`]
            : []),
        ],
      });
    } catch (err) {
      out.error = publicApiMessage(err);
    }
    results.push(out);
  }

  const okCount = results.filter((r) => r.ok).length;
  return {
    ok: okCount > 0,
    // Only rows that passed are proposed; execute revalidates exactly these.
    payload: { users: okInputs },
    plan: { users: planRows },
    preview: { total: results.length, ok: okCount, failed: results.length - okCount, results },
    agencySuffixes: [...suffixes].sort(),
  };
}

async function executeUsers(payload, plan, authUser, ctx) {
  const rows = rowsFromBody(payload);
  const agencies = agenciesStore.load();
  const results = [];
  const adminErrors = [];
  for (let i = 0; i < rows.length; i++) {
    const out = { index: i, ok: false, username: plan.users[i]?.username };
    // A revoked token, or an admin marking the run failed, stops the batch mid-way.
    const stopReason = !(await apiTokens.isTokenActive(authUser.apiToken?.id))
      ? "token revoked or expired"
      : ctx.stillRunning && !(await ctx.stillRunning())
      ? "request was marked failed"
      : null;
    if (stopReason) {
      out.error = `Stopped: ${stopReason}.`;
      results.push(out);
      for (let j = i + 1; j < rows.length; j++) {
        results.push({ index: j, ok: false, username: plan.users[j]?.username, error: `Not run: ${stopReason}.` });
      }
      break;
    }
    try {
      const built = buildUserPayload(rows[i], authUser, agencies);
      if (built.error) throw fail(built.error);
      // A group marked private or admin after approval is refused here too.
      const groupCheck = await checkRowGroups(plan.users[i]?.groupIds, authUser, agencies);
      if (groupCheck.errors.length) throw fail(groupCheck.errors.join(" "), 409);
      const result = await users.createUser(built.payload, {
        ...userOpts(authUser),
        // Like CSV import: queue the Authentik sync for batches instead of
        // waiting up to 8s per user.
        bulk: rows.length > 1,
        // Re-checked at the moment of writing, so a template edited after the
        // digest check (or between rows) can't change what this row gets.
        expectedEffect: plan.users[i],
        groupGuard: groupGuardFor(authUser),
        auditInTx: ({ user, groups }, client) =>
          auditSvc.logEventDurable(
            {
              actor: authUser,
              request: ctx.request,
              action: "CREATE_USER",
              targetType: "user",
              targetId: String(user?.uuid || user?.id || user?.pk || ""),
              details: {
                username: user?.username,
                email: user?.email,
                name: user?.name,
                groups: (groups || []).map((g) => g?.name).filter(Boolean),
                created_method: "api",
                api_token: authUser.apiToken?.name,
                api_request: ctx.requestId,
                approved_by: ctx.approvedBy,
              },
            },
            client
          ),
      }).catch(async (e) => {
        throw await redactEmailConflict(e, authUser);
      });
      Object.assign(out, {
        ok: true,
        username: result?.user?.username || out.username,
        syncPending: rows.length > 1 ? true : !!result?.syncPending,
      });
    } catch (err) {
      out.error = publicApiMessage(err, { strict: true });
      adminErrors.push(`Row ${i + 1} (${out.username || "?"}): ${adminErrorDetail(err)}`);
    }
    results.push(out);
  }
  const okCount = results.filter((r) => r.ok).length;
  // adminErrors is stripped by the route before anything reaches the token.
  return { total: results.length, ok: okCount, failed: results.length - okCount, results, nothingDone: okCount === 0, adminErrors };
}

// ---------------------------------------------------------------------------
// Agencies
// ---------------------------------------------------------------------------
// Allowlist for the API only (the UI's normalizeAgency stays as is): no
// allowedAdminGroupIds, adminGroups, isActive, disabled users or
// sourceUserRequestId from a caller driven by outside email.
const AGENCY_FIELDS = [
  "name", "type", "county", "countyAbbrev", "state", "suffix", "groupPrefix", "color",
  "stateFederalAgency", "usernameTokenPlacement", "regionId",
];

function pickAgencyInput(body) {
  const out = {};
  for (const f of AGENCY_FIELDS) {
    const v = body?.[f];
    if (v == null) continue;
    if (f === "stateFederalAgency") {
      if (typeof v !== "boolean") throw fail("stateFederalAgency must be true or false.");
    } else if (typeof v !== "string" || v.length > MAX_FIELD_LENGTH) {
      throw fail(`${f} must be text of at most ${MAX_FIELD_LENGTH} characters.`);
    }
    out[f] = v;
  }
  return out;
}

async function validateAgency(body) {
  const agenciesRoutes = require("../routes/agencies.routes");
  const input = pickAgencyInput(body);
  const result = await agenciesRoutes.createAgencyFromPayload(input, { dryRun: true });
  const a = result.preview || {};
  // The groups, admin group and Data Sync settings are part of what's
  // approved: a settings change after approval invalidates it.
  const effects = agenciesRoutes.describeAgencyCreateEffects(a);
  return {
    ok: true,
    payload: input,
    plan: { agency: a, effects },
    preview: { agency: a, effects },
    agencySuffixes: [String(a.suffix || "").toLowerCase()].filter(Boolean),
  };
}

// Agency and mutual aid creates touch Authentik, TAK and the JSON stores, so
// they can't be one transaction. A STARTED event is stored before the first
// change (if it can't be, nothing runs), and COMPLETED or FAILED after, so
// the audit log shows every run that may have changed something.
async function withRunAudit(base, fn) {
  const event = (suffix, extra = {}) => ({
    ...base,
    action: `${base.action}_${suffix}`,
    details: { ...base.details, ...extra },
  });
  await auditSvc.logEventDurable(event("STARTED"));
  let result;
  try {
    result = await fn();
  } catch (err) {
    await recordRunEnd(event("FAILED", { error: String(err?.message || err).slice(0, 1000), code: err?.code || null }));
    throw err;
  }
  await recordRunEnd(event("COMPLETED"));
  return result;
}

// The change already happened (or failed), so this can't undo anything: it
// retries a database blip, then warns. The api_requests row keeps the final
// state either way.
async function recordRunEnd(event, { attempts = 3, delayMs = 500 } = {}) {
  // One ID for every attempt: if an insert committed but its reply was lost,
  // the retry finds that row instead of storing a second copy.
  const ev = { ...event, id: crypto.randomUUID() };
  for (let i = 1; i <= attempts; i++) {
    try {
      await auditSvc.logEventDurable(ev, null, { retryOf: i > 1 });
      return true;
    } catch (e) {
      if (i === attempts) {
        console.warn(`[audit] could not record ${ev.action} for ${ev.details?.api_request}:`, e?.message || e);
        return false;
      }
      await new Promise((r) => setTimeout(r, delayMs * i));
    }
  }
  return false;
}

function runAuditBase(action, targetType, targetId, authUser, ctx, details) {
  return {
    actor: authUser,
    request: ctx.request,
    action,
    targetType,
    targetId,
    details: { ...details, api_token: authUser.apiToken?.name, api_request: ctx.requestId, approved_by: ctx.approvedBy },
  };
}

async function executeAgency(payload, plan, authUser, ctx) {
  const agenciesRoutes = require("../routes/agencies.routes");
  const base = runAuditBase("API_CREATE_AGENCY", "agency", String(plan.agency?.suffix || ""), authUser, ctx, {
    name: plan.agency?.name,
    suffix: plan.agency?.suffix,
  });
  const result = await withRunAudit(base, () =>
    agenciesRoutes.createAgencyFromPayload(pickAgencyInput(payload), {
      actor: authUser,
      request: ctx.request,
      auditDetails: { api_token: authUser.apiToken?.name, api_request: ctx.requestId, approved_by: ctx.approvedBy },
      expectedPlan: plan,
      stillRunning: ctx.stillRunning,
    })
  );
  return { agency: plan.agency.name, suffix: plan.agency.suffix, mainGroup: result?.mainGroup || null };
}

// ---------------------------------------------------------------------------
// Mutual aid
// ---------------------------------------------------------------------------
function pickMutualAidInput(body) {
  const out = {};
  for (const f of ["type", "title", "expireAt"]) {
    const v = body?.[f];
    if (v == null) continue;
    if (typeof v !== "string" || v.length > MAX_FIELD_LENGTH) throw fail(`${f} must be text.`);
    out[f] = v;
  }
  if (body?.expireEnabled != null) {
    if (typeof body.expireEnabled !== "boolean") throw fail("expireEnabled must be true or false.");
    out.expireEnabled = body.expireEnabled;
  }
  return out;
}

async function validateMutualAid(body) {
  const input = pickMutualAidInput(body);
  const plan = await mutualAid.previewCreate(input);
  return { ok: true, payload: input, plan: { mutualAid: plan }, preview: { mutualAid: plan }, agencySuffixes: [] };
}

async function executeMutualAid(payload, plan, authUser, ctx) {
  const ma = plan.mutualAid || {};
  const base = runAuditBase("API_CREATE_MUTUAL_AID", "mutual_aid", String(ma.title || ""), authUser, ctx, {
    type: ma.type,
    title: ma.title,
    username: ma.username,
    groupName: ma.groupName,
  });
  const out = await withRunAudit(base, () =>
    mutualAid.create({
      ...pickMutualAidInput(payload),
      // Always a new "MA - " group with a generated password; see previewCreate.
      groupMode: "new",
      createdBy: mutualAid.buildCreatedByFromAuthUser(authUser),
      authUser,
      expectedPlan: plan.mutualAid,
      stillRunning: ctx.stillRunning,
    })
  );
  auditSvc.logEvent({
    actor: authUser,
    request: ctx.request,
    action: "CREATE_MUTUAL_AID",
    targetType: "mutual_aid",
    targetId: String(out?.title || out?.id || ""),
    details: {
      summary: auditDetails.buildMutualAidSummary("CREATE_MUTUAL_AID", out),
      type: out?.type,
      title: out?.title,
      expireEnabled: !!out?.expireEnabled,
      expireAt: out?.expireAt || null,
      groupMode: out?.groupMode,
      groupName: out?.groupName,
      username: out?.username,
      passwordSource: out?.passwordSource || "generated",
      api_token: authUser.apiToken?.name,
      api_request: ctx.requestId,
      approved_by: ctx.approvedBy,
    },
  });
  return { id: out?.id, title: out?.title, username: out?.username, groupName: out?.groupName };
}

// flag: token permission required; perm: portal permission the token's role needs.
const ACTIONS = {
  create_users: { perm: "page.users", validate: validateUsers, execute: executeUsers },
  create_agency: {
    flag: "canCreateAgencies",
    flagMessage: "This token cannot create agencies. Create a token with Can create agencies.",
    validate: validateAgency,
    execute: executeAgency,
  },
  create_mutual_aid: {
    perm: "page.mutual_aid",
    flag: "canCreateMutualAid",
    flagMessage: "This token cannot create mutual aid. Create a token with Can create mutual aid.",
    validate: validateMutualAid,
    execute: executeMutualAid,
  },
  create_group: {
    perm: "page.groups",
    flag: "canCreateGroups",
    flagMessage: "This token cannot create groups. Create a token with Can create agency groups.",
    validate: (body, authUser) => require("./apiGroupActions.service").validateGroup(body, authUser),
    execute: (payload, plan, authUser, ctx) => require("./apiGroupActions.service").executeGroup(payload, plan, authUser, ctx),
  },
  create_shared_group: {
    perm: "page.groups",
    flag: "canCreateSharedGroups",
    flagMessage: "This token cannot create shared groups. Create a token with Can create county, state and region groups.",
    validate: (body, authUser) => require("./apiGroupActions.service").validateSharedGroup(body, authUser),
    execute: (payload, plan, authUser, ctx) => require("./apiGroupActions.service").executeGroup(payload, plan, authUser, ctx),
  },
  create_template: {
    perm: "page.templates",
    flag: "canCreateTemplates",
    flagMessage: "This token cannot create templates. Create a token with Can create templates.",
    validate: (body, authUser) => require("./apiTemplateActions.service").validateTemplate(body, authUser),
    execute: (payload, plan, authUser, ctx) => require("./apiTemplateActions.service").executeTemplate(payload, plan, authUser, ctx),
  },
  add_group_members: {
    perm: "page.groups",
    flag: "canAssignGroups",
    flagMessage: "This token cannot add users to groups. Create a token with Can add users to groups in bulk.",
    validate: (body, authUser) => require("./apiBulkActions.service").validateBulkAdd(body, authUser),
    execute: (payload, plan, authUser, ctx) => require("./apiBulkActions.service").executeBulkAdd(payload, plan, authUser, ctx),
  },
};

module.exports = {
  ACTIONS,
  withRunAudit,
  runAuditBase,
  MAX_BATCH,
  resolveAgency,
  buildUserPayload,
  rowsFromBody,
  pickAgencyInput,
  pickMutualAidInput,
};
