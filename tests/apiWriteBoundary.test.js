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
  // No admin group yet, so the agency create goes on to createGroup.
  directoryRepo.getGroupById = async () => null;
  directoryRepo.getAgencyAdminGroupByAgencyId = async () => null;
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
  const realSave = agenciesStore.saveDurable;
  const realLog = auditSvc.logEvent;
  let seen = {};
  autoGroups.ensureAutoCreateGroupsForAgency = async (_a, _actor, o) => { seen.groups = o; return {}; };
  autoDataSync.ensureAutoCreateDataSyncForAgency = async (_a, o) => { seen.ds = o; return {}; };
  let listNow = [];
  const realLoad = agenciesStore.load;
  agenciesStore.load = () => listNow.slice();
  agenciesStore.saveDurable = async (list) => { listNow = list.slice(); };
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
  listNow = [];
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

  // Agency: the group step reports it stopped partway -> no Data Sync, agency
  // not saved, the groups it did make are still audited, then STOPPED.
  seen = {};
  listNow = [];
  let saves = 0;
  const audited = [];
  agenciesStore.saveDurable = async () => { saves += 1; };
  auditSvc.logEvent = (ev) => audited.push(ev.action);
  autoGroups.ensureAutoCreateGroupsForAgency = async (_a, _actor, o) => {
    seen.groups = o;
    return { stopped: true, createdGroups: [{ name: "tak_RCSO Main", group: { pk: "g9", name: "tak_RCSO Main" } }] };
  };
  await assert.rejects(
    agenciesRoutes.createAgencyFromPayload(input, { expectedPlan: plan, stillRunning: async () => true }),
    (e) => e.code === "STOPPED" && /not saved/.test(e.message) && /RCSO Main/.test(e.message) && /AgencyAdmin/.test(e.message)
  );
  assert.strictEqual(typeof seen.groups.stillRunning, "function", "helper gets the liveness check");
  assert.strictEqual(seen.ds, undefined, "no Data Sync after a stop");
  assert.strictEqual(saves, 0, "agency not saved");
  assert.deepStrictEqual(audited, ["CREATE_GROUP", "CREATE_GROUP"], "auto group and new admin group audited, no CREATE_AGENCY");

  // The admin group already existed (owned by this agency): not audited, not
  // listed as created.
  audited.length = 0;
  groupsSvc.createGroup = async () => { throw new Error("group name already exists"); };
  directoryRepo.getGroupById = async (n) => ({ pk: "adm", name: n, attributes: { created_type: "Agency", created_type_detail: input.name } });
  // Stamping the found admin group with the agency id is a local write: allowed, not a new group.
  const realStampTx = db.withTransaction;
  const realUpdateLocalGroup = directoryRepo.updateLocalGroup;
  db.withTransaction = async (fn) => fn({});
  directoryRepo.updateLocalGroup = async () => null;
  autoGroups.ensureAutoCreateGroupsForAgency = async () => ({ stopped: true, createdGroups: [] });
  await assert.rejects(
    agenciesRoutes.createAgencyFromPayload(input, { expectedPlan: plan, stillRunning: async () => true }),
    (e) => e.code === "STOPPED" && !/AgencyAdmin/.test(e.message) && /no new groups/.test(e.message)
  );
  assert.deepStrictEqual(audited, []);
  db.withTransaction = realStampTx;
  directoryRepo.updateLocalGroup = realUpdateLocalGroup;

  // Agency: the database refuses the save -> never reported as created. The
  // agency is taken back out of memory, what was made is named and audited,
  // and only admins see the database's own message.
  audited.length = 0;
  const savedLists = [];
  agenciesStore.saveDurable = async (list) => {
    savedLists.push(list.map((x) => x.suffix));
    listNow = list.slice();
    if (savedLists.length === 1) throw new Error('column "id" of relation "agencies" does not exist');
  };
  directoryRepo.getGroupById = async () => null;
  groupsSvc.createGroup = async () => ({ pk: "admin" });
  autoGroups.ensureAutoCreateGroupsForAgency = async () => ({
    createdGroups: [{ name: "tak_RCSO Main", group: { pk: "g9", name: "tak_RCSO Main" } }],
  });
  const { publicApiMessage, adminErrorDetail } = require("../services/apiPublicError");
  await assert.rejects(
    agenciesRoutes.createAgencyFromPayload(input, { expectedPlan: plan }),
    (e) =>
      e.statusCode === 500 &&
      /could not be saved/.test(publicApiMessage(e, { strict: true })) &&
      /RCSO Main/.test(e.message) &&
      !/column/.test(publicApiMessage(e, { strict: true })) &&
      /column "id"/.test(adminErrorDetail(e))
  );
  assert.deepStrictEqual(savedLists, [["rcso"], []], "added, then taken back out");
  assert.deepStrictEqual(audited, ["CREATE_GROUP", "CREATE_GROUP"], "no CREATE_AGENCY for an unsaved agency");

  // An agency someone else saved while the groups were being made is kept.
  savedLists.length = 1;
  listNow.length = 0;
  autoGroups.ensureAutoCreateGroupsForAgency = async () => {
    listNow.push({ suffix: "other", name: "Other" });
    return {};
  };
  await agenciesRoutes.createAgencyFromPayload(input, { expectedPlan: plan });
  assert.deepStrictEqual(savedLists[1], ["other", "rcso"]);
  // The same suffix saved meanwhile: refused, and that agency is untouched.
  listNow.length = 0;
  savedLists.length = 1;
  autoGroups.ensureAutoCreateGroupsForAgency = async () => {
    listNow.push({ suffix: "rcso", name: "First one" });
    return {};
  };
  await assert.rejects(agenciesRoutes.createAgencyFromPayload(input, { expectedPlan: plan }), /could not be saved/);
  assert.strictEqual(savedLists.length, 1, "nothing written");

  // A slower change overwrites the list while the save is running: not
  // reported as created.
  listNow = [];
  autoGroups.ensureAutoCreateGroupsForAgency = async () => ({});
  agenciesStore.saveDurable = async () => { listNow = [{ suffix: "older", id: "o" }]; };
  await assert.rejects(agenciesRoutes.createAgencyFromPayload(input, { expectedPlan: plan }), /could not be saved/);
  agenciesStore.load = realLoad;

  autoGroups.ensureAutoCreateGroupsForAgency = realAutoGroups;
  autoDataSync.ensureAutoCreateDataSyncForAgency = realAutoDataSync;
  agenciesStore.saveDurable = realSave;
  auditSvc.logEvent = realLog;

  // The real group helper checks before every group.
  const made = [];
  const descriptions = {};
  groupsSvc.createGroup = async (n, o) => { made.push(n); descriptions[n] = o.description; return { pk: n, name: n }; };
  let calls = 0;
  const twoTitles = {
    agencyEnabled: true, countyEnabled: false, regionEnabled: false, stateEnabled: true,
    agencySlots: [{ title: "Main", behavior: "both", private: "no" }, { title: "Ops", behavior: "both", private: "no" }],
    stateSlots: [{ title: "Interop", behavior: "both" }], countySlots: [], regionSlots: [],
  };
  const gr = await autoGroups.ensureAutoCreateGroupsForAgency(dry.preview, null, {
    config: twoTitles, regionName: null, stillRunning: async () => ++calls <= 1,
  });
  assert.strictEqual(gr.stopped, true);
  assert.deepStrictEqual(made, ["tak_RCSO Main"], "stops before the second group and the state group");
  assert.strictEqual(gr.createdGroups.length, 1);
  // Without stillRunning (UI): everything is made.
  made.length = 0;
  const all = await autoGroups.ensureAutoCreateGroupsForAgency(dry.preview, null, { config: { ...twoTitles, stateEnabled: false }, regionName: null });
  assert.strictEqual(all.stopped, false);
  assert.strictEqual(made.length, 2);
  // Main says who it is for; a custom title is left for an admin to describe.
  assert.deepStrictEqual(descriptions, { "tak_RCSO Main": "All RCSO Members", "tak_RCSO Ops": "" });
  assert.strictEqual(all.createdGroups[0].description, "All RCSO Members");
  // The approver sees the same description, and it is part of the plan.
  const shown = agenciesRoutes.describeAgencyCreateEffects(dry.preview, { config: { ...twoTitles, stateEnabled: false }, regionName: null, dataSyncConfig: {} });
  assert.deepStrictEqual(shown.groups, [
    { scope: "agency", name: "tak_RCSO Main", private: "no", description: "All RCSO Members" },
    { scope: "agency", name: "tak_RCSO Ops", private: "no" },
  ]);

  // The real mission helper checks before every mission.
  const dsCfg = {
    groups: { agencyEnabled: true, countyEnabled: false, stateEnabled: false },
    agency: { enabled: true, missionTitle: "Active Incident", groupTitle: "Main" },
    county: { enabled: false }, state: { enabled: false },
  };
  const ds = await autoDataSync.ensureAutoCreateDataSyncForAgency(dry.preview, { config: dsCfg, stillRunning: async () => false });
  assert.strictEqual(ds.stopped, true);
  assert.strictEqual(ds.results.length, 0, "no mission attempted");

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

  // Mutual aid: marked failed while the user was being made -> record not saved.
  const maStore = require("../services/mutualAid.store");
  const realMaSave = maStore.save;
  let maSaves = 0;
  maStore.save = () => { maSaves += 1; };
  usersSvc.createDirectoryUser = async () => ({ user: { pk: "u1" } });
  let maCalls = 0;
  await assert.rejects(
    mutualAid.create({ type: "EVENT", title: "County Fair", groupMode: "new", expectedPlan: maPlan, stillRunning: async () => ++maCalls <= 1 }),
    (e) => e.code === "STOPPED" && /not saved/.test(e.message)
  );
  assert.strictEqual(maCalls, 2);
  assert.strictEqual(maSaves, 0);
  maStore.save = realMaSave;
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
