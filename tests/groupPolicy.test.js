const assert = require("assert");

const settingsStore = require("../services/settings.service");
const agenciesStore = require("../services/agencies.service");
const pgCache = require("../services/pgCache");
const accessSvc = require("../services/access.service");
const policy = require("../services/groupPolicy.service");

const SETTINGS = {
  PORTAL_AUTH_REQUIRED_GROUP: "authentik Admins, Portal Admins",
  PORTAL_BRIDGE_MEMBER_GROUPS: "CloudTAK Bridge",
  GROUPS_ACTIONS_HIDDEN_PREFIXES: "tak_locked",
};
settingsStore.get = (name, fallback) => (name in SETTINGS ? SETTINGS[name] : fallback);

const AGENCIES = [
  { name: "Riverbend County Sheriff's Office", suffix: "rcso", groupPrefix: "RCSO", countyAbbrev: "RBD", state: "TN" },
  {
    name: "Metro Valley Emergency Management",
    suffix: "mvem",
    groupPrefix: "MVEM",
    countyAbbrev: "MVL",
    state: "TN",
    adminGroups: ["MVEM Supervisors"],
  },
];
agenciesStore.load = () => AGENCIES.map((a) => ({ ...a }));
pgCache.caches.mutualAid = [{ id: "m1", groupId: "g-linked", groupName: "RCSO - Shared", groupMode: "existing" }];

const owned = (agency, extra = {}) => ({
  attributes: { created_type: "Agency", created_type_detail: agency.name, ...(extra.attributes || {}) },
  ...extra,
});
const rcso = AGENCIES[0];
const mvem = AGENCIES[1];

// --- names that are always protected, with and without tak_ ---
const rcsoAdmin = accessSvc.getAllAgencyAdminGroupNames(rcso)[0];
for (const name of [
  "authentik Admins",
  "tak_authentik admins",
  "PORTAL ADMINS",
  "CloudTAK Bridge",
  "authentik-AllAgencies-AgencyAdmin",
  rcsoAdmin,
  `tak_${rcsoAdmin}`,
  "MVEM Supervisors",
  "tak_MVEM Supervisors",
  "Future-AgencyAdmin",
  "tak_Future-AgencyAdmin",
  "MA - County Fair",
  "tak_MA - County Fair",
  "ma-fair",
  "tak_locked thing",
  "locked thing",
]) {
  assert.ok(policy.protectedNameReasons(name).length, `expected protected: ${name}`);
}
for (const name of ["RCSO - Patrol", "tak_RCSO - Patrol", "MAIN", "Admins Lunch", "AgencyAdmin Notes"]) {
  assert.deepStrictEqual(policy.protectedNameReasons(name), [], `expected ordinary: ${name}`);
}

// --- existing groups: private, mutual aid by store, by ID ---
assert.deepStrictEqual(
  policy.classifyProtectedGroup({ pk: "g1", name: "tak_RCSO - Patrol", ...owned(rcso) }),
  { protected: false, reasons: [] }
);
let c = policy.classifyProtectedGroup({ pk: "g2", name: "RCSO - Secret", ...owned(rcso, { attributes: { private: "yes" } }) });
assert.deepStrictEqual(c.reasons, ["private"]);
c = policy.classifyProtectedGroup({ pk: "g3", name: "RCSO - Quiet", ...owned(rcso, { attributes: { tak_portal_hidden: "true" } }) });
assert.deepStrictEqual(c.reasons, ["hidden"]);
c = policy.classifyProtectedGroup({ pk: "g-linked", name: "RCSO - Shared", ...owned(rcso) });
assert.deepStrictEqual(c.reasons, ["mutual_aid"]);
// MA record holding the local UUID while the group now reports its Authentik pk.
pgCache.caches.mutualAid.push({ id: "m2", groupId: "uuid-9", groupName: "Old Name", groupMode: "existing" });
c = policy.classifyProtectedGroup({ pk: "77", id: "uuid-9", uuid: "uuid-9", authentik_pk: "77", name: "RCSO - Ops", ...owned(rcso) });
assert.deepStrictEqual(c.reasons, ["mutual_aid"]);
// Legacy name-only record.
pgCache.caches.mutualAid.push({ id: "m3", groupId: null, groupName: "tak_RCSO - Legacy", groupMode: "existing" });
c = policy.classifyProtectedGroup({ pk: "78", name: "RCSO - Legacy", ...owned(rcso) });
assert.deepStrictEqual(c.reasons, ["mutual_aid"]);
// A record with an ID doesn't protect a different group that shares its name.
pgCache.caches.mutualAid.push({ id: "m4", groupId: "linked-id", groupName: "RCSO Ops", groupMode: "existing" });
c = policy.classifyProtectedGroup({ pk: "unrelated-id", name: "tak_RCSO Ops", ...owned(rcso) });
assert.deepStrictEqual(c.reasons, []);
// Authentik superuser group with an ordinary name.
c = policy.classifyProtectedGroup({ pk: "79", name: "RCSO - Ops2", is_superuser: true, ...owned(rcso) });
assert.deepStrictEqual(c.reasons, ["superuser"]);
assert.strictEqual(policy.isApiWritableGroup({ pk: "79", name: "RCSO - Ops2", is_superuser: true, ...owned(rcso) }, { isApiToken: true, allowedAgencySuffixes: ["rcso"] }), false);
c = policy.classifyProtectedGroup({ pk: "g3", name: rcsoAdmin, ...owned(rcso) });
assert.ok(c.protected && c.reasons.includes("admin_group"));

