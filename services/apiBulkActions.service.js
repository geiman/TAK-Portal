// services/apiBulkActions.service.js
//
// Token API: propose and run "add users to a group". Add only, never remove.
// The target must be a group the API may write to. The users come from
// exactly one source (members of other groups, agencies, or a list of
// usernames) and are narrowed to eligible users by resolveEligibleBulkUsers;
// the approved request stores the exact users, and execute adds exactly
// those, after checking everything again inside the write transaction.

const agenciesStore = require("./agencies.service");
const accessSvc = require("./access.service");
const groupsSvc = require("./groups.service");
const groupPolicy = require("./groupPolicy.service");
const usersSvc = require("./users.service");
const auditSvc = require("./auditLog.service");
const directoryRepo = require("./directoryRepo.service");
const db = require("./db");

const MAX_USERS = 2000;
const MAX_CANDIDATES = 10000;
const MAX_SOURCE_ITEMS = 20;
const MAX_USERNAMES = 2000;
const INTEGRATION_PREFIX = "nodered-";
const FIELDS = new Set(["group", "fromGroups", "fromAgencies", "usernames"]);

function fail(message, statusCode = 400) {
  return require("./apiPublicError").publicError(message, statusCode);
}

const norm = (s) => String(s || "").trim().toLowerCase();

function stringList(v, label, max) {
  if (!Array.isArray(v)) throw fail(`${label} must be a list.`);
  if (!v.length) throw fail(`${label} is empty.`);
  if (v.length > max) throw fail(`${label} may have at most ${max} entries.`);
  return v.map((x) => {
    if (typeof x !== "string" || !x.trim() || x.length > 256) throw fail(`Each entry in ${label} must be text.`);
    return x.trim();
  });
}

function pickBulkInput(body) {
  const b = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  for (const k of Object.keys(b)) {
    if (!FIELDS.has(k)) throw fail(`${k} is not accepted. Send group and one of fromGroups, fromAgencies or usernames.`);
  }
  if (typeof b.group !== "string" || !b.group.trim()) throw fail("group is required (its ID or exact name).");
  const sources = ["fromGroups", "fromAgencies", "usernames"].filter((k) => b[k] != null);
  if (sources.length !== 1) throw fail("Send exactly one of fromGroups, fromAgencies or usernames.");
  const out = { group: b.group.trim() };
  if (b.fromGroups != null) out.fromGroups = stringList(b.fromGroups, "fromGroups", MAX_SOURCE_ITEMS);
  if (b.fromAgencies != null) out.fromAgencies = stringList(b.fromAgencies, "fromAgencies", MAX_SOURCE_ITEMS);
  if (b.usernames != null) out.usernames = stringList(b.usernames, "usernames", MAX_USERNAMES);
  return out;
}

// One live group by ID (portal UUID or Authentik pk) or by name (ignoring
// case, spacing and tak_). Ambiguous names are refused.
async function resolveGroup(ref, q = db.query.bind(db)) {
  const raw = String(ref || "").trim();
  let rows;
  if (directoryRepo.isUuid(raw) || /^\d+$/.test(raw)) {
    rows = (await q(
      `SELECT * FROM groups WHERE pending_delete = false AND (id::text = $1 OR authentik_pk = $1)`,
      [raw]
    )).rows;
  } else {
    rows = (await q(
      `SELECT * FROM groups
        WHERE pending_delete = false
          AND regexp_replace(regexp_replace(lower(btrim(name)), '\\s+', ' ', 'g'), '^tak_', '') = $1`,
      [groupsSvc.groupNameKey(raw)]
    )).rows;
  }
  if (!rows.length) throw fail(`Group "${raw}" was not found.`);
  if (rows.length > 1) throw fail(`More than one group matches "${raw}"; use its ID.`);
  return directoryRepo.rowToGroup(rows[0]);
}

const SERVICE_ACCOUNT_TYPES = new Set(["service_account", "internal_service_account"]);

