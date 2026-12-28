// schema_migrations is keyed by number, so a second file with a number a
// database has already recorded is skipped there without a word. That left
// agencies.id missing and every agency save failing. Merging upstream is where
// it happens: renumber the fork's file, or repeat the skipped one like 018/019.
const assert = require("assert");
const fs = require("fs");
const path = require("path");

const dir = path.join(__dirname, "..", "db", "migrations");
const read = (f) => fs.readFileSync(path.join(dir, f), "utf8").replace(/\r\n/g, "\n");
const byNumber = new Map();
for (const f of fs.readdirSync(dir).filter((x) => /^\d+_.*\.sql$/i.test(x))) {
  const n = parseInt(f, 10);
  byNumber.set(n, [...(byNumber.get(n) || []), f]);
}

const clashes = [...byNumber].filter(([, files]) => files.length > 1).map(([n]) => n);
assert.deepStrictEqual(clashes, [14], "two migrations share a number; databases that recorded it skip the new one");

// 14 is deliberate. 014_api_tokens was 013, which upstream databases have
// recorded for 013_agency_id; at 14 it still runs there, before 015 needs it.
// Databases that recorded 14 already have the table.
assert.deepStrictEqual(byNumber.get(14), ["014_api_tokens.sql", "014_users_lookup_idx.sql"]);

// 13: 019 repeats the file fork databases skipped, statement for statement.
const statements = (sql) => sql.replace(/^--.*$/gm, "").split(";").map((s) => s.trim()).filter(Boolean);
assert.deepStrictEqual(statements(read("019_reapply_upstream_013.sql")), statements(read("013_agency_id.sql")));

console.log("migrationNumbers.test.js: ok");
