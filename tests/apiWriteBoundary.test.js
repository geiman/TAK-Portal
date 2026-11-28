// The real agency and mutual aid create functions refuse, before their first
// write, when what they would do differs from the plan a person approved.
const assert = require("assert");

const settingsStore = require("../services/settings.service");
const SETTINGS = {};
settingsStore.get = (name, fallback) => (name in SETTINGS ? SETTINGS[name] : fallback);

const agenciesStore = require("../services/agencies.service");
const groupsSvc = require("../services/groups.service");
const usersSvc = require("../services/users.service");
const directoryRepo = require("../services/directoryRepo.service");
const agenciesRoutes = require("../routes/agencies.routes");
const mutualAid = require("../services/mutualAid.service");
const autoGroups = require("../services/autoCreateGroups.service");
const autoDataSync = require("../services/autoCreateDataSync.service");
const auditSvc = require("../services/auditLog.service");
const db = require("../services/db");

(async () => {
  agenciesStore.load = () => [];
  let groupWrites = 0;
  groupsSvc.createGroup = async () => {
    groupWrites += 1;
    throw new Error("STOP: first write reached");
  };

  // --- agency ---
  const input = {
    name: "Riverbend County Sheriff's Office", suffix: "rcso", groupPrefix: "RCSO", state: "TN",
    county: "Riverbend", countyAbbrev: "RBD", color: "Blue", type: "Law Enforcement",
  };
  const dry = await agenciesRoutes.createAgencyFromPayload(input, { dryRun: true });
  const plan = { agency: dry.preview, effects: agenciesRoutes.describeAgencyCreateEffects(dry.preview) };
  assert.ok(plan.effects.adminGroup);

  // Auto-create settings change after approval: refused, nothing written.
  SETTINGS.AUTO_CREATE_STATE_GROUPS_ENABLED = "true";
  await assert.rejects(
    agenciesRoutes.createAgencyFromPayload(input, { expectedPlan: plan }),
    (e) => e.code === "PLAN_CHANGED"
  );
  assert.strictEqual(groupWrites, 0);
  delete SETTINGS.AUTO_CREATE_STATE_GROUPS_ENABLED;

  // Matching plan: gets past the check to the first write.
  await assert.rejects(agenciesRoutes.createAgencyFromPayload(input, { expectedPlan: plan }), /STOP|required agency groups/);
  assert.strictEqual(groupWrites, 1);

  // --- mutual aid ---
  usersSvc.userExists = async () => false;
  directoryRepo.getGroupsByNames = async () => [];
  const maPlan = await mutualAid.previewCreate({ type: "EVENT", title: "County Fair" });
  assert.strictEqual(maPlan.username, "ma-countyfair");
  groupWrites = 0;

  // User folder setting changes after approval: refused before creating the group.
  SETTINGS.AUTHENTIK_USER_PATH = "users/elsewhere";
  await assert.rejects(
    mutualAid.create({ type: "EVENT", title: "County Fair", groupMode: "new", expectedPlan: maPlan }),
    (e) => e.code === "PLAN_CHANGED"
  );
  delete SETTINGS.AUTHENTIK_USER_PATH;
  // Different title than approved.
  await assert.rejects(
    mutualAid.create({ type: "EVENT", title: "Other Fair", groupMode: "new", expectedPlan: maPlan }),
    (e) => e.code === "PLAN_CHANGED"
  );
  // Existing-group mode is never allowed against an approved plan.
  await assert.rejects(
    mutualAid.create({ type: "EVENT", title: "County Fair", groupMode: "existing", existingGroupId: "g1", expectedPlan: maPlan }),
    (e) => e.code === "PLAN_CHANGED"
  );
  assert.strictEqual(groupWrites, 0);

  // Matching plan reaches the first write.
  await assert.rejects(
    mutualAid.create({ type: "EVENT", title: "County Fair", groupMode: "new", expectedPlan: maPlan }),
    /STOP/
  );
  assert.strictEqual(groupWrites, 1);

  // --- settings changed while a write is in flight (after the plan check) ---
  // Agency: the auto-group and Data Sync steps use the settings the plan was
  // checked against, not whatever an admin saved during the admin-group write.
  const realAutoGroups = autoGroups.ensureAutoCreateGroupsForAgency;
  const realAutoDataSync = autoDataSync.ensureAutoCreateDataSyncForAgency;
  const realSave = agenciesStore.save;
  const realLog = auditSvc.logEvent;
  let seen = {};
  autoGroups.ensureAutoCreateGroupsForAgency = async (_a, _actor, o) => { seen.groups = o; return {}; };
  autoDataSync.ensureAutoCreateDataSyncForAgency = async (_a, o) => { seen.ds = o; return {}; };
  agenciesStore.save = () => {};
  auditSvc.logEvent = () => {};
  groupsSvc.createGroup = async () => {
    SETTINGS.AUTO_CREATE_STATE_GROUPS_ENABLED = "true";
    SETTINGS.AUTO_CREATE_AGENCY_DATA_SYNC_ENABLED = "true";
    return { pk: "admin" };
  };
  await agenciesRoutes.createAgencyFromPayload(input, { expectedPlan: plan });
  assert.strictEqual(seen.groups.config.stateEnabled, false, "state groups not made: not approved");
  assert.strictEqual(seen.ds.config.agency.enabled, false, "missions not made: not approved");
  assert.deepStrictEqual(seen.ds.config, plan.effects.dataSyncSettings);
  delete SETTINGS.AUTO_CREATE_STATE_GROUPS_ENABLED;
  delete SETTINGS.AUTO_CREATE_AGENCY_DATA_SYNC_ENABLED;

  // Agency: marked failed while paused after the admin group -> stops.
  seen = {};
  groupsSvc.createGroup = async () => ({ pk: "admin" });
  await assert.rejects(
    agenciesRoutes.createAgencyFromPayload(input, { expectedPlan: plan, stillRunning: async () => false }),
    (e) => e.code === "STOPPED"
  );
  assert.strictEqual(seen.groups, undefined, "no auto groups after stop");
  // Still running: carries on to the end.
  await agenciesRoutes.createAgencyFromPayload(input, { expectedPlan: plan, stillRunning: async () => true });
  assert.ok(seen.groups && seen.ds);
  autoGroups.ensureAutoCreateGroupsForAgency = realAutoGroups;
  autoDataSync.ensureAutoCreateDataSyncForAgency = realAutoDataSync;
  agenciesStore.save = realSave;
  auditSvc.logEvent = realLog;

  // Mutual aid: the user lands in the approved folder even if the setting
  // changes while the group is being created.
  const realCreateDirUser = usersSvc.createDirectoryUser;
  let dirUserOpts = null;
  usersSvc.createDirectoryUser = async (_input, o) => { dirUserOpts = o; throw new Error("STOP: user write reached"); };
  groupsSvc.createGroup = async (n) => { SETTINGS.AUTHENTIK_USER_PATH = "users/elsewhere"; return { pk: "g1", name: n }; };
  await assert.rejects(
    mutualAid.create({ type: "EVENT", title: "County Fair", groupMode: "new", expectedPlan: maPlan }),
    /STOP: user write/
  );
  assert.ok("frozenPath" in dirUserOpts);
  assert.strictEqual(dirUserOpts.frozenPath, maPlan.userPath);
  delete SETTINGS.AUTHENTIK_USER_PATH;

  // Mutual aid: marked failed while the group was being made -> no user.
  dirUserOpts = null;
  groupsSvc.createGroup = async (n) => ({ pk: "g1", name: n });
  await assert.rejects(
    mutualAid.create({ type: "EVENT", title: "County Fair", groupMode: "new", expectedPlan: maPlan, stillRunning: async () => false }),
    (e) => e.code === "STOPPED"
  );
  assert.strictEqual(dirUserOpts, null);
  usersSvc.createDirectoryUser = realCreateDirUser;

  // createDirectoryUser honours frozenPath, including "no folder", over the setting.
  const realTx = db.withTransaction;
  const realInsert = directoryRepo.insertLocalUser;
  let insertedPath;
  db.withTransaction = async (fn) => fn({});
  directoryRepo.insertLocalUser = async (u) => { insertedPath = u.path; throw new Error("STOP: insert"); };
  SETTINGS.AUTHENTIK_USER_PATH = "users/elsewhere";
  await assert.rejects(usersSvc.createDirectoryUser({ username: "u1", name: "U" }, { frozenPath: null }), /STOP: insert/);
  assert.strictEqual(insertedPath, null);
  await assert.rejects(usersSvc.createDirectoryUser({ username: "u1", name: "U" }, { frozenPath: "users/approved" }), /STOP: insert/);
  assert.strictEqual(insertedPath, "users/approved");
  await assert.rejects(usersSvc.createDirectoryUser({ username: "u1", name: "U" }), /STOP: insert/);
  assert.strictEqual(insertedPath, "users/elsewhere", "without frozenPath the setting still applies");
  delete SETTINGS.AUTHENTIK_USER_PATH;
  db.withTransaction = realTx;
  directoryRepo.insertLocalUser = realInsert;

  console.log("apiWriteBoundary tests passed");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