/**
 * Who may be added. Pure: takes users with their agency and groups already
 * loaded and returns the eligible user IDs and a count per skip reason.
 * A user is skipped when they are outside the token's scope or have no
 * agency, inactive or being deleted, not synced to Authentik yet, an
 * Authentik superuser or service account, hidden or action-locked, a mutual
 * aid or integration account, a member of any protected group (admins), or
 * already in the target group. Users outside the token's scope (or with no
 * agency) are dropped without being counted, so a preview never reveals
 * whether someone outside the scope exists.
 */
function resolveEligibleBulkUsers(users, { authUser, agencies, targetId, isHidden, isLocked, onlyAgencies = null }) {
  const only = onlyAgencies ? new Set(onlyAgencies.map(norm)) : null;
  const eligible = [];
  const skipped = {};
  const skip = (reason, u) => {
    if (!skipped[reason]) skipped[reason] = { count: 0, examples: [] };
    skipped[reason].count += 1;
    if (skipped[reason].examples.length < 10) skipped[reason].examples.push(u.username);
  };
  for (const u of users) {
    const sfx = norm(u.agencySuffix);
    if (!sfx || !accessSvc.isSuffixAllowed(authUser, sfx)) continue;
    // fromAgencies: only users of the chosen agencies, not every agency in scope.
    if (only && !only.has(sfx)) continue;
    // Hidden users are dropped like out-of-scope ones: no count, no name.
    if (isHidden(u)) continue;
    if (!u.isActive || u.pendingDelete) skip("inactive", u);
    else if (!u.synced) skip("not_synced", u);
    else if (u.isSuperuser || SERVICE_ACCOUNT_TYPES.has(norm(u.type))) skip("admin_or_service_account", u);
    else if (isLocked(u.username)) skip("locked", u);
    else if (usersSvc.isMutualAidUser(u)) skip("mutual_aid", u);
    else if (norm(u.username).startsWith(INTEGRATION_PREFIX) || u.attributes?.integration_type) skip("integration", u);
    else if (u.groups.some((g) => String(g.uuid || g.id) === String(targetId))) skip("already_member", u);
    else if (u.groups.some((g) => groupPolicy.classifyProtectedGroup(g, { agencies }).protected)) skip("protected_member", u);
    else eligible.push(String(u.id));
  }
  eligible.sort();
  return { eligible, skipped };
}

// Users (by portal UUID) with agency and live groups, read through `q`
// (the pool, or a transaction's client).
async function loadUsers(ids, q) {
  if (!ids.length) return [];
  const users = (await q(`SELECT * FROM users WHERE id = ANY($1::uuid[])`, [ids])).rows;
  const groups = (await q(
    `SELECT gm.user_id, g.* FROM group_members gm JOIN groups g ON g.id = gm.group_id
      WHERE gm.user_id = ANY($1::uuid[]) AND g.pending_delete = false`,
    [ids]
  )).rows;
  const byUser = new Map();
  for (const r of groups) {
    if (!byUser.has(String(r.user_id))) byUser.set(String(r.user_id), []);
    byUser.get(String(r.user_id)).push(directoryRepo.rowToGroup(r));
  }
  return users.map((r) => {
    // rowToUser folds the agency columns into attributes, as everywhere else.
    const u = directoryRepo.rowToUser(r);
    return {
      id: String(r.id),
      username: r.username,
      isActive: r.is_active !== false,
      pendingDelete: r.pending_delete === true,
      synced: r.authentik_pk != null && String(r.authentik_pk).trim() !== "",
      isSuperuser: r.is_superuser === true,
      type: r.type || null,
      attributes: { ...u.attributes, ...(r.integration_type ? { integration_type: r.integration_type } : {}) },
      agencySuffix: accessSvc.resolveAgencySuffixFromUser(u),
      groups: byUser.get(String(r.id)) || [],
    };
  });
}

const checkers = () => ({
  // Attribute-hidden users (tak_portal_hidden) and legacy hidden prefixes.
  isHidden: (u) => require("./portalHidden.util").isUserHidden(u),
  isLocked: (u) => usersSvc.isUserActionLocked(u),
});

