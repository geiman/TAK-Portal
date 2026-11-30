// Real-Postgres check that concurrent user creates can't both pass the
// duplicate checks. Skipped unless TEST_DATABASE_URL is set. The test never
// writes to that database: it creates its own randomly named database on the
// same server, runs migrations there and drops it afterwards, so the role
// needs CREATEDB. For example:
//   docker run -d --rm --name tak-test-pg -e POSTGRES_PASSWORD=test -p 127.0.0.1:55432:5432 postgres:16-alpine
//   TEST_DATABASE_URL=postgres://postgres:test@127.0.0.1:55432/postgres node tests/userCreateLocks.pg.test.js

const assert = require("assert");
const crypto = require("crypto");
const { Client } = require("pg");

const adminUrl = String(process.env.TEST_DATABASE_URL || "").trim();
if (!adminUrl) {
  console.log("userCreateLocks.pg: skipped (TEST_DATABASE_URL not set)");
  process.exit(0);
}

const testDbName = `tak_lock_test_${crypto.randomBytes(6).toString("hex")}`;

async function admin(sql) {
  const c = new Client({ connectionString: adminUrl });
  await c.connect();
  try {
    await c.query(sql);
  } finally {
    await c.end();
  }
}

function settle(promises) {
  return Promise.allSettled(promises).then((rs) => ({
    ok: rs.filter((r) => r.status === "fulfilled").length,
    errors: rs.filter((r) => r.status === "rejected").map((r) => r.reason),
  }));
}

let db;
let agenciesStore;
let templatesStore;
let directoryRepo;
let usersSvc;

