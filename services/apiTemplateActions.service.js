// services/apiTemplateActions.service.js
//
// Token API: propose and run "create a user template". A template decides
// which groups every user made from it joins, so each group must be one the
// API may hand out: not protected, not owned by an out-of-scope agency, and
// either owned by an in-scope agency (API-writable) or a shared group this
// agency's existing templates already use (set up by an admin). A token with
// canUseSharedGroups may also use a shared channel the agency doesn't use yet.

const agenciesStore = require("./agencies.service");
const accessSvc = require("./access.service");
const templatesStore = require("./templates.service");
const groupsSvc = require("./groups.service");
const groupPolicy = require("./groupPolicy.service");
const auditSvc = require("./auditLog.service");
const auditDetails = require("./auditDetails.service");
const { ALLOWED_ATAK_ROLES } = require("./preferencePackage.service");
const db = require("./db");
const directoryRepo = require("./directoryRepo.service");

const MAX_NAME = 64;
const MAX_GROUPS = 30;
const MAX_GROUP_NAME = 128;
const NAME_CHARS = /^[A-Za-z0-9 .,'&()/_-]+$/;
// users.service treats this template name as "pick groups by hand".
const RESERVED_NAMES = new Set(["manual group selection"]);
const FIELDS = new Set(["agency", "agencySuffix", "name", "groups", "role", "isDefault"]);

function fail(message, statusCode = 400) {
  return require("./apiPublicError").publicError(message, statusCode);
}

const norm = (s) => String(s || "").trim().toLowerCase();
// Template names compare ignoring case and spacing.
const canon = (s) => norm(s).replace(/\s+/g, " ");

function pickTemplateInput(body) {
  const b = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  for (const k of Object.keys(b)) {
    if (!FIELDS.has(k)) throw fail(`${k} is not accepted. Send agency (or agencySuffix), name, groups, role and isDefault.`);
  }
  const out = {};
  for (const k of ["agency", "agencySuffix", "name", "role"]) {
    if (b[k] == null) continue;
    if (typeof b[k] !== "string") throw fail(`${k} must be text.`);
    out[k] = b[k];
  }
  if (b.isDefault != null) {
    if (typeof b.isDefault !== "boolean") throw fail("isDefault must be true or false.");
    out.isDefault = b.isDefault;
  }
  if (!Array.isArray(b.groups) || !b.groups.length) throw fail("groups must be a list of one or more group names.");
  if (b.groups.length > MAX_GROUPS) throw fail(`At most ${MAX_GROUPS} groups per template.`);
  out.groups = b.groups.map((g) => {
    if (typeof g !== "string" || !g.trim() || g.length > MAX_GROUP_NAME) throw fail("Each group must be a group name.");
    return g;
  });
  return out;
}

// Live groups whose normalized name (case, spacing, tak_) matches each key.
async function groupsByKeys(keys) {
  const r = await db.query(
    `SELECT * FROM groups
      WHERE pending_delete = false
        AND regexp_replace(regexp_replace(lower(btrim(name)), '\\s+', ' ', 'g'), '^tak_', '') = ANY($1::text[])`,
    [keys]
  );
  const directoryRepo = require("./directoryRepo.service");
  return r.rows.map(directoryRepo.rowToGroup);
}

function usedByAgencyTemplates(groupName, agencySuffix, templates) {
  const key = groupsSvc.groupNameKey(groupName);
  return templates.some(
    (t) => norm(t?.agencySuffix) === agencySuffix && (t?.groups || []).some((n) => groupsSvc.groupNameKey(n) === key)
  );
}

// Having no owning agency doesn't make a group a shared channel: Authentik also
// holds other apps' groups (no tak_ prefix) and TAK Server's own role groups
// (tak_ROLE_ADMIN makes its members TAK admins). A group marked as an agency's
// whose agency can't be found (deleted, renamed) isn't shared either. Only an
// admin may add those.
function isSharedChannel(group) {
  const name = String(group?.name || "").trim();
  const attrs = group?.attributes || {};
  if (norm(attrs.created_type) === "agency" || norm(attrs.agency_id)) return false;
  return /^tak_/i.test(name) && !/^tak_\s*role_/i.test(name);
}

async function validateTemplate(body, authUser) {
  const apiActions = require("./apiActions.service");
  const input = pickTemplateInput(body);
  const agencies = agenciesStore.load();
  const visible = accessSvc.filterAgenciesForUser(authUser, agencies);
  const resolved =
    input.agencySuffix != null
      ? apiActions.resolveAgency(input.agencySuffix, visible, { suffixOnly: true })
      : apiActions.resolveAgency(input.agency, visible);
  if (resolved.error) throw fail(resolved.error);
  const agency = resolved.agency;
  const sfx = norm(agency.suffix);
  if (!accessSvc.isSuffixAllowed(authUser, sfx)) throw fail("Agency not found.");
  if (!agenciesStore.isAgencyActive(agency)) throw fail(`Agency ${agency.name} is disabled; enable it in the portal first.`);

  const name = String(input.name || "").replace(/\s+/g, " ").trim();
  if (!name) throw fail("name is required.");
  if (name.length > MAX_NAME) throw fail(`name must be ${MAX_NAME} characters or fewer.`);
  if (!NAME_CHARS.test(name)) throw fail("name may use only letters, digits, spaces and . , ' & ( ) / _ -");
  if (RESERVED_NAMES.has(canon(name))) throw fail(`"${name}" is a reserved template name.`);
  const templates = templatesStore.load();
  if (templates.some((t) => norm(t?.agencySuffix) === sfx && canon(t?.name) === canon(name))) {
    throw fail(`Agency ${agency.name} already has a template named "${name}".`);
  }

  let role = "Team Member";
  if (input.role != null && input.role.trim()) {
    role = ALLOWED_ATAK_ROLES.find((r) => norm(r) === norm(input.role));
    if (!role) throw fail(`role must be one of: ${ALLOWED_ATAK_ROLES.join(", ")}.`);
  }

  const isDefault = input.isDefault === true;
  if (isDefault && !authUser.apiToken?.canSetDefaultTemplate) {
    throw fail("This token cannot set an agency's default template. Create a token with Can set an agency's default template.", 403);
  }

  // Each requested name must be exactly one live group.
  const wanted = [];
  const seen = new Set();
  for (const raw of input.groups) {
    const key = groupsSvc.groupNameKey(raw);
    if (!seen.has(key)) {
      seen.add(key);
      wanted.push({ raw: raw.trim(), key });
    }
  }
  const found = await groupsByKeys(wanted.map((w) => w.key));
  const errors = [];
  const groups = [];
  const shared = [];
  const newShared = [];
  for (const w of wanted) {
    const matches = found.filter((g) => groupsSvc.groupNameKey(g.name) === w.key);
    if (!matches.length) {
      errors.push(`Group "${w.raw}" was not found.`);
      continue;
    }
    if (matches.length > 1) {
      errors.push(`More than one group is named like "${w.raw}"; rename or remove the extra one first.`);
      continue;
    }
    const g = matches[0];
    const c = groupPolicy.classifyProtectedGroup(g, { agencies });
    if (c.protected) {
      errors.push(`Group "${g.name}" can't be put in a template through the API (${c.reasons.join(", ")}).`);
      continue;
    }
    const owners = groupPolicy.groupOwners(g, agencies);
    if (owners.length > 1) {
      errors.push(`Group "${g.name}" is claimed by more than one agency; fix it in the portal.`);
      continue;
    }
    if (owners.length === 1 && !accessSvc.isSuffixAllowed(authUser, owners[0].suffix)) {
      errors.push(`Group "${g.name}" belongs to an agency this token can't access.`);
      continue;
    }
    const writable = groupPolicy.isApiWritableGroup(g, authUser, { agencies });
    if (!writable && !usedByAgencyTemplates(g.name, sfx, templates)) {
      if (owners.length) {
        errors.push(`Group "${g.name}" isn't marked as an agency group; an admin must add it to a template first.`);
        continue;
      }
      if (!isSharedChannel(g)) {
        errors.push(`Group "${g.name}" isn't a shared TAK channel; an admin must add it to a template first.`);
        continue;
      }
      if (!authUser.apiToken?.canUseSharedGroups) {
        errors.push(
          `Shared group "${g.name}" isn't in any of ${agency.name}'s templates yet; ` +
            "an admin must add it first, or use a token with Can use shared groups in templates."
        );
        continue;
      }
      newShared.push(g.name);
    }
    if (!owners.length) shared.push(g.name);
    groups.push({ id: String(g.pk), name: String(g.name).trim() });
  }
  if (errors.length) throw fail(errors.join(" "));

  const currentDefault = isDefault ? defaultTemplateName(templates, sfx) : null;
  const template = {
    name,
    agencySuffix: sfx,
    colorOverride: "",
    role,
    groups: groups.map((g) => g.name),
    isDefault,
    // Checked by createUser every time a user is made from this template.
    approvedGroupIds: groups.map((g) => g.id),
  };
  const plan = {
    template,
    replacesDefault: currentDefault,
    agencyAutoApprovesRequests: agency.autoApproveRequests === true,
    // In the plan, not just a warning: a channel that becomes new to the agency
    // after approval changes the digest, so it needs approving again.
    ...(newShared.length ? { newSharedGroups: newShared } : {}),
  };
  const warnings = [];
  if (shared.length) warnings.push(`Includes shared groups no agency owns: ${shared.join(", ")}.`);
  if (newShared.length) warnings.push(`New to ${agency.name}, not in any of its templates yet: ${newShared.join(", ")}.`);
  if (isDefault) {
    warnings.push(
      currentDefault
        ? `Becomes ${agency.name}'s default template, replacing "${currentDefault}".`
        : `Becomes ${agency.name}'s default template.`
    );
    if (plan.agencyAutoApprovesRequests) {
      warnings.push(`${agency.name} auto-approves access requests: new requests will get this template's groups without review.`);
    }
  }
  return { ok: true, payload: input, plan, preview: { ...plan, agencyName: agency.name, warnings }, agencySuffixes: [sfx] };
}

// Same rule as templates.service getDefaultTemplateForAgency, on a given list.
function defaultTemplateName(list, sfx) {
  const cur = list.find((x) => x?.isDefault && norm(x?.agencySuffix) === sfx && String(x?.name || "").trim());
  return cur ? cur.name : null;
}

function stillMatches(list, plan) {
  const t = plan.template;
  if (list.some((x) => norm(x?.agencySuffix) === t.agencySuffix && canon(x?.name) === canon(t.name))) {
    return `Agency already has a template named "${t.name}".`;
  }
  if (t.isDefault) {
    if (defaultTemplateName(list, t.agencySuffix) !== plan.replacesDefault) return "The agency's default template changed since the request was approved.";
  }
  return null;
}

// The approved groups as they are now, under share locks: every one still
// there with the approved name, not protected, and not owned by an agency
// outside the token's scope.
function approvedGroupsProblem(t, rows, authUser) {
  const agencies = agenciesStore.load();
  const ids = Array.isArray(t.approvedGroupIds) ? t.approvedGroupIds : [];
  for (let i = 0; i < ids.length; i++) {
    const g = rows.find((r) => String(r.pk) === String(ids[i]) || String(r.uuid || r.id) === String(ids[i]));
    if (!g || groupsSvc.groupNameKey(g.name) !== groupsSvc.groupNameKey(t.groups[i])) {
      return `Group "${t.groups[i]}" was renamed or removed since the request was approved.`;
    }
    const c = groupPolicy.classifyProtectedGroup(g, { agencies });
    if (c.protected) return `Group "${g.name}" can no longer be put in a template through the API (${c.reasons.join(", ")}).`;
    const owners = groupPolicy.groupOwners(g, agencies);
    if (owners.length > 1 || (owners.length === 1 && !accessSvc.isSuffixAllowed(authUser, owners[0].suffix))) {
      return `Group "${g.name}" changed owner since the request was approved.`;
    }
  }
  return null;
}

// The database write failed: take this template back out of the current
// list and give the agency its old default back unless someone has set one
// since. The template is found by the request ID it carries, so a rename in
// the meantime doesn't hide it. Anything the undo can't do safely (a person
// already edited the template, the old default was renamed or removed) is
// left alone and reported. Saves run one at a time, so this lands after the
// failed save and after any portal save that started meanwhile.
async function undoTemplate(t, requestId, replacesDefault) {
  const notes = [];
  const list = JSON.parse(JSON.stringify(templatesStore.load()));
  const at = list.findIndex((x) => x?.apiRequestId === requestId);
  if (at >= 0 && !Array.isArray(list[at].approvedGroupIds)) {
    notes.push(`"${list[at].name}" was edited in the portal meanwhile and was left in place`);
  } else if (at >= 0) {
    list.splice(at, 1);
  }
  const hasDefault = list.some((x) => x?.isDefault && norm(x?.agencySuffix) === t.agencySuffix);
  if (t.isDefault && replacesDefault && !hasDefault) {
    const old = list.find((x) => norm(x?.agencySuffix) === t.agencySuffix && canon(x?.name) === canon(replacesDefault));
    if (old) old.isDefault = true;
    else notes.push(`the agency's old default "${replacesDefault}" was renamed or removed meanwhile, so the agency has no default template now`);
  }
  try {
    await templatesStore.saveDurable(list);
  } catch (_) {
    notes.push("removing it again also failed, so it may still be listed");
  }
  return notes;
}

async function executeTemplate(_payload, plan, authUser, ctx) {
  const apiActions = require("./apiActions.service");
  const t = plan.template;
  const base = apiActions.runAuditBase("API_CREATE_TEMPLATE", "template", auditDetails.templateTargetId(t.name, t.agencySuffix), authUser, ctx, {
    name: t.name,
    agencySuffix: t.agencySuffix,
    groups: t.groups,
    isDefault: t.isDefault,
  });
  return apiActions.withRunAudit(base, async () => {
    // Share-lock the approved groups and re-check them, so a group made
    // private, admin or another agency's after approval is refused, and
    // can't change until the template is in the list. The template enters
    // the list (saveDurable updates the cache at once) while the locks are
    // held; the database write is awaited after commit so this transaction
    // never waits on the pool for the persist connection.
    let persist = null;
    try {
      await db.withTransaction(async (c) => {
        const rows = await directoryRepo.getGroupsByPksForShare(t.approvedGroupIds, c);
        const problem = approvedGroupsProblem(t, rows, authUser) || null;
        if (problem) throw fail(`${problem} Nothing was created.`, 409);
        // Nothing awaits between the check and the save below, and every other
        // template writer also loads and saves without awaiting in between, so
        // no change is lost. The list is copied first: load() returns the live
        // cache.
        const list = JSON.parse(JSON.stringify(templatesStore.load()));
        const listProblem = stillMatches(list, plan);
        if (listProblem) throw fail(`${listProblem} Nothing was created.`, 409);
        if (t.isDefault) {
          for (const x of list) if (norm(x?.agencySuffix) === t.agencySuffix) x.isDefault = false;
        }
        list.push({ ...t, apiRequestId: ctx.requestId });
        persist = templatesStore.saveDurable(list);
        persist.catch(() => {}); // awaited below; don't let it reject unobserved meanwhile
      });
      await persist;
    } catch (err) {
      // Failed before the save started (a check, or the locks): nothing to undo.
      if (!persist) throw err;
      // The save started, then it or the commit failed: let it settle, then
      // take the template back out.
      await persist.catch(() => {});
      const notes = await undoTemplate(t, ctx.requestId, plan.replacesDefault);
      const e = fail(
        notes.length
          ? `The template could not be saved. Check the Templates page: ${notes.join("; ")}.`
          : "The template could not be saved. Nothing was created.",
        500
      );
      e.adminDetail = String(err?.message || err);
      throw e;
    }
    agenciesStore.syncAutoApproveForAgencySuffix(t.agencySuffix);
    auditSvc.logEvent({
      actor: authUser,
      request: ctx.request,
      action: "CREATE_TEMPLATE",
      targetType: "template",
      targetId: auditDetails.templateTargetId(t.name, t.agencySuffix),
      details: {
        ...auditDetails.buildTemplateCreateDetails(t),
        created_method: "api",
        api_token: authUser.apiToken?.name,
        api_request: ctx.requestId,
        approved_by: ctx.approvedBy,
      },
    });
    return { name: t.name, agencySuffix: t.agencySuffix, groups: t.groups, isDefault: t.isDefault };
  });
}

module.exports = { validateTemplate, executeTemplate, pickTemplateInput, RESERVED_NAMES };
