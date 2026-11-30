// Token API "add users to a group": who is eligible, and what input is accepted.
const assert = require("assert");

const SETTINGS = {};
const settingsStore = require("../services/settings.service");
settingsStore.get = (n, fallback) => (n in SETTINGS ? SETTINGS[n] : fallback);
const mutualAidStore = require("../services/mutualAid.store");
mutualAidStore.load = () => [];
const apiTokens = require("../services/apiTokens.service");
const { resolveEligibleBulkUsers, pickBulkInput } = require("../services/apiBulkActions.service");
const usersSvc = require("../services/users.service");

const AGENCIES = [
  { suffix: "rcso", name: "Riverbend County Sheriff", groupPrefix: "RCSO", countyAbbrev: "RBD" },
  { suffix: "oth", name: "Other Town Police", groupPrefix: "OTH", countyAbbrev: "OTH" },
];
const authUser = apiTokens.buildAuthUserForToken({ id: "t", name: "t", agency_suffixes: ["rcso"], all_agencies: false }, AGENCIES);
const patrol = { uuid: "g-patrol", id: "g-patrol", pk: "1", name: "tak_RCSO Patrol", attributes: { created_type: "Agency", created_type_detail: "Riverbend County Sheriff" } };
const adminGroup = { uuid: "g-admin", id: "g-admin", pk: "2", name: "authentik-RBD-RCSO-AgencyAdmin", attributes: { created_type: "Agency", created_type_detail: "Riverbend County Sheriff" } };
const target = { uuid: "g-target", id: "g-target", pk: "3", name: "tak_RCSO Night" };

const u = (id, extra = {}) => ({
  id, username: `${id}rcso`, isActive: true, pendingDelete: false, synced: true, isSuperuser: false, type: "internal",
  attributes: {}, agencySuffix: "rcso", groups: [patrol], ...extra,
});
SETTINGS.USERS_HIDDEN_PREFIXES = "svc-";
SETTINGS.USERS_ACTIONS_HIDDEN_PREFIXES = "locked-";
const users = [
  u("a"),
  u("b", { agencySuffix: "oth", username: "secret.oth" }),
  u("c", { agencySuffix: "" }),
  u("d", { isActive: false }),
  u("e", { pendingDelete: true }),
  u("f", { username: "svc-bot" }),
  u("g", { username: "locked-x" }),
  u("h", { attributes: { mutual_aid: true } }),
  u("i", { username: "nodered-feed" }),
  u("j", { attributes: { integration_type: "nodered" } }),
  u("k", { groups: [patrol, adminGroup] }),
  u("l", { groups: [patrol, target] }),
  u("m"),
  u("n", { synced: false }),
  u("o", { isSuperuser: true }),
  u("p", { type: "service_account" }),
  u("q", { type: "internal_service_account" }),
  u("r", { attributes: { tak_portal_hidden: "true" } }),
];
const r = resolveEligibleBulkUsers(users, {
  authUser,
  agencies: AGENCIES,
  targetId: "g-target",
  isHidden: require("../services/portalHidden.util").isUserHidden,
  isLocked: usersSvc.isUserActionLocked,
});
assert.deepStrictEqual(r.eligible, ["a", "m"]);
assert.deepStrictEqual(
  Object.fromEntries(Object.entries(r.skipped).map(([k, v]) => [k, v.count])),
  { inactive: 2, not_synced: 1, admin_or_service_account: 3, locked: 1, mutual_aid: 1, integration: 2, protected_member: 1, already_member: 1 }
);
// Out of scope, no agency and hidden users are dropped without a count or a name.
assert.ok(!JSON.stringify(r.skipped).includes("secret.oth"));
assert.ok(!/svc-bot|rrcso/.test(JSON.stringify(r)), "hidden users leave no trace");
assert.ok(!("out_of_scope" in r.skipped) && !("no_agency" in r.skipped));
assert.deepStrictEqual(r.skipped.protected_member.examples, ["krcso"]);
// fromAgencies keeps only the chosen agencies, even when the token covers more.
const wide = apiTokens.buildAuthUserForToken({ id: "t2", name: "t", agency_suffixes: ["rcso", "oth"], all_agencies: false }, AGENCIES);
const only = resolveEligibleBulkUsers([u("a"), u("z", { agencySuffix: "oth", username: "zoth" })], {
  authUser: wide, agencies: AGENCIES, targetId: "g-target", onlyAgencies: ["rcso"],
  isHidden: () => false, isLocked: () => false,
});
assert.deepStrictEqual(only.eligible, ["a"]);

// Input: exactly one source, allowlisted fields, bounded lists.
assert.deepStrictEqual(pickBulkInput({ group: " Night ", usernames: [" a "] }), { group: "Night", usernames: ["a"] });
for (const [body, re] of [
  [{ usernames: ["a"] }, /group is required/],
  [{ group: "x" }, /exactly one/],
  [{ group: "x", usernames: ["a"], fromAgencies: ["rcso"] }, /exactly one/],
  [{ group: "x", usernames: [] }, /empty/],
  [{ group: "x", usernames: "a" }, /must be a list/],
  [{ group: "x", usernames: [1] }, /must be text/],
  [{ group: "x", fromGroups: Array(21).fill("g") }, /at most 20/],
  [{ group: "x", usernames: ["a"], remove: true }, /remove is not accepted/],
]) {
  assert.throws(() => pickBulkInput(body), re, JSON.stringify(body));
}
console.log("apiBulkAdd tests passed");