async function run() {
  await admin(`CREATE DATABASE ${testDbName}`);
  const u = new URL(adminUrl);
  u.pathname = `/${testDbName}`;
  // Set before the services load: db.js reads DATABASE_URL when it builds the pool.
  process.env.DATABASE_URL = u.toString();
  db = require("../services/db");
  agenciesStore = require("../services/agencies.service");
  templatesStore = require("../services/templates.service");
  directoryRepo = require("../services/directoryRepo.service");
  usersSvc = require("../services/users.service");

  await db.migrate();

  // The duplicate-check queries can use migration 012's indexes.
  {
    const c = await db.getPool().connect();
    try {
      await c.query("SET enable_seqscan = off");
      for (const sql of [
        "SELECT username FROM users WHERE lower(btrim(email)) = $1 AND pending_delete = false ORDER BY username LIMIT 1",
        "SELECT username FROM users WHERE lower(btrim(email)) = lower($1) AND pending_delete = false ORDER BY username LIMIT 1",
      ]) {
        const plan = await c.query(`EXPLAIN ${sql}`, ["a@x.org"]);
        const text = plan.rows.map((r) => r["QUERY PLAN"]).join("\n");
        assert.match(text, /users_email_trim_lower_active_idx/, text);
      }
      for (const sql of [
        "SELECT 1 FROM users WHERE lower(username) = $1 LIMIT 1",
        "SELECT 1 FROM users WHERE lower(username) = lower($1) LIMIT 1",
      ]) {
        const plan = await c.query(`EXPLAIN ${sql}`, ["a"]);
        const text = plan.rows.map((r) => r["QUERY PLAN"]).join("\n");
        assert.match(text, /users_username_lower_idx/, text);
      }
    } finally {
      c.release();
    }
  }

  agenciesStore.load = () => [{ name: "Riverbend County Sheriff's Office", suffix: "rcso", groupPrefix: "RCSO" }];
  templatesStore.load = () => [{ name: "Patrol", groups: [], isDefault: true, agencySuffix: "rcso" }];
  directoryRepo.getGroupsByNames = async () => [];
  directoryRepo.getGroupsByPks = async () => [];

  const row = (badge, email) => ({
    badge,
    agencySuffix: "rcso",
    firstName: "J",
    lastName: "D",
    email,
    templateIndex: "Patrol",
  });
  const opts = { waitForOutbox: false };

  // Same email, different usernames, all at once: exactly one wins. The
  // early (unlocked) check is made to miss, as it does when two requests
  // check before either inserts, so only the locked recheck can stop them.
  const realFind = directoryRepo.findUsernameByEmail;
  directoryRepo.findUsernameByEmail = async () => null;
  let r = await settle(Array.from({ length: 6 }, (_, i) => usersSvc.createUser(row(String(2000 + i), "Race@X.org"), opts)));
  directoryRepo.findUsernameByEmail = realFind;
  assert.strictEqual(r.ok, 1, `email race: ${r.ok} succeeded`);
  assert.ok(r.errors.every((e) => e.code === "EMAIL_ALREADY_EXISTS"), r.errors.map((e) => e.message).join("; "));

  // Same username, different emails: exactly one wins, with a clean
  // "already exists" error rather than a unique-constraint crash.
  const realExists = directoryRepo.userExists;
  directoryRepo.userExists = async () => false;
  r = await settle(Array.from({ length: 6 }, (_, i) => usersSvc.createUser(row("3000", `u${i}@x.org`), opts)));
  assert.strictEqual(r.ok, 1, `username race: ${r.ok} succeeded`);
  directoryRepo.userExists = realExists;
  assert.ok(r.errors.every((e) => /Username already exists/.test(e.message)), r.errors.map((e) => e.message).join("; "));

  // Bulk import skips the early username check; the locked recheck still holds.
  r = await settle(
    Array.from({ length: 4 }, (_, i) =>
      usersSvc.createUser(row("4000", `b${i}@x.org`), { ...opts, skipExistenceCheck: true, bulk: true })
    )
  );
  assert.strictEqual(r.ok, 1, `bulk race: ${r.ok} succeeded`);

  // A stored email with stray spaces still counts as a duplicate.
  await db.query(
    "INSERT INTO users (username, name, email, is_active, attributes, sync_status) VALUES ('legacy', 'L', ' Spaced@X.org ', true, '{}'::jsonb, 'ok')"
  );
  await assert.rejects(usersSvc.createUser(row("5000", "spaced@x.org"), opts), (e) => e.code === "EMAIL_ALREADY_EXISTS");

  // A pending-delete user's email doesn't block a new user.
  await db.query("UPDATE users SET pending_delete = true WHERE username = 'legacy'");
  await usersSvc.createUser(row("5001", "spaced@x.org"), opts);

  // Locks really block: a second transaction waits until the first commits,
  // then sees its row.
  const c1 = await db.getPool().connect();
  const c2 = await db.getPool().connect();
  try {
    await c1.query("BEGIN");
    await usersSvc.lockAndRecheckNewUser(c1, { username: "held", email: "held@x.org", blockDuplicateEmail: true });
    await c1.query(
      "INSERT INTO users (username, name, email, is_active, attributes, sync_status) VALUES ('held', 'H', 'held@x.org', true, '{}'::jsonb, 'pending')"
    );
    await c2.query("BEGIN");
    let done = false;
    const second = usersSvc
      .lockAndRecheckNewUser(c2, { username: "other", email: "HELD@x.org", blockDuplicateEmail: true })
      .finally(() => (done = true));
    await new Promise((res) => setTimeout(res, 400));
    assert.strictEqual(done, false, "second transaction should be waiting on the lock");
    await c1.query("COMMIT");
    await assert.rejects(second, (e) => e.code === "EMAIL_ALREADY_EXISTS");
    await c2.query("ROLLBACK");
  } finally {
    c1.release();
    c2.release();
  }

  // The token API's user audit is part of the create transaction: both are
  // stored, or (when the audit write fails) neither is.
  const auditSvc = require("../services/auditLog.service");
  const auditOpts = (extra) => ({
    ...opts,
    auditInTx: async ({ user }, c) => {
      await auditSvc.logEventDurable({ action: "CREATE_USER", targetType: "user", targetId: String(user.id), details: { username: user.username } }, c);
      if (extra === "fail") throw new Error("audit failed");
    },
  });
  await usersSvc.createUser(row("6000", "audit-ok@x.org"), auditOpts());
  const okAudit = await db.query("SELECT details FROM audit_events WHERE action = 'CREATE_USER' AND details->>'username' = '6000rcso'");
  assert.strictEqual(okAudit.rows.length, 1);
  // Re-sending an event with the same ID (a retry after a lost reply) is
  // accepted only as a retry, and doesn't store a second copy.
  const store = require("../services/auditLog.store");
  const ev = { id: "11111111-2222-3333-4444-555555555555", action: "API_CREATE_AGENCY_COMPLETED", targetType: "agency", details: {} };
  await auditSvc.logEventDurable(ev);
  await assert.rejects(auditSvc.logEventDurable(ev), /not stored/);
  await auditSvc.logEventDurable(ev, null, { retryOf: true });
  assert.strictEqual(await store.eventExists(ev.id), true);
  const copies = await db.query("SELECT count(*)::int AS n FROM audit_events WHERE id = $1", [ev.id]);
  assert.strictEqual(copies.rows[0].n, 1);
  await assert.rejects(usersSvc.createUser(row("6001", "audit-bad@x.org"), auditOpts("fail")), /audit failed/);
  const badUser = await db.query("SELECT 1 FROM users WHERE username = '6001rcso'");
  const badAudit = await db.query("SELECT 1 FROM audit_events WHERE details->>'username' = '6001rcso'");
  assert.strictEqual(badUser.rows.length, 0, "user rolled back with its audit");
  assert.strictEqual(badAudit.rows.length, 0, "audit rolled back with the user");
  const outbox = await db.query("SELECT 1 FROM authentik_outbox WHERE username = '6001rcso'");
  assert.strictEqual(outbox.rows.length, 0, "no Authentik sync queued");

  // Two approved "create group" requests for the same name at once: the name
  // lock inside createGroup lets exactly one through.
  {
    const outbox = require("../services/authentikOutbox.service");
    const realWait = outbox.waitForOutbox;
    outbox.waitForOutbox = async () => {};
    const { executeGroup } = require("../services/apiGroupActions.service");
    const authUser = { username: "api-token:t", displayName: "t", apiToken: { name: "t" } };
    const plan = {
      group: {
        name: "tak_RCSO Race",
        agencySuffix: "rcso",
        agencyName: "Riverbend County Sheriff's Office",
        attributes: { private: "no", created_type: "Agency", created_type_detail: "Riverbend County Sheriff's Office" },
      },
    };
    const groupsSvc = require("../services/groups.service");
    // API and UI-style creates (no hooks), with different case and spacing.
    const results = await Promise.allSettled([
      ...Array.from({ length: 3 }, (_, i) => executeGroup({}, plan, authUser, { request: {}, requestId: `r${i}`, approvedBy: "matt" })),
      groupsSvc.createGroup("tak_rcso   race", { attributes: {} }),
      groupsSvc.createGroup("RCSO Race", { attributes: {} }),
    ]);
    assert.strictEqual(results.filter((x) => x.status === "fulfilled").length, 1, JSON.stringify(results.map((x) => x.reason?.message)));
    assert.ok(results.filter((x) => x.status === "rejected").every((x) => /already exists/.test(x.reason.message)));
    const rows = await db.query("SELECT count(*)::int AS n FROM groups WHERE regexp_replace(lower(name), '\\s+', ' ', 'g') IN ('tak_rcso race', 'rcso race')");
    assert.strictEqual(rows.rows[0].n, 1);
    const audits = await db.query("SELECT count(*)::int AS n FROM audit_events WHERE action = 'CREATE_GROUP' AND details->>'name' = 'tak_RCSO Race'");
    // Renames take the same lock: renaming another group onto "RCSO Race"
    // (any spacing/case) is refused; a group keeping its own name is fine.
    const other = await groupsSvc.createGroup("tak_RCSO Other", { attributes: {} });
    await assert.rejects(groupsSvc.renameGroup(other.uuid, "rcso  RACE"), (e) => e.code === "GROUP_EXISTS");
    await assert.rejects(groupsSvc.patchGroupNameAndCn(other.uuid, "tak_RCSO race"), (e) => e.code === "GROUP_EXISTS");
    const self = await groupsSvc.renameGroup(other.uuid, "tak_RCSO  other", { description: "same name, new spacing" });
    assert.ok(self, "renaming a group to its own name (different spacing) is allowed");
    // A create and a rename racing for the same new name: exactly one wins.
    const mover = await groupsSvc.createGroup("tak_RCSO Mover", { attributes: {} });
    const race2 = await Promise.allSettled([
      groupsSvc.createGroup("tak_RCSO Target", { attributes: {} }),
      groupsSvc.renameGroup(mover.uuid, "rcso target"),
    ]);
    assert.strictEqual(race2.filter((x) => x.status === "fulfilled").length, 1, JSON.stringify(race2.map((x) => x.reason?.message)));
    const targets = await db.query("SELECT count(*)::int AS n FROM groups WHERE regexp_replace(lower(name), '^tak_', '') = 'rcso target'");
    assert.strictEqual(targets.rows[0].n, 1);
    // The preflight report groups names the same way.
    await db.query("INSERT INTO groups (name, attributes, sync_status) VALUES ('rcso   mover2', '{}'::jsonb, 'synced'), ('tak_RCSO Mover2', '{}'::jsonb, 'synced')");
    const { findDuplicates } = require("../services/templateGroupReport.service");
    const dups = await findDuplicates();
    assert.ok(dups.groupNames.some((d) => d.name === "rcso mover2" && d.groupIds.length === 2), JSON.stringify(dups.groupNames));
    const apiWon = results.slice(0, 3).some((x) => x.status === "fulfilled");
    assert.strictEqual(audits.rows[0].n, apiWon ? 1 : 0, "an audit event only if the API's create was the one made");
    outbox.waitForOutbox = realWait;
  }

  // An API template's approved group IDs survive a restart (stored in the
  // extra column); UI templates store none.
  {
    const pgCache = require("../services/pgCache");
    await pgCache.replaceTemplates([
      { name: "Api", agencySuffix: "rcso", role: "Team Member", groups: ["tak_RCSO Race"], isDefault: false, approvedGroupIds: ["g1", 2], apiRequestId: "req1" },
      { name: "Ui", agencySuffix: "rcso", role: "Team Member", groups: ["tak_RCSO Race"], isDefault: false },
    ]);
    pgCache.caches.templates = [];
    await pgCache.hydrate();
    const byName = Object.fromEntries(pgCache.caches.templates.map((t) => [t.name, t]));
    assert.deepStrictEqual(byName.Api.approvedGroupIds, ["g1", "2"]);
    assert.strictEqual(byName.Api.apiRequestId, "req1");
    assert.ok(!("approvedGroupIds" in byName.Ui));
    // Saves run one at a time and the database ends with the latest list.
    const saves = [];
    for (let i = 0; i < 5; i++) {
      saves.push(pgCache.replaceTemplates([{ name: `T${i}`, agencySuffix: "rcso", groups: [], isDefault: false }]));
    }
    await Promise.all(saves);
    const rows = await db.query("SELECT name FROM agency_templates");
    assert.deepStrictEqual(rows.rows.map((r) => r.name), ["T4"]);
  }

  // The token API's last group check re-reads groups with a share lock, so a
  // concurrent change to the group (made private) waits for the create.
  const g = await directoryRepo.insertLocalGroup({ name: "tak_RCSO Main", attributes: { created_type: "Agency" } });
  const c3 = await db.getPool().connect();
  const c4 = await db.getPool().connect();
  try {
    await c3.query("BEGIN");
    const [byUuid] = await directoryRepo.getGroupsByPksForShare([g.pk], c3);
    assert.strictEqual(byUuid?.name, "tak_RCSO Main");
    assert.deepStrictEqual(await directoryRepo.getGroupsByPksForShare(["00000000-0000-0000-0000-000000000000", "999"], c3), []);
    let updated = false;
    const upd = c4
      .query("UPDATE groups SET is_private = true WHERE id = $1", [g.pk])
      .finally(() => (updated = true));
    await new Promise((res) => setTimeout(res, 400));
    assert.strictEqual(updated, false, "update should wait for the share lock");
    await c3.query("COMMIT");
    await upd;
  } finally {
    c3.release();
    c4.release();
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
    console.error(`userCreateLocks.pg: could not drop ${testDbName}:`, err.message);
    failed = failed || err;
  }
  if (failed) {
    console.error(failed);
    process.exit(1);
  }
  console.log("userCreateLocks.pg tests passed");
})();
