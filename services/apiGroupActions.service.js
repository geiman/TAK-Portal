// services/apiGroupActions.service.js
//
// Token API: propose and run "create an agency group" and "create a shared
// (county, state or region) group". Narrower than the Groups page on purpose:
// the caller is driven by a model reading outside email, so it can only make a
// plain (not private) group, named after an in-scope, active agency or that
// agency's own county, state or region, and never a name the portal treats as
// admin, mutual aid or otherwise protected.

const agenciesStore = require("./agencies.service");
const accessSvc = require("./access.service");
const groupsSvc = require("./groups.service");
const autoGroups = require("./autoCreateGroups.service");
const groupPolicy = require("./groupPolicy.service");
const auditSvc = require("./auditLog.service");

const MAX_TITLE = 48;
const MAX_DESCRIPTION = 256;
const GROUP_FIELDS = new Set(["agency", "agencySuffix", "title", "description"]);
const SHARED_GROUP_FIELDS = new Set(["scope", ...GROUP_FIELDS]);

function fail(message, statusCode = 400) {
  return require("./apiPublicError").publicError(message, statusCode);
}

function pickGroupInput(body, fields = GROUP_FIELDS) {
  const b = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  for (const k of Object.keys(b)) {
    if (!fields.has(k)) {
      throw fail(`${k} is not accepted. Send ${fields.has("scope") ? "scope, " : ""}agency (or agencySuffix), title and ${fields.has("scope") ? "" : "optionally "}description.`);
    }
  }
  const out = {};
  for (const k of fields) {
    if (b[k] == null) continue;
    if (typeof b[k] !== "string") throw fail(`${k} must be text.`);
    out[k] = b[k];
  }
  return out;
}

