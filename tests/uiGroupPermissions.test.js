// Agency admins in the portal: mass assign/unassign only to groups they may
// change, and templates only with groups they may use, for their own agency.
const assert = require("assert");
const http = require("http");
const express = require("express");

const settingsStore = require("../services/settings.service");
settingsStore.get = (_n, fallback) => fallback;
const agenciesSvc = require("../services/agencies.service");
const AGENCIES = [
  { suffix: "rcso", name: "Riverbend County Sheriff", groupPrefix: "RCSO", countyAbbrev: "RBD" },
  { suffix: "oth", name: "Other Town Police", groupPrefix: "OTH", countyAbbrev: "OTH" },
];
agenciesSvc.load = () => AGENCIES;
agenciesSvc.save = () => {};
agenciesSvc.assertAgencyActiveBySuffix = () => {};
require("../services/mutualAid.store").load = () => [];
const auditSvc = require("../services/auditLog.service");
auditSvc.logEvent = () => {};
const usersSvc = require("../services/users.service");
usersSvc.syncUsersForTemplateSave = async () => ({ matched: 0, updated: 0 });
const directoryRepo = require("../services/directoryRepo.service");
const templatesStore = require("../services/templates.service");
let LIST = [];
templatesStore.load = () => LIST;
templatesStore.save = (l) => {
  LIST = JSON.parse(JSON.stringify(l));
};

const own = (pk, name) => ({ pk, uuid: `u-${pk}`, id: `u-${pk}`, name, attributes: { created_type: "Agency", created_type_detail: "Riverbend County Sheriff" } });
const GROUPS = [
  own("1", "tak_RCSO Patrol"),
  { pk: "2", uuid: "u-2", id: "u-2", name: "tak_OTH Main", attributes: { created_type: "Agency", created_type_detail: "Other Town Police" } },
  { pk: "3", uuid: "u-3", id: "u-3", name: "authentik Admins", attributes: { created_type: "Portal" } },
  { pk: "4", uuid: "u-4", id: "u-4", name: "tak_TN Interop", attributes: { created_type: "State", created_type_detail: "TN" } },
];
directoryRepo.getGroupsByNames = async (names) => GROUPS.filter((g) => names.map((n) => n.toLowerCase()).includes(g.name.toLowerCase()));
directoryRepo.getGroupById = async (id) => GROUPS.find((g) => g.pk === String(id) || g.uuid === String(id)) || null;

const agencyAdmin = { username: "admin.rcso", groups: ["authentik-RBD-RCSO-AgencyAdmin"] };

