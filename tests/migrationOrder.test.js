// db/migrations/order.txt decides the order migrations run in, by file name.
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { migrationFiles } = require("../services/db");

const dir = path.join(__dirname, "..", "db", "migrations");
const read = (f) => fs.readFileSync(path.join(dir, f), "utf8").replace(/\r\n/g, "\n");
const listed = read("order.txt").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
const onDisk = fs.readdirSync(dir).filter((f) => /^\d+_.*\.sql$/i.test(f));

const unlisted = onDisk.filter((f) => !listed.includes(f));
assert.deepStrictEqual(
  unlisted, [],
  `Add to the BOTTOM of db/migrations/order.txt (even if the number is lower): ${unlisted.join(", ")}. ` +
    "From an upstream merge? Also check it against the fork's migrations and that it can run twice; see docs/internal/persistence-and-updates.md."
);
assert.deepStrictEqual(migrationFiles().map((m) => m.file), listed);

// Databases have already run these in this order.
assert.deepStrictEqual(listed.slice(0, 22), [
  "001_init.sql", "002_authentik_pk_text.sql", "003_worker_heartbeat.sql", "004_directory_query_indexes.sql",
  "005_backfill_custom_attribute_columns.sql", "006_agency_auto_approve_requests.sql", "007_portal_jobs.sql",
  "008_enrollment_app_passwords.sql", "009_user_last_login.sql", "010_user_portal_status.sql",
  "011_tak_portal_hidden.sql", "012_agency_hide_from_request_access.sql", "013_agency_id.sql",
  "014_api_tokens.sql", "014_users_lookup_idx.sql", "015_api_requests.sql", "016_api_token_permissions.sql",
  "017_api_request_error_detail.sql", "018_reapply_upstream_011_012.sql", "019_reapply_upstream_013.sql",
  "020_api_token_shared_groups.sql", "021_api_token_shared_group_writes.sql",
], "never reorder or remove entries");

// 019 repeats the file fork databases skipped, statement for statement.
const statements = (sql) => sql.replace(/^--.*$/gm, "").split(";").map((s) => s.trim()).filter(Boolean);
assert.deepStrictEqual(statements(read("019_reapply_upstream_013.sql")), statements(read("013_agency_id.sql")));

// The list wins over the number; a file not on it runs last with a warning.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tak-order-"));
const warn = console.warn;
try {
  const order = (text) => fs.writeFileSync(path.join(tmp, "order.txt"), text);
  for (const f of ["001_a.sql", "002_mine.sql", "002_theirs.sql", "001_forgotten.sql"]) fs.writeFileSync(path.join(tmp, f), "SELECT 1");
  const warnings = [];
  console.warn = (m) => warnings.push(m);
  order("# comment\r\n001_a.sql\r\n\r\n002_theirs.sql\r\n002_mine.sql\r\n");
  assert.deepStrictEqual(migrationFiles(tmp).map((m) => m.file), ["001_a.sql", "002_theirs.sql", "002_mine.sql", "001_forgotten.sql"]);
  assert.match(warnings.join(), /not in db\/migrations\/order\.txt.*001_forgotten\.sql/);
  order("001_a.sql\n003_gone.sql\n");
  assert.throws(() => migrationFiles(tmp), /don't exist: 003_gone\.sql/);
  order("001_a.sql\n001_a.sql\n");
  assert.throws(() => migrationFiles(tmp), /twice/);
} finally {
  console.warn = warn;
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log("migrationOrder.test.js: ok");
