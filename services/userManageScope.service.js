"use strict";

/**
 * Who may act on which directory user, and which group memberships a scoped
 * (non-global) admin may change. Every /api/users/:userId mutation, user
 * creation, template group edits and group-side member changes go through here.
 * See docs/internal/auth-and-permissions.md, "Acting on another user".
 */

const users = require("./users.service");
const groupsSvc = require("./groups.service");
const accessSvc = require("./access.service");
const authzRoles = require("./authzRoles.service");
const directoryRepo = require("./directoryRepo.service");

function deny(status, error) {
  return { ok: false, status, error };
}

function idList(raw) {
  return Array.isArray(raw)
    ? raw.map((x) => String(x ?? "").trim()).filter(Boolean)
    : [];
}

/** True when the group name grants a portal role (Global Admin or any Agency Admin). */
function isAdminRoleGroupName(name) {
  const n = String(name || "").trim();
  if (!n) return false;
  const roles = authzRoles.computePortalRolesFromGroupNames([n]);
  return !!(roles.isGlobalAdmin || roles.isAgencyAdmin);
}

async function loadGroupNames(user) {
  const names = [];
  for (const gid of idList(user?.groups)) {
    try {
      const g = await groupsSvc.getGroupById(gid);
      if (g && g.name) names.push(g.name);
    } catch (_) {
      // missing group: ignore
    }
  }
  return names;
}

/**
 * Whether authUser may change userId (password, email, groups, delete, …).
 * Non-global admins: the target must be in their agencies, must not be a
 * Global Admin, and must not be an admin of any agency outside theirs.
 * @returns {Promise<{ok:true,user:object,access:object}|{ok:false,status:number,error:string}>}
 */
async function checkCanManageUser(authUser, userId) {
  if (!authUser) return deny(401, "Unauthorized");
  const access = accessSvc.getAgencyAccess(authUser);

  const user = await users.getUserById(userId).catch(() => null);
  if (!user) return deny(404, "User not found.");
  if (access.isGlobalAdmin) return { ok: true, user, access };

  if (!accessSvc.isUserInAllowedAgencies(authUser, user)) {
    return deny(403, "You do not have access to that user.");
  }

  const refusal = targetRoleRefusal(authUser, access, await loadGroupNames(user));
  if (refusal) return deny(403, refusal);
  return { ok: true, user, access };
}

/** Why a scoped admin may not act on a user holding these groups, or null. */
function targetRoleRefusal(authUser, access, groupNames) {
  const roles = authzRoles.computePortalRolesFromGroupNames(groupNames);
  if (roles.isGlobalAdmin) return "Only a Global Admin can change a Global Admin.";
  // Their suffix list only shows today's agencies, so it can look no wider than
  // a scoped admin's; the role also covers every future agency.
  if (accessSvc.hasAllAgenciesAdminGroup(groupNames) && !accessSvc.userManagesAllAgencies(authUser)) {
    return "This admin manages all agencies. Ask a Global Admin to make this change.";
  }
  if (roles.isAgencyAdmin) {
    const mine = new Set(
      (access.allowedAgencySuffixes || []).map(accessSvc.normalizeSuffix).filter(Boolean)
    );
    const outside = (roles.allowedAgencySuffixes || [])
      .map(accessSvc.normalizeSuffix)
      .filter((s) => s && !mine.has(s));
    if (outside.length) {
      return "This admin manages agencies outside yours. Ask a Global Admin to make this change.";
    }
  }
  return null;
}

/** Why a scoped admin may not add or remove this group, or null when allowed. */
function groupChangeRefusal(authUser, group) {
  if (isAdminRoleGroupName(group?.name)) {
    return "Only a Global Admin can add or remove admin groups. Use Permissions to change a role.";
  }
  if (!accessSvc.canUserModifyGroup(authUser, group)) {
    return `You cannot add or remove the group "${group?.name || group?.pk}".`;
  }
  return null;
}

/**
 * Check a membership change on one user. Only groups that actually change are
 * checked, so groups the admin can't see (kept by the UI) are fine.
 * @param {object} authUser
 * @param {object} user  target user (needs .groups)
 * @param {{set?: string[], add?: string[], remove?: string[], preserveMutualAidGroups?: boolean}} change
 */
async function checkGroupChange(authUser, user, change = {}) {
  const access = accessSvc.getAgencyAccess(authUser);
  if (access.isGlobalAdmin) return { ok: true };

  const before = idList(user?.groups);
  const set = Array.isArray(change.set) ? idList(change.set) : null;
  const add = idList(change.add);
  const remove = idList(change.remove);

  const tokens = [...new Set([...before, ...(set || []), ...add, ...remove])];
  const rows = tokens.length ? await directoryRepo.getGroupsByPks(tokens) : [];
  const byToken = new Map();
  const byKey = new Map();
  for (const g of rows || []) {
    const key = String(g.pk ?? g.id ?? "").trim();
    if (!key) continue;
    byKey.set(key, g);
    for (const t of [g.pk, g.id, g.uuid, g.authentik_pk]) {
      const s = String(t ?? "").trim();
      if (s) byToken.set(s, key);
    }
  }
  const canon = (t) => byToken.get(t) || `?${t}`;

  const beforeSet = new Set(before.map(canon));
  let afterSet;
  if (set) {
    afterSet = new Set(set.map(canon));
  } else {
    afterSet = new Set(beforeSet);
    for (const t of add) afterSet.add(canon(t));
    for (const t of remove) afterSet.delete(canon(t));
  }

  if (change.preserveMutualAidGroups) {
    // The service puts these back, so leaving them out is not a removal.
    const mutualAidStore = require("./mutualAid.store");
    const ma = new Set([...mutualAidStore.getMutualAidGroupIdSet()].map((x) => canon(String(x))));
    for (const k of beforeSet) if (ma.has(k)) afterSet.add(k);
  }

  const changed = [
    ...[...afterSet].filter((k) => !beforeSet.has(k)),
    ...[...beforeSet].filter((k) => !afterSet.has(k)),
  ];
  for (const key of changed) {
    const g = byKey.get(key);
    if (!g) return deny(400, `Group not found: ${key.replace(/^\?/, "")}`);
    const why = groupChangeRefusal(authUser, g);
    if (why) return deny(403, why);
  }
  return { ok: true };
}