function request(server, method, path, body) {
  return new Promise((resolve, reject) => {
    const { port } = server.address();
    const data = body ? JSON.stringify(body) : null;
    const req = http.request(
      { host: "127.0.0.1", port, method, path, headers: data ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } : {} },
      (res) => {
        let buf = "";
        res.on("data", (c) => (buf += c));
        res.on("end", () => resolve({ status: res.statusCode, body: buf ? JSON.parse(buf) : null }));
      }
    );
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

(async () => {
  const accessSvc = require("../services/access.service");
  assert.strictEqual(accessSvc.getAgencyAccess(agencyAdmin).isGlobalAdmin, false);

  // --- mass assign / unassign: target must be a group this admin may change ---
  const groupsSvc = require("../services/groups.service");
  let wrote = 0;
  directoryRepo.addLocalMembers = async () => {
    wrote += 1;
    return [];
  };
  directoryRepo.removeLocalMembers = directoryRepo.addLocalMembers;
  for (const fn of ["massAssignUsersToGroup", "massUnassignUsersFromGroup"]) {
    for (const target of ["3", "2"]) {
      await assert.rejects(
        groupsSvc[fn]({ groupId: target, userIds: ["9"], authUser: agencyAdmin }),
        (e) => e.status === 403 && /permission/.test(e.message),
        `${fn} -> ${target}`
      );
    }
  }
  // A source group the admin can't see is refused too.
  await assert.rejects(
    groupsSvc.massAssignUsersToGroup({ groupId: "1", sourceGroupIds: ["2"], authUser: agencyAdmin }),
    (e) => e.status === 403 && /source group/.test(e.message)
  );
  assert.strictEqual(wrote, 0, "nothing written");

  // --- templates ---
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.authentikUser = agencyAdmin;
    next();
  });
  app.use("/api/templates", require("../routes/templates.routes"));
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    let r = await request(server, "POST", "/api/templates", { name: "Bad", agencySuffix: "rcso", groups: ["tak_RCSO Patrol", "authentik Admins"] });
    assert.strictEqual(r.status, 403);
    assert.match(r.body.error, /authentik Admins/);
    r = await request(server, "POST", "/api/templates", { name: "Other", agencySuffix: "rcso", groups: ["tak_OTH Main"] });
    assert.strictEqual(r.status, 403);
    r = await request(server, "POST", "/api/templates", { name: "Nobody", groups: ["tak_RCSO Patrol"] });
    assert.strictEqual(r.status, 403);
    assert.match(r.body.error, /without an agency/);
    assert.strictEqual(LIST.length, 0, "nothing saved");
    r = await request(server, "POST", "/api/templates", { name: "Good", agencySuffix: "rcso", groups: ["tak_RCSO Patrol"] });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(LIST.map((t) => t.name), ["Good"]);

    // Editing a template that already has a shared group a global admin put
    // there is fine; adding one this admin can't use is not.
    LIST = [{ name: "Shared", agencySuffix: "rcso", role: "Team Member", groups: ["tak_RCSO Patrol", "tak_TN Interop"], isDefault: false }];
    r = await request(server, "PUT", "/api/templates/0", { name: "Shared Renamed", agencySuffix: "rcso", groups: ["tak_RCSO Patrol", "tak_TN Interop"] });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    r = await request(server, "PUT", "/api/templates/0", { name: "Shared Renamed", agencySuffix: "rcso", groups: ["tak_RCSO Patrol", "tak_TN Interop", "authentik Admins"] });
    assert.strictEqual(r.status, 403);
    assert.deepStrictEqual(LIST[0].groups, ["tak_RCSO Patrol", "tak_TN Interop"]);

    // Bulk "add group to templates" checks the group too.
    r = await request(server, "POST", "/api/templates/bulk-group-update", { action: "add", groupName: "authentik Admins", templateIndices: [0] });
    assert.strictEqual(r.status, 403);
    assert.ok(!LIST[0].groups.includes("authentik Admins"));

    // Names aren't unique: if any group with the name is off limits, it's refused.
    GROUPS.push({ pk: "5", uuid: "u-5", id: "u-5", name: "tak_RCSO Patrol", attributes: { created_type: "Agency", created_type_detail: "Other Town Police" } });
    r = await request(server, "POST", "/api/templates", { name: "Dup", agencySuffix: "rcso", groups: ["tak_RCSO Patrol"] });
    assert.strictEqual(r.status, 403);
    GROUPS.pop();

    // Templates with no agency belong to global admins: no edit, delete or bulk change.
    LIST = [{ name: "Global", role: "Team Member", groups: ["tak_RCSO Patrol"], isDefault: false }];
    r = await request(server, "PUT", "/api/templates/0", { name: "Mine", agencySuffix: "rcso", groups: ["tak_RCSO Patrol"] });
    assert.strictEqual(r.status, 403);
    r = await request(server, "DELETE", "/api/templates/0");
    assert.strictEqual(r.status, 403);
    r = await request(server, "POST", "/api/templates/bulk-group-update", { action: "remove", groupName: "tak_RCSO Patrol", templateIndices: [0] });
    assert.deepStrictEqual(LIST[0].groups, ["tak_RCSO Patrol"], "agency-less template untouched");

    // The template's groups changed while the edit was being checked: 409, not a stale write.
    LIST = [{ name: "Race", agencySuffix: "rcso", role: "Team Member", groups: ["tak_RCSO Patrol"], isDefault: false }];
    const realByNames = directoryRepo.getGroupsByNames;
    directoryRepo.getGroupsByNames = async (names) => {
      LIST = [{ ...LIST[0], groups: ["tak_RCSO Patrol", "tak_TN Interop"] }];
      return realByNames(names);
    };
    r = await request(server, "PUT", "/api/templates/0", { name: "Race", agencySuffix: "rcso", groups: ["tak_RCSO Patrol"] });
    directoryRepo.getGroupsByNames = realByNames;
    assert.strictEqual(r.status, 409);
    assert.deepStrictEqual(LIST[0].groups, ["tak_RCSO Patrol", "tak_TN Interop"]);

    // A mutual aid group this admin manages may go in a template (the Mutual
    // Aid page does this); one they don't manage may not.
    const maSvc = require("../services/mutualAid.service");
    const realMa = maSvc.userCanModifyMutualAidGroup;
    GROUPS.push({ pk: "6", uuid: "u-6", id: "u-6", name: "MA - Fair", attributes: {} });
    maSvc.userCanModifyMutualAidGroup = (_u, id) => id === "u-6"; // record holds the portal UUID
    LIST = [];
    r = await request(server, "POST", "/api/templates", { name: "Fair", agencySuffix: "rcso", groups: ["MA - Fair"] });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    // canUserModifyGroup matches the mutual aid record by any of the group's IDs.
    assert.strictEqual(accessSvc.canUserModifyGroup(agencyAdmin, GROUPS[GROUPS.length - 1]), true);
    maSvc.userCanModifyMutualAidGroup = () => false;
    r = await request(server, "POST", "/api/templates", { name: "Fair2", agencySuffix: "rcso", groups: ["MA - Fair"] });
    assert.strictEqual(r.status, 403);
    maSvc.userCanModifyMutualAidGroup = realMa;
    GROUPS.pop();

    // The background bulk update refuses before starting a job.
    r = await request(server, "POST", "/api/templates/bulk-group-update/start", { action: "add", groupName: "authentik Admins", templateIndices: [0] });
    assert.strictEqual(r.status, 403);
  } finally {
    server.close();
  }

  // --- Users page: group changes on a user ---
  const calls = [];
  const USERS = {
    "u1": { pk: "u1", uuid: "u1", username: "1001rcso", attributes: { agency: "rcso" }, groups: ["1", "3"] },
    "u2": { pk: "u2", uuid: "u2", username: "2001oth", attributes: { agency: "oth" }, groups: [] },
    "u3": { pk: "u3", uuid: "u3", username: "3001rcso", attributes: { agency: "rcso" }, groups: [] },
  };
  usersSvc.getUserById = async (id) => USERS[id] || null;
  for (const fn of ["setUserGroups", "addUserGroups", "removeUserGroups"]) {
    usersSvc[fn] = async (id, ids, opts) => {
      calls.push({ fn, id, ids, ...(opts?.keepGroups ? { keepGroups: opts.keepGroups } : {}) });
      return ids;
    };
  }
  directoryRepo.getGroupsByPks = async (ids) => GROUPS.filter((g) => ids.includes(g.pk) || ids.includes(g.uuid));
  const appU = express();
  appU.use(express.json());
  appU.use((req, _res, next) => {
    req.authentikUser = agencyAdmin;
    next();
  });
  appU.use("/api/users", require("../routes/users.routes"));
  const serverU = http.createServer(appU);
  await new Promise((r) => serverU.listen(0, "127.0.0.1", r));
  try {
    // Adding the global admin group, or another agency's group: refused.
    let r = await request(serverU, "POST", "/api/users/u3/groups/add", { groupIds: ["3"] });
    assert.strictEqual(r.status, 403);
    r = await request(serverU, "POST", "/api/users/u1/groups/add", { groupIds: ["2"] });
    assert.strictEqual(r.status, 403);
    r = await request(serverU, "PUT", "/api/users/u1/groups", { groupIds: ["1", "2"] });
    assert.strictEqual(r.status, 403);
    // A user in another agency: refused.
    r = await request(serverU, "POST", "/api/users/u2/groups/add", { groupIds: ["1"] });
    assert.strictEqual(r.status, 403);
    // Removing a group the admin can't change: refused.
    r = await request(serverU, "POST", "/api/users/u1/groups/remove", { groupIds: ["3"] });
    assert.strictEqual(r.status, 403);
    assert.strictEqual(calls.length, 0, "nothing changed so far");
    // A replace keeps memberships the admin can't change: setUserGroups gets
    // a keepGroups rule it applies inside its write (group 3 kept, 1 not).
    r = await request(serverU, "PUT", "/api/users/u1/groups", { groupIds: [] });
    assert.strictEqual(calls.at(-1).fn, "setUserGroups");
    assert.deepStrictEqual(calls.at(-1).ids, []);
    assert.deepStrictEqual((await calls.at(-1).keepGroups([GROUPS[0], GROUPS[2]], { requestedPks: [], user: USERS.u1 })).map((g) => g.pk), ["3"]);
    r = await request(serverU, "POST", "/api/users/u1/groups/remove", { groupIds: ["1"] });
    {
      const { keepGroups, ...rest } = calls.at(-1);
      assert.deepStrictEqual(rest, { fn: "removeUserGroups", id: "u1", ids: ["1"] });
      // Re-checked under the lock: removing a group the admin may not change is refused there too.
      assert.strictEqual(typeof keepGroups, "function", "remove is re-checked inside the write");
      await assert.rejects(
        keepGroups([GROUPS[0], GROUPS[2]], { mode: "remove", removeIds: ["3"], user: USERS.u1 }),
        (e) => e.status === 403
      );
      assert.deepStrictEqual(await keepGroups([GROUPS[0], GROUPS[2]], { mode: "remove", removeIds: ["1"], user: USERS.u1 }), []);
    }
  } finally {
    serverU.close();
  }

  // --- Groups page: create, rename, delete ---
  const gcalls = [];
  groupsSvc.renameGroup = async (id, name) => {
    gcalls.push(["rename", id, name]);
    return { pk: id, name };
  };
  groupsSvc.deleteGroupWithCleanup = async (id) => {
    gcalls.push(["delete", id]);
    return { success: true };
  };
  groupsSvc.getGroupById = async (id) => GROUPS.find((g) => g.pk === String(id)) || null;
  const realCreate = groupsSvc.createGroup;
  groupsSvc.createGroup = async (name) => {
    gcalls.push(["create", name]);
    return { pk: "9", name };
  };
  const appG = express();
  appG.use(express.json());
  appG.use((req, _res, next) => {
    req.authentikUser = agencyAdmin;
    next();
  });
  appG.use("/api/groups", require("../routes/groups.routes"));
  const serverG = http.createServer(appG);
  await new Promise((r) => serverG.listen(0, "127.0.0.1", r));
  try {
    let r = await request(serverG, "PATCH", "/api/groups/2", { name: "OTH Renamed" });
    assert.strictEqual(r.status, 403);
    r = await request(serverG, "PATCH", "/api/groups/3", { name: "Whatever" });
    assert.strictEqual(r.status, 403);
    r = await request(serverG, "DELETE", "/api/groups/2");
    assert.strictEqual(r.status, 403);
    r = await request(serverG, "DELETE", "/api/groups/3");
    assert.strictEqual(r.status, 403);
    // Own group, but renamed to an admin-group name: refused.
    r = await request(serverG, "PATCH", "/api/groups/1", { name: "authentik-RBD-RCSO-AgencyAdmin" });
    assert.strictEqual(r.status, 403);
    // Own group, but handed to another agency with a detail-only edit: refused.
    r = await request(serverG, "PATCH", "/api/groups/1", { name: "RCSO Day Patrol", groupTypeDetail: "Other Town Police" });
    assert.strictEqual(r.status, 403);
    assert.deepStrictEqual(gcalls, [], "nothing renamed or deleted");
    r = await request(serverG, "PATCH", "/api/groups/1", { name: "RCSO Day Patrol" });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    r = await request(serverG, "DELETE", "/api/groups/1");
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    // Create: own agency, but an admin-style name: refused.
    r = await request(serverG, "POST", "/api/groups", { name: "RBD-RCSO-AgencyAdmin", groupType: "Agency", groupTypeDetail: "Riverbend County Sheriff" });
    assert.strictEqual(r.status, 403);
    assert.ok(!gcalls.some((c) => c[0] === "create"));
  } finally {
    serverG.close();
    groupsSvc.createGroup = realCreate;
  }
  // --- Integrations and SSH: global admins only, whatever the overrides say ---
  const serverSrc = require("fs").readFileSync(require("path").join(__dirname, "..", "server.js"), "utf8");
  for (const mount of ['app.use("/api/integrations"', 'app.use("/api/ssh"', 'app.get("/integrations"']) {
    const line = serverSrc.split("\n").find((l) => l.includes(mount));
    assert.ok(line && /requireGlobalAdminRole/.test(line), `${mount} needs requireGlobalAdminRole`);
  }
  console.log("uiGroupPermissions tests passed");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