async function candidateIds(input, authUser, agencies) {
  const q = db.query.bind(db);
  let rows;
  let source;
  if (input.fromGroups) {
    const groups = [];
    for (const ref of input.fromGroups) {
      const g = await resolveGroup(ref);
      const reasons = groupPolicy.classifyProtectedGroup(g, { agencies }).reasons;
      // Private, hidden and mutual aid groups aren't readable through the API.
      if (["private", "hidden", "mutual_aid"].some((r) => reasons.includes(r))) throw fail(`Group "${ref}" was not found.`);
      const owners = groupPolicy.groupOwners(g, agencies);
      if (owners.some((a) => !accessSvc.isSuffixAllowed(authUser, a.suffix))) throw fail(`Group "${ref}" was not found.`);
      groups.push(g);
    }
    source = { fromGroups: groups.map((g) => ({ id: String(g.uuid || g.id), name: g.name })) };
    rows = (await q(
      `SELECT DISTINCT gm.user_id AS id FROM group_members gm WHERE gm.group_id = ANY($1::uuid[]) LIMIT ${MAX_CANDIDATES + 1}`,
      [groups.map((g) => String(g.uuid || g.id))]
    )).rows;
  } else if (input.fromAgencies) {
    const apiActions = require("./apiActions.service");
    const visible = accessSvc.filterAgenciesForUser(authUser, agencies);
    const sfxs = input.fromAgencies.map((ref) => {
      const r = apiActions.resolveAgency(ref, visible);
      if (r.error) throw fail(r.error);
      return norm(r.agency.suffix);
    });
    source = { fromAgencies: [...new Set(sfxs)].sort() };
    // Every live user's agency fields are read and resolved the way the rest
    // of the portal does (suffix, name, abbreviation, then the username), and
    // only users of the chosen agencies are kept, before the cap applies.
    // A light read: a few short columns per user.
    const chosen = new Set(source.fromAgencies);
    const all = (await q(
      `SELECT id, username, agency, agency_name, agency_abbreviation,
              attributes->>'agency' AS a_agency, attributes->>'agency_name' AS a_name,
              attributes->>'agency_abbreviation' AS a_abbr
         FROM users WHERE pending_delete = false`
    )).rows;
    rows = all.filter((r) => {
      const sfx = accessSvc.resolveAgencySuffixFromUser({
        username: r.username,
        attributes: {
          agency: r.agency || r.a_agency || "",
          agency_name: r.agency_name || r.a_name || "",
          agency_abbreviation: r.agency_abbreviation || r.a_abbr || "",
        },
      });
      return chosen.has(norm(sfx));
    });
  } else {
    const names = [...new Set(input.usernames.map(norm))];
    source = { usernames: names.sort() };
    rows = (await q(`SELECT id FROM users WHERE pending_delete = false AND lower(username) = ANY($1::text[])`, [names])).rows;
  }
  if (rows.length > MAX_CANDIDATES) throw fail(`That source has more than ${MAX_CANDIDATES} users; narrow it.`);
  return { ids: rows.map((r) => String(r.id)), source };
}

async function validateBulkAdd(body, authUser) {
  const input = pickBulkInput(body);
  const agencies = agenciesStore.load();
  // Missing, protected and out-of-scope targets all get the same answer.
  const notWritable = () =>
    fail(`Group "${input.group}" was not found, or the API can't add members to it (it must be an unprotected group owned by an agency this token covers, or a shared TAK channel if the token has Can add users to shared groups).`);
  const target = await resolveGroup(input.group).catch((e) => {
    throw /More than one/.test(e.message) ? e : notWritable();
  });
  if (!groupPolicy.canApiAddMembers(target, authUser, { agencies })) throw notWritable();
  const shared = groupPolicy.isOpenSharedGroup(target, { agencies });
  const targetId = String(target.uuid || target.id);
  const { ids, source } = await candidateIds(input, authUser, agencies);
  const users = await loadUsers(ids, db.query.bind(db));
  const { eligible, skipped } = resolveEligibleBulkUsers(users, {
    authUser, agencies, targetId, onlyAgencies: source.fromAgencies || null, ...checkers(),
  });
  if (!eligible.length) throw fail("No eligible users to add.", 400);
  if (eligible.length > MAX_USERS) throw fail(`${eligible.length} users would be added; at most ${MAX_USERS} per request.`);
  const byId = new Map(users.map((u) => [u.id, u]));
  // In the plan, so a group that becomes shared after approval needs approving again.
  const plan = { target: { id: targetId, name: target.name, ...(shared ? { shared: true } : {}) }, userIds: eligible, source };
  const preview = {
    target: target.name,
    ...(shared ? { shared: true } : {}),
    add: eligible.length,
    examples: eligible.slice(0, 20).map((id) => byId.get(id)?.username),
    skipped,
    // Missing and out-of-scope names counted together, by name.
    ...(input.usernames
      ? {
          usernamesNotUsable: source.usernames.filter(
            (n) => !users.some((u) => norm(u.username) === n && u.agencySuffix && accessSvc.isSuffixAllowed(authUser, norm(u.agencySuffix)))
          ).length,
        }
      : {}),
  };
  const owner = groupPolicy.groupOwners(target, agencies)[0];
  const agencySuffixes = owner ? [norm(owner.suffix)] : [...new Set(eligible.map((id) => norm(byId.get(id)?.agencySuffix)))].sort();
  return { ok: true, payload: input, plan, preview, agencySuffixes };
}

