// services/apiGroupActions.service.js
//
// Token API: propose and run "create an agency group". Narrower than the
// Groups page on purpose: the caller is driven by a model reading outside
// email, so it can only make a plain (not private) Agency group for an
// in-scope, active agency, named "<agency abbreviation> <title>", and never a
// name the portal treats as admin, mutual aid or otherwise protected.

const agenciesStore = require("./agencies.service");
const accessSvc = require("./access.service");
const groupsSvc = require("./groups.service");
const autoGroups = require("./autoCreateGroups.service");
const groupPolicy = require("./groupPolicy.service");
const auditSvc = require("./auditLog.service");

const MAX_TITLE = 48;
const MAX_DESCRIPTION = 256;
const GROUP_FIELDS = new Set(["agency", "agencySuffix", "title", "description"]);

function fail(message, statusCode = 400) {
  const e = new Error(message);
  e.statusCode = statusCode;
  return e;
}

function pickGroupInput(body) {
  const b = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  for (const k of Object.keys(b)) {
    if (!GROUP_FIELDS.has(k)) {
      throw fail(`${k} is not accepted. Send agency (or agencySuffix), title and optionally description.`);
    }
  }
  const out = {};
  for (const k of GROUP_FIELDS) {
    if (b[k] == null) continue;
    if (typeof b[k] !== "string") throw fail(`${k} must be text.`);
    out[k] = b[k];
  }
  return out;
}

// Group titles are plain ASCII (letters, digits, spaces and . , ' & ( ) / _ -),
// so a name can't use a lookalike character to pass for another group or an
// admin name on the approval page.
const TITLE_CHARS = /^[A-Za-z0-9 .,'&()/_-]*$/;

// Printable text only: no control characters or line breaks.
function cleanText(v, max, label) {
  if (/[\u0000-\u001f\u007f]/.test(String(v || ""))) throw fail(`${label} can't contain control characters or line breaks.`);
  const t = String(v || "").replace(/\s+/g, " ").trim();
  if (t.length > max) throw fail(`${label} must be ${max} characters or fewer.`);
  return t;
}

async function validateGroup(body, authUser) {
  const apiActions = require("./apiActions.service");
  const input = pickGroupInput(body);
  const visible = accessSvc.filterAgenciesForUser(authUser, agenciesStore.load());
  const resolved =
    input.agencySuffix != null
      ? apiActions.resolveAgency(input.agencySuffix, visible, { suffixOnly: true })
      : apiActions.resolveAgency(input.agency, visible);
  if (resolved.error) throw fail(resolved.error);
  const agency = resolved.agency;
  if (!accessSvc.isSuffixAllowed(authUser, agency.suffix)) throw fail("Agency not found.");
  if (!agenciesStore.isAgencyActive(agency)) throw fail(`Agency ${agency.name} is disabled; enable it in the portal first.`);
  if (!agenciesStore.normalizeGroupPrefix(agency.groupPrefix)) throw fail(`Agency ${agency.name} has no abbreviation.`);

  const title = cleanText(input.title, MAX_TITLE, "title");
  if (!title) throw fail("title is required, e.g. \"Patrol\" for a group named \"<abbreviation> Patrol\".");
  if (!TITLE_CHARS.test(title)) {
    throw fail("title may use only letters, digits, spaces and . , ' & ( ) / _ -");
  }
  const description = cleanText(input.description, MAX_DESCRIPTION, "description");
  const name = autoGroups.buildAgencyGroupName(agency.groupPrefix, title);
  if (!name) throw fail("That title doesn't make a valid group name.");

  const reasons = groupPolicy.protectedNameReasons(name);
  if (reasons.length) throw fail(`The API can't create a group named "${name}" (${reasons.join(", ")}).`);
  if (await nameTaken(name)) throw fail(`A group named "${name}" already exists.`);

  const attributes = {
    ...(description ? { description } : {}),
    private: "no",
    created_type: "Agency",
    created_type_detail: agency.name,
  };
  const plan = { group: { name, agencySuffix: agency.suffix, agencyName: agency.name, attributes } };
  return { ok: true, payload: input, plan, preview: plan, agencySuffixes: [agency.suffix] };
}

async function executeGroup(_payload, plan, authUser, ctx) {
  const g = plan.group;
  const attributes = {
    created_at: new Date().toISOString(),
    ...g.attributes,
    created_by_username: authUser.username,
    created_by_display_name: authUser.displayName || authUser.username,
  };
  const out = await groupsSvc.createGroup(g.name, {
    attributes,
    // createGroup itself locks the name and refuses a duplicate; this adds the
    // protected-name check inside the same transaction.
    beforeInsert: async ({ name }) => {
      const reasons = groupPolicy.protectedNameReasons(name);
      if (reasons.length) throw fail(`"${name}" became a protected name (${reasons.join(", ")}). Nothing was created.`, 409);
    },
    auditInTx: (local, c) =>
      auditSvc.logEventDurable(
        {
          actor: authUser,
          request: ctx.request,
          action: "CREATE_GROUP",
          targetType: "group",
          targetId: String(local?.uuid || local?.id || ""),
          agencySuffix: g.agencySuffix,
          details: {
            name: g.name,
            description: g.attributes.description || null,
            private: "no",
            created_type: "Agency",
            created_type_detail: g.agencyName,
            created_method: "api",
            api_token: authUser.apiToken?.name,
            api_request: ctx.requestId,
            approved_by: ctx.approvedBy,
          },
        },
        c
      ),
  });
  return { id: String(out?.pk || out?.id || ""), name: out?.name || g.name, agencySuffix: g.agencySuffix };
}

// Same comparison createGroup uses: case, spacing and tak_ don't matter.
async function nameTaken(name) {
  const db = require("./db");
  const r = await db.query(
    `SELECT 1 FROM groups
      WHERE pending_delete = false
        AND regexp_replace(regexp_replace(lower(btrim(name)), '\\s+', ' ', 'g'), '^tak_', '') = $1
      LIMIT 1`,
    [groupsSvc.groupNameKey(name)]
  );
  return r.rows.length > 0;
}

/**
 * Whether a token may see a group at all. Private groups and mutual aid groups
 * are left out entirely (not just flagged), and so is anything hidden by
 * GROUPS_HIDDEN_PREFIXES.
 */
function isListable(g, agencies) {
  const reasons = groupPolicy.classifyProtectedGroup(g, { agencies }).reasons;
  if (reasons.includes("private") || reasons.includes("mutual_aid")) return false;
  return groupsSvc.applyGroupsHiddenPrefixFilter([g]).length === 1;
}

/** Readable groups for GET /api/v1/groups, with whether the API may write to each. */
function publicGroup(g, authUser, agencies) {
  const attrs = g?.attributes || {};
  const c = groupPolicy.classifyProtectedGroup(g, { agencies });
  return {
    id: String(g?.pk ?? g?.id ?? ""),
    name: g?.name || "",
    description: attrs.description || null,
    type: attrs.created_type || null,
    typeDetail: attrs.created_type_detail || null,
    apiWritable: groupPolicy.isApiWritableGroup(g, authUser, { agencies }),
    protected: c.protected,
  };
}

module.exports = { validateGroup, executeGroup, publicGroup, isListable, pickGroupInput, MAX_TITLE };