/**
 * A scoped admin's group change (replace, add or remove), re-checked inside
 * the write with the target user's membership lock held. The checks before
 * the write ran on state that may have changed since (say a Global Admin
 * promoted the user or moved them to another agency), so: refuse if the user
 * is now out of this admin's reach (agency or role); refuse groups that are
 * now additions the admin may not make; refuse removing groups the admin may
 * not remove; and, for a replace, keep every current group the admin may not
 * remove (admin-role groups and groups outside their scope).
 * @param {object[]} current  the user's current groups (rows read under the lock)
 * @param {{mode?: "replace"|"add"|"remove", requestedPks?: string[], removeIds?: string[], client?: object, user?: object}} change
 *   requestedPks: Authentik group pks to set (replace) or add; removeIds: ids to remove;
 *   user: the target user, read under the same lock
 * @returns {Promise<{ok:true,keep:object[]}|{ok:false,status:number,error:string}>}
 */
async function checkChangeUnderLock(authUser, current, change = {}) {
  const access = accessSvc.getAgencyAccess(authUser);
  const groups = Array.isArray(current) ? current : [];
  if (access.isGlobalAdmin) return { ok: true, keep: [] };
  const mode = change.mode === "add" || change.mode === "remove" ? change.mode : "replace";
  if (!change.user || !accessSvc.isUserInAllowedAgencies(authUser, change.user)) {
    return deny(403, "You do not have access to that user.");
  }
  const refusal = targetRoleRefusal(authUser, access, groups.map((g) => g?.name).filter(Boolean));
  if (refusal) return deny(403, refusal);

  const tokensOf = (g) => [g?.pk, g?.authentik_pk, g?.uuid, g?.id].map((t) => String(t ?? "").trim()).filter(Boolean);

  if (mode === "remove") {
    const drop = new Set(idList(change.removeIds));
    for (const g of groups) {
      if (!tokensOf(g).some((t) => drop.has(t))) continue;
      const why = groupChangeRefusal(authUser, g);
      if (why) return deny(403, why);
    }
    return { ok: true, keep: [] };
  }

  const have = new Set(groups.flatMap(tokensOf));
  const added = idList(change.requestedPks).filter((pk) => !have.has(pk));
  if (added.length) {
    const rows = (await directoryRepo.getGroupsByPks(added, change.client)) || [];
    for (const pk of added) {
      const g = rows.find((r) => tokensOf(r).includes(pk));
      if (!g) return deny(400, `Group not found: ${pk}`);
      const why = groupChangeRefusal(authUser, g);
      if (why) return deny(403, why);
    }
  }
  const keep = mode === "replace" ? groups.filter((g) => groupChangeRefusal(authUser, g)) : [];
  return { ok: true, keep };
}

/** Groups picked for a new user (manual selection): each must be one the admin may assign. */
async function checkAssignableGroupIds(authUser, groupIds) {
  const access = accessSvc.getAgencyAccess(authUser);
  if (access.isGlobalAdmin) return { ok: true };
  return checkGroupChange(authUser, { groups: [] }, { add: groupIds });
}

/** A group-side member change (mass assign / unassign, delete) on one group. */
function checkCanChangeGroupMembers(authUser, group) {
  const access = accessSvc.getAgencyAccess(authUser);
  if (access.isGlobalAdmin) return { ok: true };
  if (!group) return deny(404, "Group not found.");
  const why = groupChangeRefusal(authUser, group);
  return why ? deny(403, why) : { ok: true };
}

/**
 * Template group names a scoped admin adds. Admin-role groups are refused:
 * a template save rewrites the groups of every user on it.
 */
function checkTemplateGroupNames(authUser, addedNames) {
  const access = accessSvc.getAgencyAccess(authUser);
  if (access.isGlobalAdmin) return { ok: true };
  const bad = (Array.isArray(addedNames) ? addedNames : []).find(isAdminRoleGroupName);
  if (bad) {
    return deny(403, `Only a Global Admin can put the admin group "${bad}" in a template.`);
  }
  return { ok: true };
}

module.exports = {
  isAdminRoleGroupName,
  checkCanManageUser,
  checkGroupChange,
  checkAssignableGroupIds,
  checkCanChangeGroupMembers,
  checkTemplateGroupNames,
  checkChangeUnderLock,
};
