// Real-Postgres check of migration 019: a database that recorded 13 before
// 013_agency_id existed gets agencies.id and can save agencies again.
// Skipped unless TEST_DATABASE_URL is set; creates and drops its own database.
const assert = require("assert");
const crypto = require("crypto");
const { Client } = require("pg");

const adminUrl = String(process.env.TEST_DATABASE_URL || "").trim();
if (!adminUrl) {
  console.log("agencyIdMigration.pg: skipped (TEST_DATABASE_URL not set)");
  process.exit(0);
}
const name = `tak_agid_test_${crypto.randomBytes(6).toString("hex")}`;
async function admin(sql) {
  const c = new Client({ connectionString: adminUrl });
  await c.connect();
  try { await c.query(sql); } finally { await c.end(); }
}

let db;
async function run() {
  await admin(`CREATE DATABASE ${name}`);
  const u = new URL(adminUrl);
  u.pathname = `/${name}`;
  process.env.DATABASE_URL = u.toString();
  db = require("../services/db");
  const pgCache = require("../services/pgCache");
  await db.migrate();

  // Put the database in the skipped state: 13 recorded, its columns missing.
  await db.query("ALTER TABLE agencies DROP COLUMN id");
  await db.query("ALTER TABLE users DROP COLUMN agency_id");
  await db.query("DELETE FROM schema_migrations WHERE id = 19");
  await db.query("DROP TABLE schema_migration_files"); // from before the by-name record
  await db.query("INSERT INTO agencies (suffix, name) VALUES ('old', 'Old Agency'), ('two', 'Second')");
  const realError = console.error;
  console.error = () => {};
  await assert.rejects(pgCache.replaceAgenciesDurable([{ suffix: "old", name: "Old Agency" }, { suffix: "new" }]), /column "id"/);
  console.error = realError;
  assert.strictEqual((await db.query("SELECT 1 FROM agencies")).rows.length, 2, "a failed save keeps the stored agencies");

  await db.migrate();
  const rows = (await db.query("SELECT suffix, id FROM agencies ORDER BY suffix")).rows;
  assert.ok(rows.every((r) => r.id) && rows[0].id !== rows[1].id, "every agency got its own id");
  await db.query("SELECT agency_id FROM users");

  await pgCache.hydrate();
  await pgCache.replaceAgencies([...pgCache.caches.agencies, { suffix: "new", name: "New Agency" }]);
  const after = (await db.query("SELECT suffix, id FROM agencies ORDER BY suffix")).rows;
  assert.deepStrictEqual(after.map((r) => r.suffix), ["new", "old", "two"]);
  assert.strictEqual(after[1].id, rows[0].id, "ids stay the same across a save");

  // Running it where the columns already exist changes nothing.
  await db.query("DELETE FROM schema_migrations WHERE id = 19");
  await db.query("DROP TABLE schema_migration_files"); // from before the by-name record
  await db.migrate();
  assert.deepStrictEqual((await db.query("SELECT suffix, id FROM agencies ORDER BY suffix")).rows, after);

  // The other direction: an upstream database (1-13 applied, no token tables).
  await db.query("DROP TABLE api_requests, api_tokens");
  await db.query("DELETE FROM schema_migrations WHERE id > 13");
  await db.query("DROP TABLE schema_migration_files");
  await db.migrate();
  await db.query("SELECT can_create_agencies FROM api_tokens");
  await db.query("SELECT error_detail FROM api_requests");
  assert.deepStrictEqual((await db.query("SELECT suffix, id FROM agencies ORDER BY suffix")).rows, after);
}

run()
  .then(() => console.log("agencyIdMigration.pg: ok"))
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(async () => {
    if (db) await db.end().catch(() => {});
    await admin(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => {});
    process.exit(process.exitCode || 0);
  });
