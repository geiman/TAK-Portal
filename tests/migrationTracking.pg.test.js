// Real-Postgres check of migration tracking by file name: databases built by
// the old number-keyed runner from the files of their time, then upgraded.
// Skipped unless TEST_DATABASE_URL is set; creates and drops its own databases.
const assert = require("assert");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { Client } = require("pg");

const adminUrl = String(process.env.TEST_DATABASE_URL || "").trim();
if (!adminUrl) {
  console.log("migrationTracking.pg: skipped (TEST_DATABASE_URL not set)");
  process.exit(0);
}
const REAL = path.join(__dirname, "..", "db", "migrations");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tak-mig-"));
const created = [];
const db = require("../services/db");
const realLog = console.log;

async function admin(sql) {
  const c = new Client({ connectionString: adminUrl });
  await c.connect();
  try { await c.query(sql); } finally { await c.end(); }
}
async function freshDb() {
  await db.end();
  const name = `tak_mig_test_${crypto.randomBytes(6).toString("hex")}`;
  await admin(`CREATE DATABASE ${name}`);
  created.push(name);
  const u = new URL(adminUrl);
  u.pathname = `/${name}`;
  process.env.DATABASE_URL = u.toString();
}

// The runner as it was: by number, in file name order.
async function oldMigrate(files) {
  await db.query("CREATE TABLE IF NOT EXISTS schema_migrations (id INT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())");
  const have = new Set((await db.query("SELECT id FROM schema_migrations")).rows.map((r) => r.id));
  for (const [name, sql] of Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1))) {
    const id = parseInt(name, 10);
    if (have.has(id)) continue;
    await db.withTransaction(async (c) => {
      await c.query(sql);
      await c.query("INSERT INTO schema_migrations (id) VALUES ($1) ON CONFLICT DO NOTHING", [id]);
    });
  }
}
const real = (f) => fs.readFileSync(path.join(REAL, f), "utf8");
const all = fs.readdirSync(REAL).filter((f) => /^\d+_.*\.sql$/.test(f)).sort();
const upTo = (n) => Object.fromEntries(all.filter((f) => parseInt(f, 10) <= n).map((f) => [f, real(f)]));
const upstream13 = upTo(13);
// The first token branch: 011-015 were the token files.
const oldFork = {
  ...upTo(10),
  "011_api_tokens.sql": real("014_api_tokens.sql"),
  "012_users_lookup_idx.sql": real("014_users_lookup_idx.sql"),
  "013_api_requests.sql": real("015_api_requests.sql"),
  "014_api_token_permissions.sql": real("016_api_token_permissions.sql"),
  "015_api_request_error_detail.sql": real("017_api_request_error_detail.sql"),
};
const THEIRS = "014_upstream_thing.sql";
const theirsSql = "CREATE TABLE IF NOT EXISTS upstream_thing (id INT); INSERT INTO upstream_thing VALUES (1);";

// The real folder plus extra files at the bottom of the list.
function dirWith(extra) {
  const d = fs.mkdtempSync(path.join(tmp, "d-"));
  for (const f of all) fs.copyFileSync(path.join(REAL, f), path.join(d, f));
  for (const [f, sql] of Object.entries(extra)) fs.writeFileSync(path.join(d, f), sql);
  fs.writeFileSync(path.join(d, "order.txt"), [real("order.txt").trim(), ...Object.keys(extra), ""].join("\n"));
  return d;
}
const recorded = async () => (await db.query("SELECT name, seq FROM schema_migration_files ORDER BY seq")).rows;
async function schema() {
  const cols = await db.query("SELECT table_name, column_name, data_type, is_nullable FROM information_schema.columns WHERE table_schema = 'public' ORDER BY 1, 2");
  const idx = await db.query("SELECT indexname FROM pg_indexes WHERE schemaname = 'public' ORDER BY 1");
  return JSON.stringify([cols.rows, idx.rows]);
}

