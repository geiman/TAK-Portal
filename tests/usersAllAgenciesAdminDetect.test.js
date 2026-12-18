"use strict";

// The Users page must recognise a user who is already an All-agencies admin, or reopening
// them shows plain Agency Admin scope and Apply can swap the all-agencies group for explicit
// agencies. /agency-admin-group-ids only returns per-agency groups, so the page also asks
// /all-agencies-admin-group-id for the all-agencies group's id.

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const usersRouter = require("../routes/users.routes");
const accessSvc = require("../services/access.service");
const directoryRepo = require("../services/directoryRepo.service");

function handler(router, method, routePath) {
  const layer = (router.stack || []).find(
    (l) => l.route && l.route.path === routePath && l.route.methods && l.route.methods[method]
  );
  assert.ok(layer, `missing ${method.toUpperCase()} ${routePath}`);
  const stack = layer.route.stack;
  return stack[stack.length - 1].handle;
}

async function get(routePath) {
  const res = {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(b) { this.body = b; return this; },
  };
  await handler(usersRouter, "get", routePath)({ authentikUser: { username: "root", isGlobalAdmin: true }, query: {} }, res);
  return res;
}

const src = fs.readFileSync(path.join(__dirname, "..", "views", "users.ejs"), "utf8").replace(/\r\n/g, "\n");
function fnSource(name) {
  const re = new RegExp(`\\n((?:async )?function ${name}\\([^)]*\\) ?\\{[\\s\\S]*?\\n\\})\\n`);
  const m = src.match(re);
  assert.ok(m, `users.ejs defines ${name}`);
  return m[1];
}
function constSource(name) {
  const m = src.match(new RegExp(`\\nconst ${name} = [^\\n]*\\n`));
  assert.ok(m, `users.ejs defines ${name}`);
  return m[0];
}

(async () => {
  // ---- server: the endpoint returns the group's id, or null when it doesn't exist ----
  let rows = [{ pk: "77", name: accessSvc.ALL_AGENCIES_ADMIN_GROUP_NAME }];
  directoryRepo.getGroupsByNames = async (names) => {
    assert.deepStrictEqual(names, [accessSvc.ALL_AGENCIES_ADMIN_GROUP_NAME]);
    return rows;
  };
  let res = await get("/all-agencies-admin-group-id");
  assert.strictEqual(res.statusCode, 200);
  assert.deepStrictEqual(res.body, { pk: "77" });
  rows = [{ pk: "77", name: accessSvc.ALL_AGENCIES_ADMIN_GROUP_NAME, pending_delete: true }];
  res = await get("/all-agencies-admin-group-id");
  assert.deepStrictEqual(res.body, { pk: null }, "a group being deleted does not count");
  rows = [];
  res = await get("/all-agencies-admin-group-id");
  assert.deepStrictEqual(res.body, { pk: null });

  // ---- page: its own lookup, retried after a failure; role changes blocked until it answers ----
  const urls = [];
  let allAnswer = { ok: true, body: { pk: "77" } };
  const ctx = {
    console: { error() {} },
    String,
    Array,
    Map,
    Set,
    Object,
    encodeURIComponent,
    allGroupsIncludingHiddenCache: null,
    allAgenciesCache: [],
    agencyAdminGroupIdIndexByAbbr: null,
    allAgenciesAdminGroupPk: null,
    allAgenciesAdminLookupOk: false,
    fetch: async (url) => {
      urls.push(url);
      if (url.startsWith("/api/users/all-agencies-admin-group-id")) {
        const a = allAnswer;
        return { ok: a.ok, status: a.ok ? 200 : 500, json: async () => a.body };
      }
      return { ok: true, json: async () => ({ PSP: ["10"] }) };
    },
  };
  vm.createContext(ctx);
  vm.runInContext(
    [
      constSource("ALL_AGENCIES_ADMIN_GROUP_NAME").replace(/^\nconst /, "var "),
      constSource("ALL_AGENCIES_ADMIN_GROUP_NAME_LOWER").replace(/^\nconst /, "var "),
      fnSource("userHasAllAgenciesAdminGroup"),
      fnSource("fetchAllGroupsIncludingHidden"),
      fnSource("ensureAllAgenciesAdminGroupPk"),
      fnSource("ensureAgencyAdminGroupIdIndex"),
    ].join("\n"),
    ctx
  );

  // No agencies: the per-agency endpoint (which refuses an empty list) is not called.
  assert.strictEqual((await ctx.fetchAllGroupsIncludingHidden()).length, 0);
  assert.deepStrictEqual(urls, []);

  // Lookup fails: id unknown, not cached as "absent", retried next time.
  allAnswer = { ok: false, body: { error: "down" } };
  assert.strictEqual(await ctx.ensureAllAgenciesAdminGroupPk(), null);
  assert.strictEqual(ctx.allAgenciesAdminLookupOk, false);
  allAnswer = { ok: true, body: { pk: "77" } };
  assert.strictEqual(await ctx.ensureAllAgenciesAdminGroupPk(), "77");
  assert.strictEqual(ctx.allAgenciesAdminLookupOk, true);
  assert.strictEqual(urls.filter((u) => u.startsWith("/api/users/all-agencies")).length, 2);
  assert.strictEqual(ctx.userHasAllAgenciesAdminGroup({ groups: ["10", "77"] }), true);
  assert.strictEqual(ctx.userHasAllAgenciesAdminGroup({ groups: ["10"] }), false);

  // The per-agency index never treats the all-agencies group as an agency.
  ctx.allAgenciesCache = [{ groupPrefix: "PSP" }];
  ctx.allGroupsIncludingHiddenCache = [
    { pk: "10", name: "authentik-PSP-AgencyAdmin" },
    { pk: "77", name: "authentik-AllAgencies-AgencyAdmin" },
  ];
  const index = await ctx.ensureAgencyAdminGroupIdIndex();
  assert.ok(![...index.keys()].some((k) => /allagencies/i.test(k)), "all-agencies group is not an agency abbreviation");

  // Edit modal waits for the lookup; Apply refuses role changes while it hasn't answered.
  assert.match(src, /ensureAgencyAdminGroupIdIndex\(\),\s*ensureAllAgenciesAdminGroupPk\(\),/);
  assert.match(fnSource("applyPermissionsSelection"), /if \(!allAgenciesAdminLookupOk\) \{[\s\S]{0,200}return \{ ok: false \};/);

  console.log("usersAllAgenciesAdminDetect tests passed");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
