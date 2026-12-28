// Real-Postgres check of the token API's bulk add: validate picks exactly the
// eligible users, execute adds exactly those (with an audit event in the same
// transaction) and refuses, adding nobody, if a user became ineligible after
// approval. Skipped unless TEST_DATABASE_URL is set.
const assert = require("assert");
const crypto = require("crypto");
const { Client } = require("pg");

const adminUrl = String(process.env.TEST_DATABASE_URL || "").trim();
if (!adminUrl) {
  console.log("apiBulkAdd.pg: skipped (TEST_DATABASE_URL not set)");
  process.exit(0);
}
const testDbName = `tak_bulk_test_${crypto.randomBytes(6).toString("hex")}`;

async function admin(sql) {
  const c = new Client({ connectionString: adminUrl });
  await c.connect();
  try {
    await c.query(sql);
  } finally {
    await c.end();
  }
}

let db;

async function run() {
  await admin(`CREATE DATABASE ${testDbName}`);
  const url = new URL(adminUrl);
  url.pathname = `/${testDbName}`;
  process.env.DATABASE_URL = url.toString();
  db = require("../services/db");
  await db.migrate();

  const agenciesStore = require("../services/agencies.service");
  const AGENCIES = [
    { suffix: "rcso", name: "Riverbend County Sheriff", groupPrefix: "RCSO", countyAbbrev: "RBD" },
    { suffix: "oth", name: "Other Town Police", groupPrefix: "OTH", countyAbbrev: "OTH" },
  ];
  agenciesStore.load = () => AGENCIES;
  require("../services/mutualAid.store").load = () => [];
  const outbox = require("../services/authentikOutbox.service");
  outbox.waitForOutbox = async () => {};
  const apiTokens = require("../services/apiTokens.service");
  const authUser = apiTokens.buildAuthUserForToken(
    { id: "t", name: "Bulk token", agency_suffixes: ["rcso"], all_agencies: false, can_assign_groups: true },
    AGENCIES
  );
  const { ACTIONS } = require("../services/apiActions.service");
  const { validate, execute } = ACTIONS.add_group_members;

  // Synced rows carry an Authentik pk, so member changes queue an Authentik sync.
  let akPk = 100;
  const group = async (name, attrs) =>
    (await db.query("INSERT INTO groups (name, attributes, created_type, created_type_detail, authentik_pk, sync_status) VALUES ($1, $2::jsonb, $3, $4, $5, 'synced') RETURNING id", [
      name, JSON.stringify(attrs), attrs.created_type || null, attrs.created_type_detail || null, String(akPk++),
    ])).rows[0].id;
  const own = { created_type: "Agency", created_type_detail: "Riverbend County Sheriff" };
  const target = await group("tak_RCSO Night", own);
  const patrol = await group("tak_RCSO Patrol", own);
  const adminG = await group("authentik-RBD-RCSO-AgencyAdmin", own);
  const otherTarget = await group("tak_OTH Main", { created_type: "Agency", created_type_detail: "Other Town Police" });
  const user = async (username, agency, extra = {}) =>
    (await db.query(
      "INSERT INTO users (username, name, is_active, attributes, agency, authentik_pk, sync_status) VALUES ($1, $1, $2, $3::jsonb, $4, $5, 'synced') RETURNING id",
      [username, extra.active !== false, JSON.stringify(extra.attrs || {}), agency, String(akPk++)]
    )).rows[0].id;
  const member = (u, g) => db.query("INSERT INTO group_members (user_id, group_id) VALUES ($1, $2)", [u, g]);
  const a = await user("1rcso", "rcso");
  const b = await user("2rcso", "rcso");
  const c = await user("3rcso", "rcso", { active: false });
  const d = await user("4rcso", "rcso");
  const o = await user("1oth", "oth");
  for (const x of [a, b, c, d, o]) await member(x, patrol);
  await member(d, adminG);

  // Only an API-writable target; missing, protected and out-of-scope look alike.
  const notWritable = /was not found, or the API can't add members/;
  await assert.rejects(validate({ group: "tak_OTH Main", fromGroups: ["RCSO Patrol"] }, authUser), notWritable);
  await assert.rejects(validate({ group: adminG, fromGroups: ["RCSO Patrol"] }, authUser), notWritable);
  await assert.rejects(validate({ group: "tak_RCSO Nope", fromGroups: ["RCSO Patrol"] }, authUser), notWritable);
  // Superusers, service accounts and unsynced users are never added.
  const su = await user("su1rcso", "rcso");
  await db.query("UPDATE users SET is_superuser = true WHERE id = $1", [su]);
  const svc = await user("svc1rcso", "rcso");
  await db.query("UPDATE users SET type = 'service_account' WHERE id = $1", [svc]);
  const uns = await user("uns1rcso", "rcso");
  await db.query("UPDATE users SET authentik_pk = NULL WHERE id = $1", [uns]);
  for (const x of [su, svc, uns]) await member(x, patrol);

  const v = await validate({ group: "rcso night", fromGroups: ["tak_RCSO Patrol"] }, authUser);
  assert.deepStrictEqual(v.plan.userIds, [a, b].map(String).sort());
  assert.strictEqual(v.preview.add, 2);
  assert.deepStrictEqual(
    Object.fromEntries(Object.entries(v.preview.skipped).map(([k, x]) => [k, x.count])),
    { inactive: 1, protected_member: 1, admin_or_service_account: 2, not_synced: 1 }
  );
  assert.ok(!JSON.stringify(v.preview).includes("1oth"), "out-of-scope member not mentioned");

  // b becomes an agency admin after approval: execute refuses, nobody added.
  await member(b, adminG);
  const ctx = { request: {}, requestId: "r1", approvedBy: "matt" };
  await assert.rejects(execute(v.payload, v.plan, authUser, ctx), (e) => e.statusCode === 409 && /Nobody was added/.test(e.message));
  await db.query("DELETE FROM group_members WHERE user_id = $1 AND group_id = $2", [b, adminG]);
  // Same, but the admin membership is being added by another transaction
  // while execute runs: execute waits for it, sees it, and adds nobody.
  const other = await db.getPool().connect();
  try {
    await other.query("BEGIN");
    await other.query("INSERT INTO group_members (user_id, group_id) VALUES ($1, $2)", [b, adminG]);
    let settled = false;
    const run = execute(v.payload, v.plan, authUser, ctx).finally(() => (settled = true));
    run.catch(() => {});
    await new Promise((r) => setTimeout(r, 400));
    assert.strictEqual(settled, false, "execute waits for the other membership write");
    await other.query("COMMIT");
    await assert.rejects(run, (e) => e.statusCode === 409 && /Nobody was added/.test(e.message));
  } finally {
    other.release();
  }
  const none = await db.query("SELECT count(*)::int AS n FROM group_members WHERE group_id = $1", [target]);
  assert.strictEqual(none.rows[0].n, 0);
  await db.query("DELETE FROM group_members WHERE user_id = $1 AND group_id = $2", [b, adminG]);

  // Normal run: exactly the approved users, one audit event in the same transaction.
  const out = await execute(v.payload, v.plan, authUser, ctx);
  assert.deepStrictEqual(out, { group: "tak_RCSO Night", added: 2 });
  const members = await db.query("SELECT user_id FROM group_members WHERE group_id = $1 ORDER BY user_id", [target]);
  assert.deepStrictEqual(members.rows.map((r) => String(r.user_id)), [a, b].map(String).sort());
  const audits = await db.query("SELECT details FROM audit_events WHERE action = 'MASS_ASSIGN_USERS_TO_GROUP'");
  assert.strictEqual(audits.rows.length, 1);
  assert.strictEqual(audits.rows[0].details.added, 2);
  assert.strictEqual(audits.rows[0].details.approved_by, "matt");
  const queued = await db.query("SELECT count(*)::int AS n FROM authentik_outbox WHERE kind = 'add_members'");
  assert.ok(queued.rows[0].n >= 1, "Authentik sync queued");

  // Now everyone eligible is a member: nothing to add.
  await assert.rejects(validate({ group: "rcso night", fromGroups: ["tak_RCSO Patrol"] }, authUser), /No eligible users/);
  // By agency and by username; out-of-scope agencies and private groups read as not found.
  const e = await user("5rcso", "rcso");
  const byAgency = await validate({ group: target, fromAgencies: ["RCSO"] }, authUser);
  assert.deepStrictEqual(byAgency.plan.userIds, [String(e)]);
  const byName = await validate({ group: target, usernames: ["5RCSO", "nobody", "1oth"] }, authUser);
  assert.deepStrictEqual(byName.plan.userIds, [String(e)]);
  // A missing username and an out-of-scope one are counted together.
  assert.strictEqual(byName.preview.usernamesNotUsable, 2);
  // Agency from the name column (no suffix stored) still counts for fromAgencies.
  const f = await user("6rcso", null);
  await db.query("UPDATE users SET agency_name = 'Riverbend County Sheriff' WHERE id = $1", [f]);
  const byAgency2 = await validate({ group: target, fromAgencies: ["rcso"] }, authUser);
  assert.deepStrictEqual(byAgency2.plan.userIds, [String(e), String(f)].sort());
  await assert.rejects(validate({ group: target, fromAgencies: ["oth"] }, authUser), /not found/);
  await assert.rejects(validate({ group: target, fromGroups: ["tak_OTH Main"] }, authUser), /not found/);
  const priv = await group("tak_RCSO Command", { ...own, private: "yes" });
  await db.query("UPDATE groups SET is_private = true WHERE id = $1", [priv]);
  await assert.rejects(validate({ group: target, fromGroups: ["tak_RCSO Command"] }, authUser), /not found/);
  void otherTarget;

  // A shared county group: refused without its own permission, then only
  // users in the token's scope are added.
  const countyG = await group("tak_Riverbend Co Interop", { created_type: "County", created_type_detail: "Riverbend" });
  const roleG = await group("tak_ROLE_ADMIN", {});
  const goneG = await group("tak_GONE Main", { created_type: "Agency", created_type_detail: "Gone Agency" });
  const names = ["1rcso", "2rcso", "4rcso", "1oth"];
  await assert.rejects(validate({ group: "Riverbend Co Interop", usernames: names }, authUser), notWritable);
  const sharer = apiTokens.buildAuthUserForToken(
    { id: "t3", name: "Sharer", agency_suffixes: ["rcso"], all_agencies: false, can_assign_groups: true, can_assign_shared_groups: true },
    AGENCIES
  );
  // The permission doesn't open other agencies', admin, private or TAK role groups.
  for (const g of [String(otherTarget), String(adminG), String(priv), String(roleG), String(goneG)]) {
    await assert.rejects(validate({ group: g, usernames: names }, sharer), notWritable);
  }
  const sv = await validate({ group: "Riverbend Co Interop", usernames: names }, sharer);
  assert.deepStrictEqual(sv.plan.userIds, [a, b].map(String).sort());
  assert.strictEqual(sv.plan.target.shared, true);
  assert.strictEqual(sv.preview.shared, true);
  assert.deepStrictEqual(sv.agencySuffixes, ["rcso"]);
  // The permission is checked again at write time.
  await assert.rejects(execute(sv.payload, sv.plan, authUser, ctx), (x) => x.statusCode === 409 && /Nobody was added/.test(x.message));
  // Renamed after approval: refused.
  await db.query("UPDATE groups SET name = 'tak_Riverbend Co Command' WHERE id = $1", [countyG]);
  await assert.rejects(execute(sv.payload, sv.plan, sharer, ctx), (x) => x.statusCode === 409 && /Nobody was added/.test(x.message));
  await db.query("UPDATE groups SET name = 'tak_Riverbend Co Interop' WHERE id = $1", [countyG]);
  // Claimed by the token's own agency (still writable, no longer shared), or by
  // another agency whose abbreviation changes while execute waits for the lock.
  await db.query("UPDATE groups SET created_type = 'Agency', created_type_detail = $2, attributes = $3::jsonb WHERE id = $1", [countyG, own.created_type_detail, JSON.stringify(own)]);
  await assert.rejects(execute(sv.payload, sv.plan, sharer, ctx), (x) => x.statusCode === 409 && /Nobody was added/.test(x.message));
  await db.query("UPDATE groups SET created_type = 'County', created_type_detail = 'Riverbend', attributes = '{\"created_type\":\"County\",\"created_type_detail\":\"Riverbend\"}' WHERE id = $1", [countyG]);
  const ztown = await group("tak_ZTN Interop", {});
  const zv = await validate({ group: "tak_ZTN Interop", usernames: ["1rcso"] }, sharer);
  const waiter = await db.getPool().connect();
  try {
    await waiter.query("BEGIN");
    await waiter.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`group-members:${ztown}`]);
    const run = execute(zv.payload, zv.plan, sharer, ctx);
    run.catch(() => {});
    await new Promise((r) => setTimeout(r, 400));
    agenciesStore.load = () => [AGENCIES[0], { ...AGENCIES[1], groupPrefix: "ZTN" }];
    await waiter.query("COMMIT");
    await assert.rejects(run, (x) => x.statusCode === 409 && /Nobody was added/.test(x.message));
  } finally {
    agenciesStore.load = () => AGENCIES;
    waiter.release();
  }
  // Or claimed after those checks, while the insert is being prepared.
  const repo = require("../services/directoryRepo.service");
  const realAdd = repo.addLocalMembers;
  repo.addLocalMembers = (...args) => {
    agenciesStore.load = () => [AGENCIES[0], { ...AGENCIES[1], groupPrefix: "ZTN" }];
    return realAdd(...args);
  };
  try {
    await assert.rejects(execute(zv.payload, zv.plan, sharer, ctx), (x) => x.statusCode === 409 && /Nobody was added/.test(x.message));
  } finally {
    repo.addLocalMembers = realAdd;
    agenciesStore.load = () => AGENCIES;
  }
  const zMembers = await db.query("SELECT count(*)::int AS n FROM group_members WHERE group_id = $1", [ztown]);
  assert.strictEqual(zMembers.rows[0].n, 0);
  await db.query("DELETE FROM groups WHERE id = $1", [ztown]);
  assert.deepStrictEqual(await execute(sv.payload, sv.plan, sharer, ctx), { group: "tak_Riverbend Co Interop", added: 2 });
  const inCounty = await db.query("SELECT user_id FROM group_members WHERE group_id = $1 ORDER BY user_id", [countyG]);
  assert.deepStrictEqual(inCounty.rows.map((r) => String(r.user_id)), [a, b].map(String).sort());
  // scope=shared lists only open shared channels, however the token is scoped.
  await group("Grafana Editors", {});
  require("../services/permissions.service").can = () => true;
  const app = require("express")();
  app.use((req, _res, next) => { req.authentikUser = sharer; req.effectivePermissionSet = {}; next(); });
  app.use(require("../routes/apiV1.routes"));
  const srv = app.listen(0, "127.0.0.1");
  await new Promise((r) => srv.once("listening", r));
  try {
    const res = await fetch(`http://127.0.0.1:${srv.address().port}/groups?scope=shared`);
    const listed = (await res.json()).groups;
    assert.deepStrictEqual(listed.map((g) => [g.name, g.shared, g.canAddMembers]), [["tak_Riverbend Co Interop", true, true]]);
    // Matches the token can't see don't show up as further pages.
    const none = await (await fetch(`http://127.0.0.1:${srv.address().port}/groups?scope=shared&q=RCSO&pageSize=1`)).json();
    assert.deepStrictEqual([none.groups, none.hasNext], [[], false]);
  } finally {
    srv.close();
  }

  // A token covering two agencies: fromAgencies ["rcso"] doesn't pick up a
  // user with no agency fields whose username resolves to the other agency.
  const wide = apiTokens.buildAuthUserForToken(
    { id: "t2", name: "Wide", agency_suffixes: ["rcso", "oth"], all_agencies: false, can_assign_groups: true },
    AGENCIES
  );
  const bare = await user("7oth", null);
  const wideV = await validate({ group: target, fromAgencies: ["rcso"] }, wide);
  assert.ok(!wideV.plan.userIds.includes(String(bare)), "other agency's user left out");
  // Two names differing only in case count once.
  const caseV = await validate({ group: target, usernames: ["5rcso", "5RCSO", "ghost"] }, authUser);
  assert.strictEqual(caseV.preview.usernamesNotUsable, 1);

  // Lock order shared with the portal's own writers: while a transaction
  // holds the membership locks on a user, a portal replace of that user's
  // groups waits before deleting anything, then replaces everything,
  // including the membership the first transaction added.
  const directoryRepo = require("../services/directoryRepo.service");
  const holder = await db.getPool().connect();
  const portal = await db.getPool().connect();
  try {
    await holder.query("BEGIN");
    await directoryRepo.lockUsersForMembershipChange([String(e)], holder);
    await holder.query("INSERT INTO group_members (user_id, group_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [e, target]);
    await portal.query("BEGIN");
    let done = false;
    const replace = directoryRepo.setUserMemberships(String(e), [String(patrol)], portal).finally(() => (done = true));
    await new Promise((r) => setTimeout(r, 400));
    assert.strictEqual(done, false, "portal replace waits for the lock");
    await holder.query("COMMIT");
    await replace;
    await portal.query("COMMIT");
    const left = await db.query("SELECT group_id FROM group_members WHERE user_id = $1", [e]);
    assert.deepStrictEqual(left.rows.map((r) => String(r.group_id)), [String(patrol)], "replace really replaced");
  } finally {
    holder.release();
    portal.release();
  }

  // Directory sync's replace (called without a transaction) still holds the
  // lock for its whole change: it waits for another holder too.
  {
    const h = await db.getPool().connect();
    try {
      await h.query("BEGIN");
      await directoryRepo.lockUsersForMembershipChange([String(e)], h);
      let done = false;
      const sync = directoryRepo.replaceUserMembershipsFromUuids(String(e), [String(target)], "h1").finally(() => (done = true));
      await new Promise((r) => setTimeout(r, 300));
      assert.strictEqual(done, false, "sync replace waits for the lock");
      await h.query("COMMIT");
      await sync;
    } finally {
      h.release();
    }
    const now = await db.query("SELECT group_id FROM group_members WHERE user_id = $1", [e]);
    assert.deepStrictEqual(now.rows.map((r) => String(r.group_id)), [String(target)]);
  }

  // A portal replace that keeps the groups the admin can't change decides
  // that on the memberships at write time: one added after the page loaded stays.
  {
    const usersSvc = require("../services/users.service");
    await db.query("DELETE FROM group_members WHERE user_id = $1", [e]);
    await member(e, target);
    await member(e, adminG); // added by someone else "after the page loaded"
    const written = await usersSvc.setUserGroups(String(e), [String(patrol)], {
      keepGroups: (current) => current.filter((g) => String(g.uuid || g.id) === String(adminG)),
    });
    const rows = await db.query("SELECT group_id FROM group_members WHERE user_id = $1 ORDER BY group_id", [e]);
    assert.deepStrictEqual(rows.rows.map((r) => String(r.group_id)).sort(), [String(patrol), String(adminG)].sort());
    assert.strictEqual(written.length, 2);
    await db.query("DELETE FROM group_members WHERE user_id = $1 AND group_id = $2", [e, adminG]);
  }

  // Deleting a group while a replacement holds one of its members' locks and
  // re-adds that group: no deadlock; the delete waits, then removes it.
  {
    const doomed = await group("tak_RCSO Doomed", own);
    await member(e, doomed);
    const r1 = await db.getPool().connect();
    try {
      await r1.query("BEGIN");
      await directoryRepo.setUserMemberships(String(e), [String(doomed)], r1);
      let deleted = false;
      const del = directoryRepo.deleteLocalGroup(String(doomed)).finally(() => (deleted = true));
      await new Promise((r) => setTimeout(r, 300));
      assert.strictEqual(deleted, false, "group delete waits for the member's lock");
      await r1.query("COMMIT");
      await del;
    } finally {
      r1.release();
    }
    const gone = await db.query("SELECT count(*)::int AS n FROM groups WHERE id = $1", [doomed]);
    assert.strictEqual(gone.rows[0].n, 0);
  }

  // Bulk add against a group being deleted: the delete holds a member's lock
  // (that user joined after approval) and then deletes the row. Bulk add must
  // not hold the group row while waiting for that user, or the two deadlock.
  {
    const doomed2 = await group("tak_RCSO Doomed Two", own);
    const g1 = await user("8rcso", "rcso");
    await member(g1, patrol);
    const v2 = await validate({ group: doomed2, usernames: ["8rcso"] }, authUser);
    await member(g1, doomed2);
    const del = await db.getPool().connect();
    try {
      await del.query("BEGIN");
      await directoryRepo.lockUsersForMembershipChange([String(g1)], del);
      const run = execute(v2.payload, v2.plan, authUser, ctx);
      run.catch(() => {});
      await new Promise((r) => setTimeout(r, 300));
      await del.query("DELETE FROM groups WHERE id = $1", [doomed2]);
      await del.query("COMMIT");
      await assert.rejects(run, (e) => e.statusCode === 409 && /Nobody was added/.test(e.message));
    } finally {
      del.release();
    }
  }

  // Writers inside a transaction use its client only: with every other pooled
  // client busy, updating a user and a group still finishes instead of
  // waiting on the pool for a second client.
  {
    const pool = db.getPool();
    const held = [];
    try {
      while (held.length < pool.options.max - 1) held.push(await pool.connect());
      const work = db.withTransaction(async (c) => {
        await directoryRepo.updateLocalUser(String(e), { name: "Five" }, c);
        await directoryRepo.updateLocalGroup(String(target), { name: "tak_RCSO Night" }, c);
        await directoryRepo.deleteLocalUser(String(f), c);
      });
      const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error("writer waited on the pool")), 3000));
      await Promise.race([work, timeout]);
    } finally {
      for (const h of held) h.release();
    }
  }
}

(async () => {
  let failed = null;
  try {
    await run();
  } catch (err) {
    failed = err;
  }
  try {
    if (db) await db.end();
  } catch (_) {}
  try {
    await admin(`DROP DATABASE IF EXISTS ${testDbName} WITH (FORCE)`);
  } catch (err) {
    console.error(`apiBulkAdd.pg: could not drop ${testDbName}:`, err.message);
    failed = failed || err;
  }
  if (failed) {
    console.error(failed);
    process.exit(1);
  }
  console.log("apiBulkAdd.pg tests passed");
})();