async function executeBulkAdd(_payload, plan, authUser, ctx) {
  const targetId = plan.target.id;
  await groupsSvc.bulkAddUsersToGroup(targetId, plan.userIds, {
    // Inside the write transaction: serialize member changes to this group,
    // lock the approved users, share-lock the group and re-check both.
    beforeWrite: async (c) => {
      const q = c.query.bind(c);
      // Wait at most 15s for any lock below rather than holding a request open.
      await q("SET LOCAL lock_timeout = '15s'");
      await q("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`group-members:${targetId}`]);
      // Users before the group row: every membership writer locks its users
      // first (directoryRepo lockUsersForMembershipChange), and group delete
      // locks the members before deleting the row. Taking the group first
      // would deadlock with a delete. Once these locks are held nobody else
      // can change these users' memberships until this commits, so the
      // re-check below reads their final memberships.
      await directoryRepo.lockUsersForMembershipChange(plan.userIds, c);
      const [g] = await directoryRepo.getGroupsByPksForShare([targetId], c);
      const users = await loadUsers(plan.userIds, q);
      // The rows are locked, but agencies live in memory and may claim the group
      // at any await, so this also runs again right before the insert.
      const check = () => {
        const agencies = agenciesStore.load();
        const ok = g && g.name === plan.target.name && groupPolicy.canApiAddMembers(g, authUser, { agencies });
        if (!ok || groupPolicy.isOpenSharedGroup(g, { agencies }) !== (plan.target.shared === true)) {
          throw fail(`"${plan.target.name}" can no longer be changed through the API. Nobody was added.`, 409);
        }
        const { eligible, skipped } = resolveEligibleBulkUsers(users, {
          authUser, agencies, targetId, onlyAgencies: plan.source.fromAgencies || null, ...checkers(),
        });
        if (eligible.length !== plan.userIds.length) {
          const why = Object.entries(skipped).map(([k, v]) => `${v.count} ${k}`).join(", ");
          throw fail(`Some approved users can no longer be added (${why || "not found"}). Nobody was added.`, 409);
        }
      };
      check();
      return check;
    },
    auditInTx: (added, c) =>
      auditSvc.logEventDurable(
        {
          actor: authUser,
          request: ctx.request,
          action: "MASS_ASSIGN_USERS_TO_GROUP",
          targetType: "group",
          targetId: plan.target.name,
          details: {
            targetGroup: plan.target.name,
            ...(plan.target.shared ? { shared: true } : {}),
            added: (added || []).length,
            usernames: (added || []).slice(0, 200).map((u) => u.username),
            source: plan.source,
            created_method: "api",
            api_token: authUser.apiToken?.name,
            api_request: ctx.requestId,
            approved_by: ctx.approvedBy,
          },
        },
        c
      ),
  });
  return { group: plan.target.name, added: plan.userIds.length };
}

module.exports = {
  validateBulkAdd,
  executeBulkAdd,
  resolveEligibleBulkUsers,
  pickBulkInput,
  MAX_USERS,
};