async function run() {
  console.log = () => {};
  const listOrder = db.migrationFiles().map((m) => m.file);
  const withTheirs = dirWith({ [THEIRS]: theirsSql });

  await freshDb();
  await db.migrate();
  assert.deepStrictEqual((await recorded()).map((r) => r.name), listOrder);
  const want = await schema();

  const states = {
    empty: async () => {},
    "upstream at 13": () => oldMigrate(upstream13),
    "upstream that ran its own 014": () => oldMigrate({ ...upstream13, [THEIRS]: theirsSql }),
    "first token branch, 011-015 other files": () => oldMigrate(oldFork),
    "fork at 018": () => oldMigrate(upTo(18)),
    "fork at 019": () => oldMigrate(upTo(19)),
    "first token branch, then 018": async () => {
      await oldMigrate(oldFork);
      await oldMigrate(upTo(18));
    },
    "first token branch, then 018 and 020": async () => {
      await oldMigrate(oldFork);
      await oldMigrate(upTo(18));
      await oldMigrate(upTo(20));
    },
    "fork at 020": () => oldMigrate(upTo(20)),
  };
  for (const [label, build] of Object.entries(states)) {
    await freshDb();
    await build();
    const old = label === "empty" ? null : (await db.query("SELECT applied_at FROM schema_migrations WHERE id = 1")).rows[0].applied_at;
    if (label === "fork at 020") {
      await db.query("INSERT INTO agencies (suffix, name) VALUES ('a', 'A')");
      await db.query("INSERT INTO api_tokens (id, name, token_hash, token_prefix, can_create_groups) VALUES ('t', 't', 'h', 'p', true)");
    }
    const ids = label === "fork at 020" ? (await db.query("SELECT id FROM agencies")).rows : null;

    await db.migrate();
    assert.deepStrictEqual((await recorded()).map((r) => r.name), listOrder, `${label}: every file recorded, in list order`);
    if (label !== "upstream that ran its own 014") assert.strictEqual(await schema(), want, `${label}: same schema as a new install`);
    if (old) {
      const kept = (await db.query("SELECT applied_at FROM schema_migration_files WHERE name = '001_init.sql'")).rows[0].applied_at;
      assert.strictEqual(+kept, +old, `${label}: 001 keeps its date`);
    }
    if (ids) {
      assert.deepStrictEqual((await db.query("SELECT id FROM agencies")).rows, ids, "agency ids unchanged");
      assert.strictEqual((await db.query("SELECT can_create_groups AS g FROM api_tokens")).rows[0].g, true, "tokens unchanged");
    }

    // Upstream ships a 014: it runs though 14 is recorded, last, and once.
    const before = label === "upstream that ran its own 014" ? 1 : 0;
    await db.migrate({ dir: withTheirs });
    await db.migrate({ dir: withTheirs });
    const rows = await recorded();
    assert.deepStrictEqual(rows.at(-1), { name: THEIRS, seq: listOrder.length + 1 }, `${label}: recorded last`);
    assert.strictEqual((await db.query("SELECT 1 FROM upstream_thing")).rows.length, before + 1, `${label}: ran once`);
  }

  // A later file that reuses an early number still runs during the conversion.
  await freshDb();
  await oldMigrate(upTo(20));
  await db.migrate({ dir: dirWith({ "005_other.sql": "CREATE TABLE other_five (id INT);" }) });
  assert.ok((await db.query("SELECT to_regclass('other_five') AS t")).rows[0].t, "005_other ran though 5 was recorded");
  assert.strictEqual((await recorded()).at(-1).name, "005_other.sql");

  // Worker first: it must not create the table, and waits for every file.
  await freshDb();
  await oldMigrate(upstream13);
  await assert.rejects(db.waitForSchema({ timeoutMs: 100 }), /Timed out waiting for migrations: 001_init/);
  assert.strictEqual((await db.query("SELECT to_regclass('schema_migration_files') AS t")).rows[0].t, null);
  const waiting = db.waitForSchema({ timeoutMs: 20000 });
  await db.migrate();
  assert.strictEqual(await waiting, true);
  assert.strictEqual((await db.query("SELECT 1 FROM schema_migrations WHERE id = 20")).rows.length, 1, "numbers kept for a rollback");
  await assert.rejects(db.waitForSchema({ timeoutMs: 100, dir: withTheirs }), /014_upstream_thing/, "a recorded 14 and a higher 20 don't count");

  // Two processes at once: a migration that can't run twice runs once.
  await freshDb();
  const once = dirWith({ "021_once.sql": "CREATE TABLE only_once (id INT); SELECT pg_sleep(0.3);" });
  await Promise.all([db.migrate({ dir: once }), db.migrate({ dir: once }), db.migrate({ dir: once })]);
  assert.strictEqual((await recorded()).length, listOrder.length + 1);

  // A failing file changes and records nothing, is named, and is retried.
  const broken = dirWith({ "021_once.sql": "SELECT 1", "022_bad.sql": "CREATE TABLE half (id INT); SELECT nope;", "023_after.sql": "SELECT 1" });
  await assert.rejects(db.migrate({ dir: broken }), /migration 022_bad\.sql: .*nope/);
  assert.strictEqual((await db.query("SELECT to_regclass('half') AS t")).rows[0].t, null);
  assert.strictEqual((await recorded()).at(-1).name, "021_once.sql", "nothing after the failure ran");
  fs.writeFileSync(path.join(broken, "022_bad.sql"), "CREATE TABLE half (id INT);");
  await db.migrate({ dir: broken });
  assert.deepStrictEqual((await recorded()).slice(-2).map((r) => r.name), ["022_bad.sql", "023_after.sql"]);
}

run()
  .then(() => { console.log = realLog; console.log("migrationTracking.pg: ok"); })
  .catch((e) => { console.log = realLog; console.error(e); process.exitCode = 1; })
  .finally(async () => {
    await db.end().catch(() => {});
    for (const n of created) await admin(`DROP DATABASE IF EXISTS ${n} WITH (FORCE)`).catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
    process.exit(process.exitCode || 0);
  });
