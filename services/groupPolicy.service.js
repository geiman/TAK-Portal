// services/groupPolicy.service.js
//
// Group rules for writes made with an API token. The human helpers in
// access.service (filterGroupsForUser, canUserModifyGroup) also allow shared
// county/state groups listed in allowedAdminGroupIds and mutual aid groups,
// which is right for a person clicking in the UI but too broad for a caller
// driven by an LLM that reads outside email and spreadsheets. API writes use
// these narrower checks as the final decision.

const { getString } = require("./env");
const agenciesStore = require("./agencies.service");
const accessSvc = require("./access.service");
const groupsSvc = require("./groups.service");
const mutualAidStore = require("./mutualAid.store");

function parseList(raw) {
  return String(raw || "")
    .split(",")
    .map((g) => g.trim().toLowerCase())
    .filter(Boolean);
}

// Authentik names may or may not carry the tak_ prefix depending on who
// created the group, so every comparison checks both spellings.
function nameKeys(name) {
  const n = String(name || "").trim().toLowerCase();
  if (!n) return [];
  const bare = n.startsWith("tak_") ? n.slice(4) : n;
  return Array.from(new Set([n, bare, `tak_${bare}`]));
}

function anyKeyIn(name, set) {
  return nameKeys(name).some((k) => set.has(k));
}

/** Lowercased names of every group that grants portal admin or access. */
function privilegedGroupNameSet(agencies = agenciesStore.load()) {
  const out = new Set();
  const add = (n) => nameKeys(n).forEach((k) => out.add(k));
  parseList(getString("PORTAL_AUTH_REQUIRED_GROUP", "")).forEach(add);
  parseList(getString("PORTAL_BRIDGE_MEMBER_GROUPS", "")).forEach(add);
  add(accessSvc.ALL_AGENCIES_ADMIN_GROUP_NAME);
  for (const a of Array.isArray(agencies) ? agencies : []) {
    accessSvc.getAllAgencyAdminGroupNames(a).forEach(add);
    const manual = a?.adminGroups != null ? a.adminGroups : a?.adminGroup;
    accessSvc.normalizeGroupList(Array.isArray(manual) ? manual.join(",") : manual).forEach(add);
  }
  return out;
}

function isMutualAidName(name) {
  return nameKeys(name).some((k) => k.startsWith("ma -") || k.startsWith("ma-"));
}

/**
 * Reasons a group name alone is off limits. Used both for existing groups and
 * for names a caller wants to create, so a new group can't take an admin name.
 */
function protectedNameReasons(name, { agencies = agenciesStore.load() } = {}) {
  const reasons = [];
  const n = String(name || "").trim();
  if (!n) return reasons;
  if (anyKeyIn(n, privilegedGroupNameSet(agencies))) reasons.push("admin_group");
  // Any -AgencyAdmin name, even one no agency uses yet: groups.service keeps
  // these names without the tak_ prefix, and a future agency may claim it.
  if (groupsSvc.isAgencyAdminGroupName(n) || groupsSvc.isAgencyAdminGroupName(n.replace(/^tak_/i, ""))) {
    if (!reasons.includes("admin_group")) reasons.push("agency_admin_name");
  }
  if (isMutualAidName(n)) reasons.push("mutual_aid");
  if (nameKeys(n).some((k) => groupsSvc.isGroupActionLocked(k))) reasons.push("action_locked");
  return reasons;
}

// A mutual aid record may hold the group's local UUID or its later Authentik
// pk, so match on every ID the group has. Legacy imports may have only a
// name; match by name only for those, because names aren't unique and a
// record with an ID must not protect some other group that shares its name.
function isMutualAidLinkedGroup(group) {
  const ids = new Set(
    [group?.pk, group?.id, group?.uuid, group?.authentik_pk]
      .map((v) => String(v ?? "").trim())
      .filter(Boolean)
  );
  const names = new Set(nameKeys(group?.name));
  return mutualAidStore.load().some((item) => {
    const gid = String(item?.groupId ?? "").trim();
    if (gid) return ids.has(gid);
    return nameKeys(item?.groupName).some((k) => names.has(k));
  });
}

/**
 * Classify an existing group. `group` is a directory group ({ pk, name, attributes }).
 * Returns { protected, reasons }.
 */
function classifyProtectedGroup(group, { agencies = agenciesStore.load() } = {}) {
  const reasons = protectedNameReasons(group?.name, { agencies });
  // Members of an Authentik superuser group are Authentik admins.
  if (group?.is_superuser === true) reasons.push("superuser");
  if (accessSvc.isGroupMarkedPrivate(group)) reasons.push("private");
  // Portal-hidden groups (tak_portal_hidden, or a hidden prefix) are not for tokens.
  if (require("./portalHidden.util").isGroupHidden(group)) reasons.push("hidden");
  if (!reasons.includes("mutual_aid") && isMutualAidLinkedGroup(group)) reasons.push("mutual_aid");
  return { protected: reasons.length > 0, reasons };
}

/**
 * Agencies that own a group. Current groups carry created_type=Agency and the
 * agency's full name. Older ones may carry only the abbreviation, or nothing,
 * and the portal still assigns them to an agency by name prefix
 * (findAgencyForGroup); those count as owned here too, so an old group of an
 * out-of-scope agency isn't mistaken for a shared one.
 */
