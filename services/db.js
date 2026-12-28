const { Pool } = require("pg");
const fs = require("fs");
const path = require("path");

const ROLE = String(process.env.PROCESS_ROLE || "web").trim().toLowerCase();
const MAX = ROLE === "worker" ? 8 : 10;
const STATEMENT_TIMEOUT_MS = ROLE === "worker" ? 0 : 15000;

let pool = null;

function databaseUrl() {
  return String(process.env.DATABASE_URL || "").trim();
}

function isConfigured() {
  return !!databaseUrl();
}

function getPool() {
  if (pool) return pool;
  const connectionString = databaseUrl();
  if (!connectionString) {
    throw new Error("DATABASE_URL is not set");
  }
  pool = new Pool({
    connectionString,
    max: MAX,
    idleTimeoutMillis: 30000,
  });
  pool.on("error", (err) => {
    console.error("[db] pool error:", err?.message || err);
    // Idle clients die when Postgres is restarted (SIGTERM / docker stop).
    // Drop the pool so the next query opens a fresh connection instead of
    // hammering a set of already-terminated sockets.
    if (pool) {
      const dying = pool;
      pool = null;
      dying.end().catch(() => {});
    }
  });
  return pool;
}

async function connectWithRetry(maxMs = 60000) {
  const started = Date.now();
  let last = null;
  while (Date.now() - started < maxMs) {
    try {
      const p = getPool();
      await p.query("SELECT 1");
      if (STATEMENT_TIMEOUT_MS > 0) {
        await p.query(`SET statement_timeout = ${STATEMENT_TIMEOUT_MS}`);
      }
      return p;
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  throw last || new Error("Postgres connect timed out");
}

async function query(text, params) {
  return getPool().query(text, params);
}

async function withTransaction(fn) {
  const client = await getPool().connect();
  // Checked-out clients have no pool error listener. A backend error emitted
  // on the client (instead of, or in addition to, the query rejection) is an
  // uncaught 'error' event and exits the process.
  const onClientError = (err) => {
    console.error("[db] transaction client error:", err?.message || err);
  };
  if (typeof client.on === "function") client.on("error", onClientError);
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (e) {
    try {
      await client.query("ROLLBACK");
    } catch (_) {
      /* ignore */
    }
    throw e;
  } finally {
    if (typeof client.removeListener === "function") {
      client.removeListener("error", onClientError);
    }
    client.release();
  }
}

const MIGRATIONS_DIR = path.join(__dirname, "..", "db", "migrations");
const MIGRATION_LOCK = 738204;
// The files whose recorded number proves they ran. From 011 on, the fork and
// upstream used the same numbers for different files. Never add to this list: a
// later file must be judged by its name, even if it reuses one of these numbers.
const KNOWN_BY_NUMBER = [
  "001_init.sql",
  "002_authentik_pk_text.sql",
  "003_worker_heartbeat.sql",
  "004_directory_query_indexes.sql",
  "005_backfill_custom_attribute_columns.sql",
  "006_agency_auto_approve_requests.sql",
  "007_portal_jobs.sql",
  "008_enrollment_app_passwords.sql",
  "009_user_last_login.sql",
  "010_user_portal_status.sql",
];

/**
 * Migration files in the order they run: db/migrations/order.txt, then any file
 * missing from it (a test catches that before release; running it late is
 * better than skipping it).
 */
function migrationFiles(dir = MIGRATIONS_DIR) {
  const onDisk = fs.readdirSync(dir).filter((f) => /^\d+_.*\.sql$/i.test(f)).sort();
  const listed = fs
    .readFileSync(path.join(dir, "order.txt"), "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
  const missing = listed.filter((f) => !onDisk.includes(f));
  if (missing.length) throw new Error(`db/migrations/order.txt lists files that don't exist: ${missing.join(", ")}`);
  if (new Set(listed).size !== listed.length) throw new Error("db/migrations/order.txt lists a file twice");
  const unlisted = onDisk.filter((f) => !listed.includes(f));
  if (unlisted.length) {
    console.warn(`[db] migrations not in db/migrations/order.txt, running them last: ${unlisted.join(", ")}`);
  }
  return [...listed, ...unlisted].map((f) => ({ id: parseInt(f, 10), file: f, full: path.join(dir, f) }));
}

async function inTransaction(client, fn) {
  await client.query("BEGIN");
  try {
    await fn();
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  }
}

function recordMigration(client, file, appliedAt = null) {
  return client.query(
    `INSERT INTO schema_migration_files (name, seq, applied_at)
     SELECT $1, COALESCE(MAX(seq), 0) + 1, COALESCE($2::timestamptz, now()) FROM schema_migration_files`,
    [file, appliedAt]
  );
}

/**
 * Create the by-name record. A database from before it existed only knows
 * numbers. Files not in KNOWN_BY_NUMBER (011-020 are safe to repeat) run once
 * more, because their numbers don't say which file ran. Table and conversion are one
 * transaction: an empty table left by a crash would hide the need to convert.
 */
async function ensureMigrationTables(client) {
  await inTransaction(client, async () => {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        id INT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    const t = await client.query("SELECT to_regclass('schema_migration_files') AS t");
    if (t.rows[0].t) return;
    await client.query(`
      CREATE TABLE schema_migration_files (
        name TEXT PRIMARY KEY,
        seq INT NOT NULL UNIQUE,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    const r = await client.query("SELECT id, applied_at FROM schema_migrations");
    const appliedAt = new Map(r.rows.map((row) => [Number(row.id), row.applied_at]));
    for (const file of KNOWN_BY_NUMBER) {
      const id = parseInt(file, 10);
      if (appliedAt.has(id)) await recordMigration(client, file, appliedAt.get(id));
    }
  });
}

/** `dir` is for tests. */
async function migrate({ dir } = {}) {
  const p = await connectWithRetry();
  const files = migrationFiles(dir);
  // One client for everything: the lock belongs to its session.
  const client = await p.connect();
  const onClientError = (err) => console.error("[db] migration client error:", err?.message || err);
  client.on("error", onClientError);
  try {
    await client.query("SET statement_timeout = 0");
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK]);
    await ensureMigrationTables(client);
    const r = await client.query("SELECT name FROM schema_migration_files");
    const have = new Set(r.rows.map((row) => row.name));
    for (const m of files) {
      if (have.has(m.file)) continue;
      const sql = fs.readFileSync(m.full, "utf8");
      try {
        await inTransaction(client, async () => {
          await client.query(sql);
          await recordMigration(client, m.file);
          // Versions from before the by-name record read this one.
          await client.query("INSERT INTO schema_migrations (id) VALUES ($1) ON CONFLICT (id) DO NOTHING", [m.id]);
        });
      } catch (e) {
        e.message = `migration ${m.file}: ${e.message}`;
        throw e;
      }
      console.log(`[db] applied migration ${m.file}`);
    }
  } finally {
    // Close the connection: that drops the lock and the timeout setting.
    client.release(true);
  }
}

/**
 * Wait until every migration file is recorded. Never creates the table: only
 * migrate() may, or it would skip the conversion.
 */
async function waitForSchema({ timeoutMs = 120000, dir } = {}) {
  const want = migrationFiles(dir).map((m) => m.file);
  const started = Date.now();
  let missing = want;
  while (Date.now() - started < timeoutMs) {
    try {
      const r = await query("SELECT name FROM schema_migration_files");
      const have = new Set(r.rows.map((row) => row.name));
      missing = want.filter((f) => !have.has(f));
      if (!missing.length) return true;
    } catch (_) {
      /* the web process hasn't created the table yet */
    }
    await new Promise((res) => setTimeout(res, 1500));
  }
  throw new Error(`Timed out waiting for migrations: ${missing.join(", ")}`);
}

async function end() {
  if (pool) {
    const p = pool;
    pool = null;
    await p.end();
  }
}

module.exports = {
  getPool,
  connectWithRetry,
  query,
  withTransaction,
  migrate,
  waitForSchema,
  migrationFiles,
  end,
  ROLE,
  isConfigured,
  databaseUrl,
};
