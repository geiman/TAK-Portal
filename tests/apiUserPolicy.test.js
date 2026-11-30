// Token API user rows: template groups must pass the API group policy, agency
// lookups only see in-scope agencies, and errors don't name out-of-scope users.
const assert = require("assert");

const settingsStore = require("../services/settings.service");
settingsStore.get = (_name, fallback) => fallback;

const agenciesStore = require("../services/agencies.service");
const users = require("../services/users.service");
const directoryRepo = require("../services/directoryRepo.service");
const mutualAidStore = require("../services/mutualAid.store");
const apiTokens = require("../services/apiTokens.service");
const apiActions = require("../services/apiActions.service");

const AGENCIES = [
  { suffix: "rcso", name: "Riverbend County Sheriff", groupPrefix: "RCSO", countyAbbrev: "RBD" },
  { suffix: "rfd", name: "Riverbend Fire", groupPrefix: "RFD", countyAbbrev: "RBD" },
  // Out of scope for the token below. Its abbreviation collides with rfd's suffix.
  { suffix: "oth", name: "Other Town Police", groupPrefix: "RFD2", countyAbbrev: "OTH" },
  { suffix: "amb", name: "Ambiguous One", groupPrefix: "dup", countyAbbrev: "A" },
  { suffix: "dup", name: "Ambiguous Two", groupPrefix: "AMB2", countyAbbrev: "B" },
];
agenciesStore.load = () => AGENCIES;
mutualAidStore.load = () => [];

const tokenUser = apiTokens.buildAuthUserForToken(
  { id: "t1", name: "t", agency_suffixes: ["rcso", "rfd", "amb", "dup"], all_agencies: false },
  AGENCIES
);

const owned = (pk, name, agencyName) => ({
  pk, name, attributes: { created_type: "Agency", created_type_detail: agencyName },
});
const GROUPS = {
  g_main: owned("g_main", "tak_RCSO Main", "Riverbend County Sheriff"),
  g_fire: owned("g_fire", "tak_RFD Main", "Riverbend Fire"),
  g_other: owned("g_other", "tak_OTH Main", "Other Town Police"),
  g_shared: { pk: "g_shared", name: "tak_TN Interop", attributes: { created_type: "State", created_type_detail: "TN" } },
  g_private: { ...owned("g_private", "tak_RCSO Command", "Riverbend County Sheriff"), attributes: { created_type: "Agency", created_type_detail: "Riverbend County Sheriff", private: "yes" } },
  g_admin: owned("g_admin", "authentik-RBD-RCSO-AgencyAdmin", "Riverbend County Sheriff"),
  g_ma: { pk: "g_ma", name: "MA - County Fair", attributes: {} },
};
directoryRepo.getGroupsByPks = async (ids) => ids.map((id) => GROUPS[id]).filter(Boolean);

let nextGroupIds = ["g_main"];
let nextError = null;
users.getTemplatesForAgency = () => [{ name: "Patrol", isDefault: true, groups: [] }];
users.createUser = async (payload, opts) => {
  if (nextError) throw nextError;
  const username = `${payload.badge}${payload.agencySuffix}`;
  const effect = { username, email: payload.email, groupIds: [...nextGroupIds].sort() };
  if (opts.dryRun) return { dryRun: true, preview: { username, email: payload.email, agencySuffix: payload.agencySuffix }, effect, warnings: [] };
  return { user: { pk: "u1", username } };
};

const row = (extra = {}) => ({ badge: "101", firstName: "A", lastName: "B", email: "a@example.org", agency: "rcso", ...extra });