const GEOGRAPHIC_TYPES = new Set(["state", "county", "region"]);

function groupOwners(group, agencies = agenciesStore.load()) {
  const list = Array.isArray(agencies) ? agencies : [];
  const strict = list.filter((a) => agenciesStore.isAgencyOwnedGroup(group, a));
  if (strict.length) return strict;
  // Geographic groups are shared even if their name starts with some agency's
  // prefix (an agency "TN" must not claim "tak_TN Interop"). Every other type
  // still gets the name check: old agency groups were sometimes tagged Global
  // or Generic, and refusing a real Global group that looks like an agency's
  // is the safer mistake (the preflight report lists it).
  const type = String(group?.attributes?.created_type || "").trim().toLowerCase();
  if (GEOGRAPHIC_TYPES.has(type)) return [];
  const legacy = agenciesStore.findAgencyForGroup(group, list);
  return legacy ? [legacy] : [];
}

/** The in-scope agency that owns this group, or null. */
function owningAgencyInScope(group, authUser, agencies = agenciesStore.load()) {
  const owner = (Array.isArray(agencies) ? agencies : []).filter((a) => agenciesStore.isAgencyOwnedGroup(group, a));
  // Agency names should be unique; if not, ownership is ambiguous.
  if (owner.length !== 1) return null;
  return accessSvc.isSuffixAllowed(authUser, owner[0].suffix) ? owner[0] : null;
}

/**
 * An API token may write to (create, template, add members to) a group only
 * when an in-scope agency owns it and it is not protected.
 */
function isApiWritableGroup(group, authUser, { agencies = agenciesStore.load() } = {}) {
  if (!group || group.pk == null) return false;
  if (!owningAgencyInScope(group, authUser, agencies)) return false;
  return !classifyProtectedGroup(group, { agencies }).protected;
}

// Having no owning agency doesn't make a group a shared channel: Authentik also
// holds other apps' groups (no tak_ prefix) and TAK Server's own role groups
// (tak_ROLE_ADMIN makes its members TAK admins). A group marked as an agency's
// whose agency can't be found (deleted, renamed) isn't shared either. Only an
// admin may use those.
function isSharedChannel(group) {
  const name = String(group?.name || "").trim();
  const attrs = group?.attributes || {};
  if (String(attrs.created_type || "").trim().toLowerCase() === "agency" || String(attrs.agency_id || "").trim()) return false;
  return /^tak_/i.test(name) && !/^tak_\s*role_/i.test(name);
}

/** An unprotected shared channel that no agency owns, whatever the token may do with it. */
function isOpenSharedGroup(group, { agencies = agenciesStore.load() } = {}) {
  if (!group || group.pk == null || !isSharedChannel(group)) return false;
  if (groupOwners(group, agencies).length) return false;
  return !classifyProtectedGroup(group, { agencies }).protected;
}

/**
 * Whether a token may add members to a group: one it may write to, or, with
 * canAssignSharedGroups, an open shared channel. Kept apart from
 * isApiWritableGroup so that permission doesn't widen templates.
 */
function canApiAddMembers(group, authUser, { agencies = agenciesStore.load() } = {}) {
  if (isApiWritableGroup(group, authUser, { agencies })) return true;
  return authUser?.apiToken?.canAssignSharedGroups === true && isOpenSharedGroup(group, { agencies });
}

/**
 * Groups a new API-created user would join (from their template). Refused:
 * protected groups, groups more than one agency claims, and groups owned by
 * an agency outside the token's scope. Groups no agency owns (shared
 * county/state/region ones an admin put in the template) are allowed and
 * returned so the approver sees them.
 * Returns { errors: string[], shared: [{ id, name }] }.
 */
function checkUserGroupsForApi(groupIds, groups, authUser, { agencies = agenciesStore.load() } = {}) {
  const byId = new Map((Array.isArray(groups) ? groups : []).map((g) => [String(g?.pk), g]));
  const errors = [];
  const shared = [];
  for (const id of Array.isArray(groupIds) ? groupIds : []) {
    const g = byId.get(String(id));
    if (!g) {
      errors.push(`Group ${id} from the template was not found.`);
      continue;
    }
    const c = classifyProtectedGroup(g, { agencies });
    if (c.protected) {
      errors.push(`Template group "${g.name}" can't be assigned through the API (${c.reasons.join(", ")}).`);
      continue;
    }
    const owners = groupOwners(g, agencies);
    if (owners.length > 1) {
      errors.push(`Template group "${g.name}" is claimed by more than one agency; fix it in the portal.`);
    } else if (owners.length === 1 && !accessSvc.isSuffixAllowed(authUser, owners[0].suffix)) {
      // Don't name the other agency: it's outside this token's scope.
      errors.push(`Template group "${g.name}" belongs to an agency this token can't access.`);
    } else if (!owners.length) {
      shared.push({ id: String(g.pk), name: g.name });
    }
  }
  return { errors, shared };
}

module.exports = {
  groupOwners,
  checkUserGroupsForApi,
  nameKeys,
  privilegedGroupNameSet,
  protectedNameReasons,
  classifyProtectedGroup,
  owningAgencyInScope,
  isApiWritableGroup,
  isSharedChannel,
  isOpenSharedGroup,
  canApiAddMembers,
};
