// The token API's validate step runs the real create functions in dry-run
// mode. Every write path they could reach is replaced with a spy that fails
// the test, so a dry run that writes anything is caught.
const assert = require("assert");

const writes = [];
const spy = (label) => (...args) => {
  writes.push(label);
  throw new Error(`dry run wrote: ${label}`);
};

const settingsStore = require("../services/settings.service");
settingsStore.get = (_name, fallback) => fallback;
settingsStore.set = spy("settings.set");

const db = require("../services/db");
db.query = async (sql) => {
  if (!/^\s*(SELECT|WITH)\b/i.test(String(sql))) spy(`db.query ${String(sql).slice(0, 40)}`)();
  return { rows: [] };
};
db.withTransaction = spy("db.withTransaction");

const authentik = require("../services/authentik");
for (const m of ["post", "put", "patch", "delete", "request"]) authentik[m] = spy(`authentik.${m}`);

const outbox = require("../services/authentikOutbox.service");
outbox.enqueue = spy("outbox.enqueue");

const directoryRepo = require("../services/directoryRepo.service");
for (const f of Object.keys(directoryRepo)) {
  if (/^(insert|update|set|delete|upsert|mark|replace)/.test(f)) directoryRepo[f] = spy(`directoryRepo.${f}`);
}
const groupsSvc = require("../services/groups.service");
groupsSvc.createGroup = spy("groups.createGroup");
const accessSvc = require("../services/access.service");
accessSvc.ensureAllAgenciesAdminGroup = spy("access.ensureAllAgenciesAdminGroup");
const auditSvc = require("../services/auditLog.service");
auditSvc.logEvent = spy("audit.logEvent");

const agenciesStore = require("../services/agencies.service");
const templatesStore = require("../services/templates.service");
const mutualAidStore = require("../services/mutualAid.store");
for (const [name, store] of [["agencies", agenciesStore], ["templates", templatesStore], ["mutualAid", mutualAidStore]]) {
  store.save = spy(`${name}.save`);
  if (store.saveDurable) store.saveDurable = spy(`${name}.saveDurable`);
}

const AGENCY = { suffix: "rcso", name: "Riverbend County Sheriff", groupPrefix: "RCSO", countyAbbrev: "RBD", state: "TN", county: "Riverbend" };
agenciesStore.load = () => [AGENCY];
templatesStore.load = () => [{ name: "Patrol", agencySuffix: "rcso", groups: ["tak_RCSO Main"], isDefault: true }];
mutualAidStore.load = () => [];
directoryRepo.getGroupsByNames = async (names) =>
  names.some((n) => /RCSO Main/i.test(n)) ? [{ pk: "g1", name: "tak_RCSO Main", attributes: {} }] : [];
directoryRepo.getGroupsByPks = async () => [];
directoryRepo.findUsernameByEmail = async () => null;
directoryRepo.userExists = async () => false;

const users = require("../services/users.service");
const agenciesRoutes = require("../routes/agencies.routes");
const mutualAid = require("../services/mutualAid.service");

(async () => {
  const base = { badge: "101", agencySuffix: "rcso", firstName: "A", lastName: "B", email: "a@example.org", templateIndex: "Patrol" };

  const u = await users.createUser(base, { dryRun: true });
  assert.strictEqual(u.dryRun, true);
  assert.deepStrictEqual(u.effect.groupIds, ["g1"]);

  // The all-agencies grant used to create its admin group before the
  // dry-run return.
  const ag = await users.createUser(
    { ...base, permissions: "agency_admin", allAgencies: true },
    { dryRun: true, allowAllAgencies: true }
  ).catch((e) => e);
  assert.ok(!writes.includes("access.ensureAllAgenciesAdminGroup"), "dry run made the all-agencies group");
  // (It may still refuse for missing agency admin groups in this fixture; that's a read-only error.)
  assert.ok(ag.dryRun === true || /agency admin group/i.test(ag.message), String(ag.message || ag));

  const a = await agenciesRoutes.createAgencyFromPayload(
    { name: "New Agency", suffix: "na", groupPrefix: "NA", state: "TN", county: "Riverbend", countyAbbrev: "RBD", color: "Blue", type: "Law Enforcement" },
    { dryRun: true }
  );
  assert.strictEqual(a.dryRun, true);

  const m = await mutualAid.previewCreate({ type: "EVENT", title: "County Fair" });
  assert.strictEqual(m.username, "ma-countyfair");

  assert.deepStrictEqual(writes, [], `dry runs wrote: ${writes.join(", ")}`);
  console.log("apiDryRunSpies tests passed");
})().catch((err) => {
  console.error(err, writes);
  process.exit(1);
});