// --- API-writable: owned by an in-scope agency and not protected ---
const token = { isApiToken: true, allowedAgencySuffixes: ["rcso"] };
assert.strictEqual(policy.isApiWritableGroup({ pk: "g1", name: "RCSO - Patrol", ...owned(rcso) }, token), true);
// Other agency's group.
assert.strictEqual(policy.isApiWritableGroup({ pk: "g4", name: "MVEM - EOC", ...owned(mvem) }, token), false);
// Shared county/state group (not agency-owned) even if listed in allowedAdminGroupIds.
assert.strictEqual(
  policy.isApiWritableGroup({ pk: "g5", name: "RBD County", attributes: { created_type: "County", created_type_detail: "RBD" } }, token),
  false
);
// Own agency's admin group, private group, MA-linked group.
assert.strictEqual(policy.isApiWritableGroup({ pk: "g3", name: rcsoAdmin, ...owned(rcso) }, token), false);
assert.strictEqual(
  policy.isApiWritableGroup({ pk: "g2", name: "RCSO - Secret", ...owned(rcso, { attributes: { private: "true" } }) }, token),
  false
);
assert.strictEqual(policy.isApiWritableGroup({ pk: "g-linked", name: "RCSO - Shared", ...owned(rcso) }, token), false);
assert.strictEqual(policy.isApiWritableGroup(null, token), false);

// --- preflight report over existing templates ---
(async () => {
  const report = require("../services/templateGroupReport.service");
  const GROUPS = [
    { pk: "g1", name: "RCSO - Patrol", ...owned(rcso) },
    { pk: "g6", name: "RCSO - Dup", ...owned(rcso) },
    { pk: "g7", name: "rcso - dup", ...owned(mvem) },
    { pk: "g3", name: rcsoAdmin, ...owned(rcso) },
    { pk: "g4", name: "MVEM - EOC", ...owned(mvem) },
    { pk: "g5", name: "RBD County", attributes: { created_type: "County", created_type_detail: "RBD" } },
  ];
  const r = await report.buildTemplateGroupReport({
    templates: [
      { name: "Clean", agencySuffix: "rcso", groups: ["RCSO - Patrol"] },
      { name: "Messy", agencySuffix: "rcso", groups: ["RCSO - Dup", rcsoAdmin, "MVEM - EOC", "RBD County", "Gone"] },
      { name: "Orphan", agencySuffix: "", groups: [] },
    ],
    agencies: AGENCIES,
    getGroupsByNames: async (names) => GROUPS.filter((g) => names.includes(g.name.toLowerCase())),
  });
  assert.strictEqual(r.templatesChecked, 3);
  assert.deepStrictEqual(r.templates.map((t) => t.template), ["Messy", "Orphan"]);
  const kinds = r.templates[0].issues.map((i) => `${i.kind}:${i.group}`);
  for (const k of [
    "duplicate_name:RCSO - Dup",
    `protected:${rcsoAdmin}`,
    "other_agency:MVEM - EOC",
    "other_agency:RCSO - Dup",
    "shared:RBD County",
    "missing:Gone",
  ]) {
    assert.ok(kinds.includes(k), `missing ${k} in ${kinds.join(", ")}`);
  }
  assert.deepStrictEqual(r.templates[1].issues, [{ kind: "no_agency" }]);

  const dup = await report.findDuplicates({
    query: async (sql) =>
      /FROM users/.test(sql)
        ? { rows: [{ key: "a@x.org", usernames: ["a1", "a2"] }] }
        : { rows: [{ key: "rcso - dup", group_ids: ["g6", "g7"] }] },
  });
  assert.deepStrictEqual(dup, {
    emails: [{ email: "a@x.org", usernames: ["a1", "a2"] }],
    emailsTruncated: false,
    groupNames: [{ name: "rcso - dup", groupIds: ["g6", "g7"] }],
    groupNamesTruncated: false,
  });
  const many = Array.from({ length: 501 }, (_, i) => ({ key: `e${i}`, usernames: [], group_ids: [] }));
  const cut = await report.findDuplicates({ query: async () => ({ rows: many }) });
  assert.strictEqual(cut.emails.length, 500);
  assert.strictEqual(cut.emailsTruncated, true);
  assert.strictEqual(cut.groupNamesTruncated, true);

  // Two agencies with the same name both claim the group: the API refuses it,
  // so the report must flag it even though one owner matches the template.
  const twin = { ...mvem, name: rcso.name, suffix: "twin" };
  const amb = await report.buildTemplateGroupReport({
    templates: [{ name: "T", agencySuffix: "rcso", groups: ["RCSO - Patrol"] }],
    agencies: [rcso, twin],
    getGroupsByNames: async () => [{ pk: "g1", name: "RCSO - Patrol ", ...owned(rcso) }],
  });
  assert.deepStrictEqual(amb.templates[0].issues.map((i) => i.kind), ["ambiguous_owner"]);
  assert.strictEqual(
    policy.isApiWritableGroup({ pk: "g1", name: "RCSO - Patrol", ...owned(rcso) }, token, { agencies: [rcso, twin] }),
    false
  );

  // Report's own lookup trims stored names.
  let seen;
  const rows = await report.getGroupsByTrimmedNames(["rcso ops"], async (sql, params) => {
    seen = { sql, params };
    return { rows: [{ id: "u1", authentik_pk: "5", name: "tak_RCSO Ops ", pending_delete: false }] };
  });
  assert.match(seen.sql, /lower\(btrim\(name\)\)/);
  assert.strictEqual(rows[0].pk, "5");
  console.log("groupPolicy tests passed");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
