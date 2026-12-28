// A database that refuses an agency save must not stop the portal (unhandled
// rejection), and saveDurable must tell its caller.
const assert = require("assert");

process.env.DATABASE_URL = "postgres://unused";
const db = require("../services/db");
const store = require("../services/agencies.service");
const stats = require("../services/dashboardStatsCache.service");
stats.refreshAfterAgenciesChanged = () => {};

const unhandled = [];
process.on("unhandledRejection", (e) => unhandled.push(e));
const realError = console.error;

(async () => {
  let fail = true;
  let active = 0;
  let overlap = false;
  const written = [];
  db.withTransaction = async (fn) => {
    active += 1;
    if (active > 1) overlap = true;
    await new Promise((r) => setTimeout(r, 5));
    try {
      if (fail) throw new Error('column "id" of relation "agencies" does not exist');
      const rows = [];
      await fn({ query: async (sql, p) => { if (/INSERT INTO agencies/.test(sql)) rows.push(p[0]); return { rows: [] }; } });
      written.push(rows);
    } finally {
      active -= 1;
    }
  };

  const logged = [];
  console.error = (...a) => logged.push(a.join(" "));
  store.save([{ suffix: "a" }]);
  await new Promise((r) => setTimeout(r, 40));
  assert.deepStrictEqual(unhandled, [], "a failed save() is logged, not thrown at the process");
  assert.ok(logged.some((l) => /agencies persist failed/.test(l)));
  await assert.rejects(store.saveDurable([{ suffix: "a" }]), /column "id"/);
  console.error = realError;

  // A failure doesn't block later saves; overlapping ones run one at a time
  // and the last list wins.
  fail = false;
  store.save([{ suffix: "a" }]);
  const durable = store.saveDurable([{ suffix: "a" }, { suffix: "b" }]);
  store.save([{ suffix: "c" }]);
  await durable;
  assert.deepStrictEqual(written.at(-1), ["a", "b"], "saveDurable wrote its own list, not a later one");
  await store.saveDurable([{ suffix: "d" }]);
  assert.strictEqual(overlap, false);
  assert.deepStrictEqual(written, [["a"], ["a", "b"], ["c"], ["d"]], "in order, one at a time");
  console.log("agencySaveFailure.test.js: ok");
  process.exit(0);
})().catch((e) => {
  console.error = realError;
  console.error(e);
  process.exit(1);
});