// Group titles are plain ASCII (letters, digits, spaces and . ' & ( ) / _ -),
// so a name can't use a lookalike character to pass for another group or an
// admin name on the approval page.
const TITLE_CHARS = /^[A-Za-z0-9 .'&()/_-]*$/;

// Printable text only: no control characters or line breaks.
function cleanText(v, max, label) {
  if (/[\u0000-\u001f\u007f]/.test(String(v || ""))) throw fail(`${label} can't contain control characters or line breaks.`);
  const t = String(v || "").replace(/\s+/g, " ").trim();
  if (t.length > max) throw fail(`${label} must be ${max} characters or fewer.`);
  return t;
}

function resolveActiveAgency(input, authUser) {
  const apiActions = require("./apiActions.service");
  const visible = accessSvc.filterAgenciesForUser(authUser, agenciesStore.load());
  const resolved =
    input.agencySuffix != null
      ? apiActions.resolveAgency(input.agencySuffix, visible, { suffixOnly: true })
      : apiActions.resolveAgency(input.agency, visible);
  if (resolved.error) throw fail(resolved.error);
  const agency = resolved.agency;
  if (!accessSvc.isSuffixAllowed(authUser, agency.suffix)) throw fail("Agency not found.");
  if (!agenciesStore.isAgencyActive(agency)) throw fail(`Agency ${agency.name} is disabled; enable it in the portal first.`);
  return agency;
}

function cleanTitle(raw, example) {
  const title = cleanText(raw, MAX_TITLE, "title");
  if (!title) throw fail(`title is required, e.g. ${example}.`);
  if (!TITLE_CHARS.test(title)) {
    throw fail("title may use only letters, digits, spaces and . ' & ( ) / _ -");
  }
  return title;
}

// Why a new group can't take this name. A hidden-prefix name would make a group
// no agency admin or token can see.
function badNameReasons(name) {
  const reasons = groupPolicy.protectedNameReasons(name);
  if (require("./portalHidden.util").isGroupHidden({ name })) reasons.push("hidden");
  return reasons;
}

async function assertNameUsable(name) {
  if (!name) throw fail("That title doesn't make a valid group name.");
  // A county or region name can hold a comma, which createGroup refuses.
  try {
    groupsSvc.assertGroupNameHasNoSeparator(name);
  } catch (e) {
    throw fail(e.message);
  }
  const reasons = badNameReasons(name);
  if (reasons.length) throw fail(`The API can't create a group named "${name}" (${reasons.join(", ")}).`);
  if (await nameTaken(name)) throw fail(`A group named "${name}" already exists.`);
}

async function validateGroup(body, authUser) {
  const input = pickGroupInput(body);
  const agency = resolveActiveAgency(input, authUser);
  if (!agenciesStore.normalizeGroupPrefix(agency.groupPrefix)) throw fail(`Agency ${agency.name} has no abbreviation.`);

  const title = cleanTitle(input.title, '"Patrol" for a group named "<abbreviation> Patrol"');
  const description = cleanText(input.description, MAX_DESCRIPTION, "description");
  const name = autoGroups.buildAgencyGroupName(agency.groupPrefix, title);
  await assertNameUsable(name);

  const attributes = {
    ...(description ? { description } : {}),
    private: "no",
    created_type: "Agency",
    created_type_detail: agency.name,
  };
  const plan = { group: { name, agencySuffix: agency.suffix, agencyName: agency.name, attributes } };
  return { ok: true, payload: input, plan, preview: plan, agencySuffixes: [agency.suffix] };
}

// The county, state or region comes from the agency's own record, never from
// the caller, and names match the ones Auto Create makes.
const SHARED_SCOPES = {
  county: (agency) => {
    if (agency.stateFederalAgency) throw fail(`${agency.name} is a state or federal agency, so it has no county group.`);
    const detail = String(agency.county || "").trim();
    if (!detail) throw fail(`Agency ${agency.name} has no county.`);
    return { type: "County", detail, build: autoGroups.buildCountyGroupName };
  },
  state: (agency) => {
    const detail = String(agency.state || "").trim().toUpperCase();
    if (!detail || detail === "OTHER") throw fail(`Agency ${agency.name} has no state to name a group after.`);
    return { type: "State", detail, build: autoGroups.buildStateGroupName };
  },
  region: (agency) => {
    const detail = require("./regions.service").getRegionName(agency.regionId);
    if (!detail) throw fail(`Agency ${agency.name} has no region.`);
    return { type: "Region", detail, build: autoGroups.buildRegionGroupName };
  },
};

async function validateSharedGroup(body, authUser) {
  const input = pickGroupInput(body, SHARED_GROUP_FIELDS);
  if (!Object.hasOwn(SHARED_SCOPES, input.scope || "")) throw fail("scope must be county, state or region.");
  const agency = resolveActiveAgency(input, authUser);
  const { type, detail, build } = SHARED_SCOPES[input.scope](agency);
  const title = cleanTitle(input.title, '"Interop"');
  // Required here: people in other agencies see this channel and need to know what it is for.
  const description = cleanText(input.description, MAX_DESCRIPTION, "description");
  if (!description) throw fail("description is required for a shared group.");
  const name = build(detail, title);
  await assertNameUsable(name);
  const attributes = { description, private: "no", created_type: type, created_type_detail: detail };
  if (!groupPolicy.isSharedChannel({ name, attributes })) throw fail(`The API can't create a group named "${name}".`);
  const plan = { group: { name, agencySuffix: agency.suffix, agencyName: agency.name, attributes } };
  return { ok: true, payload: input, plan, preview: plan, agencySuffixes: [agency.suffix] };
}

// Runs both kinds; the approved plan's attributes say which one it is.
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
      const reasons = badNameReasons(name);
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
            created_type: g.attributes.created_type,
            created_type_detail: g.attributes.created_type_detail,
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
    shared: groupPolicy.isOpenSharedGroup(g, { agencies }),
    canAddMembers: authUser?.apiToken?.canAssignGroups === true && groupPolicy.canApiAddMembers(g, authUser, { agencies }),
    protected: c.protected,
  };
}

/**
 * A page of open shared channels. Filtered before paging, so neither the page
 * sizes nor hasNext reveal that groups the token can't see exist.
 */
async function listSharedGroups({ q, page, pageSize }) {
  const { searchGroupsPaged } = require("./directoryRepo.service");
  const all = [];
  for (let p = 1, more = true; more; p += 1) {
    const r = await searchGroupsPaged({ q, page: p, pageSize: 500, includeHidden: false });
    all.push(...r.groups);
    more = r.hasNext;
  }
  // Read after the scan, so a group an agency claimed meanwhile is left out.
  const agencies = agenciesStore.load();
  const open = all.filter((g) => isListable(g, agencies) && groupPolicy.isOpenSharedGroup(g, { agencies }));
  const end = page * pageSize;
  return { groups: open.slice(end - pageSize, end), page, hasNext: open.length > end };
}

module.exports = { listSharedGroups, validateGroup, validateSharedGroup, executeGroup, publicGroup, isListable, pickGroupInput, MAX_TITLE };
