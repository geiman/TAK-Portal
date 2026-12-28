const assert = require("assert");
const path = require("path");
const store = require("../services/agencies.service");
const accessSvc = require("../services/access.service");

// Stub storage and access before loading the router.
const agencies = [{ suffix: "aaa", name: "A" }, { suffix: "bbb", name: "B" }];
store.load = () => agencies;
store.save = () => assert.fail("must not save for a forbidden agency");
accessSvc.isSuffixAllowed = (u, sfx) => u.allowed.includes(sfx);

const router = require(path.join(__dirname, "..", "routes", "agencies.routes.js"));
const paramFn = router.params.index[0];

function run(user, value) {
  let out = { next: false };
  const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; } };
  paramFn({ authentikUser: user }, res, () => { out.next = true; }, value);
  return out;
}

const admin = { allowed: ["aaa"] };
assert.strictEqual(run(admin, "1").status, 403, "other agency must be forbidden");
assert.strictEqual(run(admin, "0").next, true, "own agency allowed");
assert.strictEqual(run(admin, "99").next, true, "unknown index falls through to handler 404");

// PUT /:index and POST / check the requested suffix in the body. An
// All-agencies admin may use a new one: they get past the check to the 400 for
// the incomplete body.
async function send(method, routePath, user, body, file) {
  const layer = router.stack.find((l) => l.route?.path === routePath && l.route.methods[method]);
  assert.ok(layer, `missing ${method} ${routePath}`);
  const out = {};
  const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; } };
  await layer.route.stack.at(-1).handle({ authentikUser: user, params: { index: "0" }, body, file, headers: {} }, res);
  return out;
}
(async () => {
  const all = { allowed: ["aaa", "bbb"], groups: [accessSvc.ALL_AGENCIES_ADMIN_GROUP_NAME] };
  for (const [method, route] of [["post", "/"], ["put", "/:index"]]) {
    assert.strictEqual((await send(method, route, admin, { suffix: "new" })).status, 403, `${method}: scoped admin, new suffix`);
    assert.strictEqual((await send(method, route, admin, { suffix: "bbb" })).status, 403, `${method}: scoped admin, other agency`);
    const r = await send(method, route, all, { suffix: "new" });
    assert.strictEqual(r.status, 400, `${method}: All-agencies admin, new suffix: ${JSON.stringify(r)}`);
  }
  // CSV import: the row reuses agency A's name, so past the access check it is
  // skipped as a duplicate and nothing is written.
  const { getAgencyTypeOptions } = require("../services/agencyTypes.service");
  const csv = [
    "Agency Full Name,Agency Abbreviation,Username Suffix,State,County,County Abbreviation,Agency Type,Agency Color",
    `A,NEW,new,TN,Riverbend,RBD,${getAgencyTypeOptions()[0]},Blue`,
  ].join("\n");
  const file = { buffer: Buffer.from(csv), originalname: "a.csv" };
  const scoped = (await send("post", "/import-csv", admin, {}, file)).body;
  assert.match(JSON.stringify(scoped.failed), /do not have access to create agency suffix/, JSON.stringify(scoped));
  const imported = (await send("post", "/import-csv", all, {}, file)).body;
  assert.deepStrictEqual(imported.failed, [], JSON.stringify(imported));
  assert.strictEqual(imported.skipped[0].reason, "Agency name already exists");
  console.log("ok");
})().catch((e) => { console.error(e); process.exit(1); });