(async () => {
  // --- group policy ---
  const { checkUserGroupsForApi } = require("../services/groupPolicy.service");
  const all = Object.keys(GROUPS);
  const res = checkUserGroupsForApi(all, Object.values(GROUPS), tokenUser, { agencies: AGENCIES });
  const text = res.errors.join("\n");
  assert.match(text, /RCSO Command.*private/);
  assert.match(text, /AgencyAdmin.*admin_group|AgencyAdmin.*agency_admin_name/);
  assert.match(text, /MA - County Fair.*mutual_aid/);
  assert.match(text, /OTH Main.*agency this token can't access/);
  assert.ok(!/Other Town/.test(text), "out-of-scope agency not named");
  assert.ok(!/RCSO Main|RFD Main/.test(text), "in-scope agency groups allowed");
  assert.deepStrictEqual(res.shared, [{ id: "g_shared", name: "tak_TN Interop" }]);
  assert.match(checkUserGroupsForApi(["nope"], [], tokenUser, { agencies: AGENCIES }).errors[0], /not found/);

  // Older groups of an out-of-scope agency, without the current ownership
  // attributes, are still that agency's (by abbreviation, or by name prefix).
  const legacyByName = { pk: "l1", name: "tak_RFD2 Patrol", attributes: {} };
  const legacyByAbbrev = { pk: "l2", name: "Night Shift", attributes: { created_type: "Agency", created_type_detail: "RFD2" } };
  const legacyInScope = { pk: "l3", name: "tak_RCSO Night", attributes: {} };
  const lg = checkUserGroupsForApi(["l1", "l2", "l3"], [legacyByName, legacyByAbbrev, legacyInScope], tokenUser, { agencies: AGENCIES });
  assert.strictEqual(lg.errors.length, 2, lg.errors.join(" | "));
  assert.ok(lg.errors.every((e) => /agency this token can't access/.test(e)));
  assert.deepStrictEqual(lg.shared, [], "an in-scope legacy group is owned, not shared");

  // An out-of-scope agency whose prefix matches a State group's name doesn't
  // claim it; an untyped group with that prefix is still that agency's.
  const withTn = [...AGENCIES, { suffix: "tnx", name: "TN Example", groupPrefix: "TN", countyAbbrev: "X" }];
  const stateGroup = { pk: "s1", name: "tak_TN Interop", attributes: { created_type: "State", created_type_detail: "TN" } };
  const untypedTn = { pk: "s2", name: "tak_TN Patrol", attributes: {} };
  const tn = checkUserGroupsForApi(["s1", "s2"], [stateGroup, untypedTn], tokenUser, { agencies: withTn });
  assert.deepStrictEqual(tn.shared, [{ id: "s1", name: "tak_TN Interop" }]);
  assert.strictEqual(tn.errors.length, 1);
  assert.match(tn.errors[0], /TN Patrol.*can't access/);

  // Old agency groups mis-tagged Global or Generic are still the agency's.
  const misGlobal = { pk: "m1", name: "tak_RFD2 Patrol", attributes: { created_type: "Global" } };
  const misGeneric = { pk: "m2", name: "tak_RFD2 Night", attributes: { created_type: "Generic" } };
  const realGlobal = { pk: "m3", name: "tak_All Hands", attributes: { created_type: "Global" } };
  const mis = checkUserGroupsForApi(["m1", "m2", "m3"], [misGlobal, misGeneric, realGlobal], tokenUser, { agencies: AGENCIES });
  assert.strictEqual(mis.errors.length, 2, mis.errors.join(" | "));
  assert.ok(mis.errors.every((e) => /can't access/.test(e)));
  assert.deepStrictEqual(mis.shared, [{ id: "m3", name: "tak_All Hands" }], "a Global group no agency's prefix matches stays shared");
  // County and Region are exempt like State.
  for (const t of ["County", "Region"]) {
    const geo = checkUserGroupsForApi(["x"], [{ pk: "x", name: "tak_RFD2 Interop", attributes: { created_type: t } }], tokenUser, { agencies: AGENCIES });
    assert.deepStrictEqual(geo.errors, [], t);
  }

  // Validate: a template with a protected group refuses the row.
  nextGroupIds = ["g_main", "g_private"];
  let v = await apiActions.ACTIONS.create_users.validate({ users: [row()] }, tokenUser);
  assert.strictEqual(v.ok, false);
  assert.match(v.preview.results[0].error, /private/);

  // Shared groups pass and are shown to the approver.
  nextGroupIds = ["g_main", "g_shared"];
  v = await apiActions.ACTIONS.create_users.validate({ users: [row()] }, tokenUser);
  assert.strictEqual(v.ok, true);
  assert.deepStrictEqual(v.preview.results[0].preview.sharedGroups, [{ id: "g_shared", name: "tak_TN Interop" }]);
  assert.ok(v.preview.results[0].warnings.some((w) => /TN Interop/.test(w)));

  // Execute passes a guard that re-reads the groups inside the create
  // transaction: a group made private after the execute-time check (here,
  // only in the locked re-read) is refused there.
  let guardSeen = null;
  const realCreate0 = users.createUser;
  users.createUser = async (p, o) => {
    if (o.dryRun) return realCreate0(p, o);
    guardSeen = o.groupGuard;
    await o.groupGuard(o.expectedEffect.groupIds, { fake: true });
    return realCreate0(p, o);
  };
  apiTokens.isTokenActive = async () => true;
  directoryRepo.getGroupsByPksForShare = async (ids, c) => {
    assert.deepStrictEqual(c, { fake: true }, "uses the transaction client");
    return ids.map((id) => (id === "g_shared" ? { ...GROUPS.g_shared, attributes: { ...GROUPS.g_shared.attributes, private: "yes" } } : GROUPS[id]));
  };
  const late = await apiActions.ACTIONS.create_users.execute(v.payload, v.plan, tokenUser, { stillRunning: async () => true });
  assert.strictEqual(typeof guardSeen, "function");
  assert.strictEqual(late.ok, 0);
  assert.match(late.results[0].error, /private/);
  directoryRepo.getGroupsByPksForShare = async (ids) => ids.map((id) => GROUPS[id]);
  const fine = await apiActions.ACTIONS.create_users.execute(v.payload, v.plan, tokenUser, { stillRunning: async () => true });
  assert.strictEqual(fine.ok, 1, JSON.stringify(fine.results));
  users.createUser = realCreate0;

  // Execute: a group that became protected after approval is refused before writing.
  const plan = v.plan;
  GROUPS.g_shared.attributes.private = "yes";
  let writes = 0;
  const realCreate = users.createUser;
  users.createUser = async (p, o) => { if (!o.dryRun) writes += 1; return realCreate(p, o); };
  apiTokens.isTokenActive = async () => true;
  const ex = await apiActions.ACTIONS.create_users.execute(v.payload, plan, tokenUser, { stillRunning: async () => true });
  assert.strictEqual(ex.ok, 0);
  assert.match(ex.results[0].error, /private/);
  assert.strictEqual(writes, 0);
  delete GROUPS.g_shared.attributes.private;
  users.createUser = realCreate;

  // --- agency lookup ---
  const visible = require("../services/access.service").filterAgenciesForUser(tokenUser, AGENCIES);
  assert.strictEqual(apiActions.resolveAgency("RCSO", visible).agency.suffix, "rcso");
  assert.strictEqual(apiActions.resolveAgency("Riverbend Fire", visible).agency.suffix, "rfd");
  // Out of scope reads as not found, without its name.
  const oth = apiActions.resolveAgency("Other Town Police", visible);
  assert.match(oth.error, /not found/);
  // "dup" is one agency's abbreviation and another's suffix: ambiguous...
  assert.match(apiActions.resolveAgency("dup", visible).error, /more than one/);
  // ...unless the caller says it's a suffix.
  assert.strictEqual(apiActions.resolveAgency("dup", visible, { suffixOnly: true }).agency.suffix, "dup");
  nextGroupIds = ["g_main"];
  v = await apiActions.ACTIONS.create_users.validate({ users: [row({ agency: undefined, agencySuffix: "dup" })] }, tokenUser);
  assert.strictEqual(v.preview.results[0].preview.agencySuffix, "dup");
  v = await apiActions.ACTIONS.create_users.validate({ users: [row({ agency: "oth" })] }, tokenUser);
  assert.match(v.preview.results[0].error, /not found/);
  assert.ok(!/Other Town/.test(v.preview.results[0].error));

  // --- duplicate email redaction ---
  const conflict = (u) => Object.assign(new Error(`A user with this email address already exists (${u}).`), { code: "EMAIL_ALREADY_EXISTS", existingUsername: u });
  directoryRepo.getUserByUsername = async (u) => ({ username: u, agency: u.endsWith("oth") ? "oth" : "rcso" });
  nextError = conflict("555oth");
  v = await apiActions.ACTIONS.create_users.validate({ users: [row()] }, tokenUser);
  assert.strictEqual(v.preview.results[0].error, "A user with this email address already exists.");
  nextError = conflict("555rcso");
  v = await apiActions.ACTIONS.create_users.validate({ users: [row()] }, tokenUser);
  assert.match(v.preview.results[0].error, /555rcso/, "in-scope owner is named");
  // In scope but portal-hidden: not named.
  directoryRepo.getUserByUsername = async (u) => ({ username: u, agency: "rcso", attributes: { tak_portal_hidden: "true" } });
  v = await apiActions.ACTIONS.create_users.validate({ users: [row()] }, tokenUser);
  assert.strictEqual(v.preview.results[0].error, "A user with this email address already exists.", "hidden owner is not named");
  directoryRepo.getUserByUsername = async () => { throw new Error("db down"); };
  v = await apiActions.ACTIONS.create_users.validate({ users: [row()] }, tokenUser);
  assert.strictEqual(v.preview.results[0].error, "A user with this email address already exists.", "lookup failure redacts");
  nextError = null;

  console.log("apiUserPolicy tests passed");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
