const assert = require("assert");

const db = require("../services/db");
const agenciesStore = require("../services/agencies.service");
const templatesStore = require("../services/templates.service");
const directoryRepo = require("../services/directoryRepo.service");
const authentikOutbox = require("../services/authentikOutbox.service");
const usersSvc = require("../services/users.service");

function fakeClient({ usernames = [], emails = {} } = {}) {
  const log = [];
  return {
    log,
    async query(sql, params) {
      log.push({ sql, params });
      if (/pg_advisory_xact_lock/.test(sql)) return { rows: [{}] };
      if (/lower\(username\)/.test(sql)) {
        return { rows: usernames.includes(params[0]) ? [{}] : [] };
      }
      if (/lower\((btrim\()?email\)/.test(sql)) {
        return { rows: emails[params[0]] ? [{ username: emails[params[0]] }] : [] };
      }
      return { rows: [] };
    },
  };
}

(async () => {
  // Locks are taken first, in sorted order, then the checks run.
  let c = fakeClient();
  await usersSvc.lockAndRecheckNewUser(c, { username: "John.RCSO", email: "J@X.org", blockDuplicateEmail: true });
  assert.deepStrictEqual(
    c.log.filter((q) => /advisory/.test(q.sql)).map((q) => q.params[0]),
    ["email:j@x.org", "user:john.rcso"]
  );
  assert.ok(/advisory/.test(c.log[0].sql) && /advisory/.test(c.log[1].sql));
  assert.strictEqual(c.log.length, 4);

  // No email: only the username lock and check.
  c = fakeClient();
  await usersSvc.lockAndRecheckNewUser(c, { username: "a", email: "", blockDuplicateEmail: true });
  assert.strictEqual(c.log.length, 2);

  // Someone else won the race.
  c = fakeClient({ usernames: ["john.rcso"] });
  await assert.rejects(
    usersSvc.lockAndRecheckNewUser(c, { username: "John.RCSO", email: "", blockDuplicateEmail: true }),
    /Username already exists/
  );
  c = fakeClient({ emails: { "j@x.org": "other" } });
  await assert.rejects(
    usersSvc.lockAndRecheckNewUser(c, { username: "john", email: "j@x.org", blockDuplicateEmail: true }),
    (e) => e.code === "EMAIL_ALREADY_EXISTS"
  );
  // Duplicate-email blocking off: the email is still locked but not refused.
  c = fakeClient({ emails: { "j@x.org": "other" } });
  await usersSvc.lockAndRecheckNewUser(c, { username: "john", email: "j@x.org", blockDuplicateEmail: false });

  // createUser takes the locks inside its write transaction, before inserting.
  const saved = {
    load: agenciesStore.load,
    tpl: templatesStore.load,
    userExists: directoryRepo.userExists,
    findUsernameByEmail: directoryRepo.findUsernameByEmail,
    getGroupsByNames: directoryRepo.getGroupsByNames,
    getGroupsByPks: directoryRepo.getGroupsByPks,
    insertLocalUser: directoryRepo.insertLocalUser,
    setUserMemberships: directoryRepo.setUserMemberships,
    getUserByUsername: directoryRepo.getUserByUsername,
    enqueue: authentikOutbox.enqueue,
    withTransaction: db.withTransaction,
  };
  agenciesStore.load = () => [{ name: "Riverbend County Sheriff's Office", suffix: "rcso", groupPrefix: "RCSO" }];
  templatesStore.load = () => [{ name: "Patrol", groups: ["RCSO - Patrol"], isDefault: true, agencySuffix: "rcso" }];
  directoryRepo.userExists = async () => false;
  directoryRepo.findUsernameByEmail = async () => null;
  directoryRepo.getGroupsByNames = async () => [{ pk: "g1", name: "RCSO - Patrol" }];
  directoryRepo.getGroupsByPks = async () => [];
  directoryRepo.getUserByUsername = async (u) => ({ username: u });
  const order = [];
  directoryRepo.insertLocalUser = async () => {
    order.push("insert");
    return { id: "u1" };
  };
  directoryRepo.setUserMemberships = async () => {};
  authentikOutbox.enqueue = async () => "ob1";
  let client;
  db.withTransaction = async (fn) => {
    client = fakeClient({ usernames: ["1001rcso", "1001.rcso", "rcso1001"] });
    const q = client.query.bind(client);
    client.query = async (sql, params) => {
      if (/advisory/.test(sql)) order.push("lock");
      return q(sql, params);
    };
    return fn(client);
  };
  const base = { badge: "1001", agencySuffix: "rcso", firstName: "J", lastName: "D", email: "j@x.org", templateIndex: "Patrol" };
  // The pre-check passed (userExists false) but the in-transaction recheck sees the row.
  await assert.rejects(usersSvc.createUser(base, { waitForOutbox: false }), /Username already exists/);
  assert.deepStrictEqual(order, ["lock", "lock"]);

  db.withTransaction = async (fn) => {
    client = fakeClient();
    const q = client.query.bind(client);
    client.query = async (sql, params) => {
      if (/advisory/.test(sql)) order.push("lock");
      return q(sql, params);
    };
    return fn(client);
  };
  order.length = 0;
  await usersSvc.createUser(base, { waitForOutbox: false });
  assert.deepStrictEqual(order, ["lock", "lock", "insert"]);

  // The dry run reports the full effect (no timestamp); a real create with a
  // matching expectedEffect writes, a mismatching one writes nothing.
  const dry = await usersSvc.createUser({ ...base, badge: "1002" }, { dryRun: true });
  assert.ok(dry.effect && !("created_at" in dry.effect.attributes));
  assert.deepStrictEqual(dry.effect.groupIds, ["g1"]);
  order.length = 0;
  await usersSvc.createUser({ ...base, badge: "1002" }, { waitForOutbox: false, expectedEffect: dry.effect });
  assert.deepStrictEqual(order, ["lock", "lock", "insert"]);
  // Template now resolves to another group after approval.
  directoryRepo.getGroupsByNames = async () => [{ pk: "g-admins", name: "RCSO - Patrol" }];
  order.length = 0;
  await assert.rejects(
    usersSvc.createUser({ ...base, badge: "1002" }, { waitForOutbox: false, expectedEffect: dry.effect }),
    (e) => e.code === "PLAN_CHANGED"
  );
  assert.deepStrictEqual(order, [], "nothing locked or written");
  // A template made through the API keeps its approved group IDs; if a name
  // now finds a different group, createUser refuses before writing anything.
  templatesStore.load = () => [{ name: "Patrol", groups: ["RCSO - Patrol"], isDefault: true, agencySuffix: "rcso", approvedGroupIds: ["g-old"] }];
  directoryRepo.getGroupsByNames = async () => [{ pk: "g1", name: "RCSO - Patrol" }];
  order.length = 0;
  await assert.rejects(usersSvc.createUser({ ...base, badge: "1004" }, { waitForOutbox: false }), /wasn't approved/);
  await assert.rejects(usersSvc.createUser({ ...base, badge: "1004" }, { dryRun: true }), /wasn't approved/);
  assert.deepStrictEqual(order, [], "nothing locked or written");
  templatesStore.load = () => [{ name: "Patrol", groups: ["RCSO - Patrol"], isDefault: true, agencySuffix: "rcso", approvedGroupIds: ["g1"] }];
  const ok = await usersSvc.createUser({ ...base, badge: "1004" }, { dryRun: true });
  assert.deepStrictEqual(ok.effect.groupIds, ["g1"]);
  // An approved group that no longer resolves (renamed or deleted elsewhere) also stops it.
  templatesStore.load = () => [{ name: "Patrol", groups: ["RCSO - Patrol", "RCSO - Gone"], isDefault: true, agencySuffix: "rcso", approvedGroupIds: ["g1", "g2"] }];
  await assert.rejects(usersSvc.createUser({ ...base, badge: "1004" }, { dryRun: true }), /can't find RCSO - Gone/);
  templatesStore.load = () => [{ name: "Patrol", groups: ["RCSO - Patrol"], isDefault: true, agencySuffix: "rcso", approvedGroupIds: ["g1", "g2"] }];
  await assert.rejects(usersSvc.createUser({ ...base, badge: "1004" }, { dryRun: true }), /no longer matches/);
  templatesStore.load = () => [{ name: "Patrol", groups: ["RCSO - Patrol"], isDefault: true, agencySuffix: "rcso" }];

  // groupGuard runs inside the transaction, after the locks and before the
  // insert, with the transaction's client and the exact membership IDs.
  directoryRepo.getGroupsByNames = async () => [{ pk: "g1", name: "RCSO - Patrol" }];
  order.length = 0;
  let guardArgs = null;
  await assert.rejects(
    usersSvc.createUser({ ...base, badge: "1003" }, {
      waitForOutbox: false,
      groupGuard: async (ids, c) => { guardArgs = { ids, same: c === client }; order.push("guard"); throw new Error("GUARD"); },
    }),
    /GUARD/
  );
  assert.deepStrictEqual(order, ["lock", "lock", "guard"], "guard refuses before insert");
  assert.deepStrictEqual(guardArgs, { ids: ["g1"], same: true });
  order.length = 0;
  await usersSvc.createUser({ ...base, badge: "1003" }, { waitForOutbox: false, groupGuard: async () => { order.push("guard"); } });
  assert.deepStrictEqual(order, ["lock", "lock", "guard", "insert"]);

  // Agency color changed after approval: also refused.
  directoryRepo.getGroupsByNames = async () => [{ pk: "g1", name: "RCSO - Patrol" }];
  agenciesStore.load = () => [{ name: "Riverbend County Sheriff's Office", suffix: "rcso", groupPrefix: "RCSO", color: "Red" }];
  await assert.rejects(
    usersSvc.createUser({ ...base, badge: "1002" }, { waitForOutbox: false, expectedEffect: dry.effect }),
    (e) => e.code === "PLAN_CHANGED"
  );

  Object.assign(agenciesStore, { load: saved.load });
  templatesStore.load = saved.tpl;
  Object.assign(directoryRepo, {
    userExists: saved.userExists,
    findUsernameByEmail: saved.findUsernameByEmail,
    getGroupsByNames: saved.getGroupsByNames,
    getGroupsByPks: saved.getGroupsByPks,
    insertLocalUser: saved.insertLocalUser,
    setUserMemberships: saved.setUserMemberships,
    getUserByUsername: saved.getUserByUsername,
  });
  authentikOutbox.enqueue = saved.enqueue;
  db.withTransaction = saved.withTransaction;
  console.log("userCreateLocks tests passed");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
