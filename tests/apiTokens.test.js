const assert = require("assert");
const http = require("http");
const express = require("express");

const db = require("../services/db");
const agenciesStore = require("../services/agencies.service");
const usersSvc = require("../services/users.service");
const mutualAid = require("../services/mutualAid.service");
const auditSvc = require("../services/auditLog.service");
const apiTokens = require("../services/apiTokens.service");

const AGENCIES = [
  { name: "Riverbend County Sheriff's Office", suffix: "rcso", groupPrefix: "RCSO", countyAbbrev: "RBD", state: "TN" },
  { name: "Metro Valley Emergency Management", suffix: "mvem", groupPrefix: "MVEM", countyAbbrev: "MVL", state: "TN" },
];

const TEMPLATES = {
  rcso: [
    { name: "Patrol", role: "Team Member", groups: ["RCSO - Patrol"], isDefault: true, agencySuffix: "rcso" },
    { name: "Command", role: "HQ", groups: ["RCSO - Command"], isDefault: false, agencySuffix: "rcso" },
  ],
  mvem: [
    { name: "EM", role: "Team Member", groups: ["MVEM"], isDefault: false, agencySuffix: "mvem" },
    { name: "EOC", role: "HQ", groups: ["MVEM - EOC"], isDefault: false, agencySuffix: "mvem" },
  ],
};

function row(overrides = {}) {
  return {
    id: "abcdef123456",
    name: "Test token",
    token_prefix: "tpk_abcdef123456_xxxx",
    all_agencies: false,
    agency_suffixes: ["rcso"],
    can_create_agencies: false,
    can_create_mutual_aid: false,
    created_by: "matt",
    created_at: new Date().toISOString(),
    expires_at: null,
    last_used_at: null,
    revoked_at: null,
    ...overrides,
  };
}

async function request(server, method, path, { token, body } = {}) {
  const { port } = server.address();
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  // A forged identity header must be ignored on /api/v1.
  headers["X-Authentik-Username"] = "akadmin";
  headers["X-Authentik-Groups"] = "authentik Admins";
  const r = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, body: await r.json().catch(() => null) };
}

(async () => {
  agenciesStore.load = () => AGENCIES.map((a) => ({ ...a }));
  usersSvc.getTemplatesForAgency = (sfx) => TEMPLATES[String(sfx).toLowerCase()] || [];
  db.query = async () => ({ rows: [], rowCount: 0 });
  const audits = [];
  auditSvc.logEvent = (e) => audits.push(e);
  auditSvc.logEventDurable = async (e, client) => audits.push({ ...e, durable: true, inTx: !!client?.tx });

  // --- createUser validate-only mode runs the real checks and writes nothing ---
  {
    const directoryRepo = require("../services/directoryRepo.service");
    const templatesStore = require("../services/templates.service");
    const saved = {
      userExists: directoryRepo.userExists,
      findUsernameByEmail: directoryRepo.findUsernameByEmail,
      getGroupsByNames: directoryRepo.getGroupsByNames,
      getGroupsByPks: directoryRepo.getGroupsByPks,
      tplLoad: templatesStore.load,
      withTransaction: db.withTransaction,
    };
    templatesStore.load = () => TEMPLATES.rcso;
    directoryRepo.userExists = async (u) => u === "taken.rcso" || u === "takenrcso";
    directoryRepo.findUsernameByEmail = async (e) => (String(e).toLowerCase() === "used@x.org" ? "someone" : null);
    directoryRepo.getGroupsByNames = async (names) =>
      names.filter((n) => n === "RCSO - Patrol").map((n) => ({ pk: "g1", name: n }));
    directoryRepo.getGroupsByPks = async () => [];
    let wrote = false;
    db.withTransaction = async () => {
      wrote = true;
      throw new Error("should not write");
    };

    const base = { badge: "1001", agencySuffix: "rcso", firstName: "John", lastName: "Doe", templateIndex: "Patrol" };
    const dry = await usersSvc.createUser({ ...base, email: "john@x.org" }, { dryRun: true });
    assert.strictEqual(dry.dryRun, true);
    assert.deepStrictEqual(dry.preview.groups, ["RCSO - Patrol"]);
    assert.strictEqual(dry.preview.template, "Patrol");
    assert.deepStrictEqual(dry.warnings, []);
    const noContact = await usersSvc.createUser(base, { dryRun: true });
    assert.match(noContact.warnings.join(" "), /No email and no password/);
    await assert.rejects(usersSvc.createUser({ ...base, email: "USED@x.org" }, { dryRun: true }), /already exists/);
    await assert.rejects(usersSvc.createUser({ ...base, firstName: "" }, { dryRun: true }), /First name required/);
    await assert.rejects(usersSvc.createUser({ ...base, templateIndex: "Nope" }, { dryRun: true }), /not found/);
    await assert.rejects(usersSvc.createUser({ ...base, agencySuffix: "zzz" }, { dryRun: true }), /Invalid agency/);
    assert.strictEqual(wrote, false);

    directoryRepo.userExists = saved.userExists;
    directoryRepo.findUsernameByEmail = saved.findUsernameByEmail;
    directoryRepo.getGroupsByNames = saved.getGroupsByNames;
    directoryRepo.getGroupsByPks = saved.getGroupsByPks;
    templatesStore.load = saved.tplLoad;
    db.withTransaction = saved.withTransaction;
  }

  // --- token format / hashing ---
  const gen = apiTokens.generateToken();
  assert.ok(gen.token.startsWith("tpk_" + gen.id + "_"));
  assert.ok(apiTokens.looksLikeToken(gen.token));
  assert.ok(!apiTokens.looksLikeToken("tpk_short"));
  assert.ok(!apiTokens.looksLikeToken("Bearer " + gen.token));
  assert.strictEqual(apiTokens.hashToken(gen.token).length, 64);
  assert.notStrictEqual(apiTokens.hashToken(gen.token), gen.token);
  assert.ok(gen.tokenPrefix.length < gen.token.length - 30);
  assert.strictEqual(apiTokens.extractToken({ headers: { authorization: `Bearer ${gen.token}` } }), gen.token);
  assert.strictEqual(apiTokens.extractToken({ headers: { "x-api-key": gen.token } }), gen.token);
  assert.strictEqual(apiTokens.extractToken({ headers: {} }), "");

  // --- create input validation ---
  assert.throws(() => apiTokens.normalizeCreateInput({}), /name is required/i);
  assert.throws(() => apiTokens.normalizeCreateInput({ name: "x" }), /at least one agency/i);
  assert.throws(() => apiTokens.normalizeCreateInput({ name: "x", agencySuffixes: ["nope"] }), /Unknown agency/);
  assert.throws(
    () => apiTokens.normalizeCreateInput({ name: "x", agencySuffixes: ["rcso"], canCreateAgencies: true }),
    /Only an All agencies token/
  );
  assert.throws(() => apiTokens.normalizeCreateInput({ name: "x", allAgencies: true, expiresInDays: 0 }), /Expiration/);
  const ok = apiTokens.normalizeCreateInput({ name: " Mac ", agencySuffixes: ["RCSO", "rcso"], expiresInDays: "90" });
  assert.strictEqual(ok.name, "Mac");
  assert.deepStrictEqual(ok.agencySuffixes, ["rcso"]);
  assert.ok(ok.expiresAt && new Date(ok.expiresAt) > new Date());
  assert.strictEqual(apiTokens.normalizeCreateInput({ name: "x", allAgencies: true, expiresInDays: "" }).expiresAt, null);
  // Flags take only real booleans; the string "false" must not read as true.
  for (const k of ["allAgencies", "canCreateGroups", "canCreateTemplates", "canAssignGroups", "canCreateMutualAid"]) {
    for (const v of ["false", "true", 1, "yes"]) {
      assert.throws(() => apiTokens.normalizeCreateInput({ name: "x", allAgencies: true, [k]: v }), /must be true or false/, `${k}=${v}`);
    }
  }
  const fresh = apiTokens.normalizeCreateInput({ name: "x", allAgencies: true });
  for (const k of Object.keys(apiTokens.PERMISSION_FLAGS)) assert.strictEqual(fresh[k], false, `${k} defaults to false`);
  assert.throws(
    () => apiTokens.normalizeCreateInput({ name: "x", allAgencies: true, canSetDefaultTemplate: true }),
    /needs Can create templates/
  );
  assert.throws(
    () => apiTokens.normalizeCreateInput({ name: "x", allAgencies: true, canUseSharedGroups: true }),
    /needs Can create templates/
  );
  assert.strictEqual(apiTokens.rowToPublic(row({ can_use_shared_groups: true })).canUseSharedGroups, true);
  assert.throws(
    () => apiTokens.normalizeCreateInput({ name: "x", allAgencies: true, canAssignSharedGroups: true }),
    /needs Can add users to groups in bulk/
  );
  const sharedPerms = apiTokens.rowToPublic(row({ can_create_shared_groups: true, can_assign_shared_groups: true }));
  assert.ok(sharedPerms.canCreateSharedGroups && sharedPerms.canAssignSharedGroups);
  const withPerms = apiTokens.normalizeCreateInput({
    name: "x", agencySuffixes: ["rcso"], canCreateGroups: true, canCreateTemplates: true, canSetDefaultTemplate: true, canAssignGroups: true,
  });
  assert.ok(withPerms.canCreateGroups && withPerms.canCreateTemplates && withPerms.canSetDefaultTemplate && withPerms.canAssignGroups);
  const pub = apiTokens.rowToPublic(row({ can_create_groups: true }));
  assert.strictEqual(pub.canCreateGroups, true);
  assert.strictEqual(pub.canAssignGroups, false);

  // --- token identity: agency admin only for its scope, never global ---
  const scoped = apiTokens.buildAuthUserForToken(row());
  assert.strictEqual(scoped.isGlobalAdmin, false);
  assert.strictEqual(scoped.isAgencyAdmin, true);
  assert.deepStrictEqual(scoped.allowedAgencySuffixes, ["rcso"]);
  const all = apiTokens.buildAuthUserForToken(row({ all_agencies: true, agency_suffixes: [] }));
  assert.strictEqual(all.isGlobalAdmin, false);
  assert.deepStrictEqual(all.allowedAgencySuffixes.sort(), ["mvem", "rcso"]);

  // Scope comes from the row even when another agency's manual adminGroups
  // lists one of this token's synthetic admin group names.
  {
    const accessSvc = require("../services/access.service");
    const savedLoad = agenciesStore.load;
    const rcsoAdminNames = accessSvc.getAllAgencyAdminGroupNames(AGENCIES[0]);
    const withCollision = [AGENCIES[0], { ...AGENCIES[1], adminGroups: [rcsoAdminNames[0]] }];
    agenciesStore.load = () => withCollision.map((a) => ({ ...a }));
    const t = apiTokens.buildAuthUserForToken(row(), withCollision);
    assert.ok(accessSvc.getAllowedAgencySuffixesForGroups(t.groups).includes("mvem"), "collision is real");
    assert.deepStrictEqual(t.allowedAgencySuffixes, ["rcso"]);
    assert.deepStrictEqual(accessSvc.getAgencyAccess(t).allowedAgencySuffixes, ["rcso"]);
    assert.strictEqual(accessSvc.isSuffixAllowed(t, "mvem"), false);
    assert.strictEqual(accessSvc.isSuffixAllowed(t, "rcso"), true);
    // A row naming a deleted agency gets nothing for it.
    assert.deepStrictEqual(apiTokens.tokenAgencySuffixes(row({ agency_suffixes: ["gone"] }), withCollision), []);
    agenciesStore.load = savedLoad;
  }

  // Findings only for well-formed tokens.
  let queried = 0;
  db.query = async () => {
    queried += 1;
    return { rows: [] };
  };
  assert.strictEqual(await apiTokens.findActiveToken("garbage"), null);
  assert.strictEqual(queried, 0);
  db.query = async () => ({ rows: [], rowCount: 0 });

  // --- HTTP: /api/v1 behind the token middleware ---
  let activeRow = row();
  apiTokens.findActiveToken = async (t) => (t === gen.token ? activeRow : null);
  apiTokens.touchToken = async () => {};

  const created = [];
  usersSvc.createUser = async (payload, opts) => {
    if (!payload.firstName) throw new Error("First name required");
    const username = `${String(payload.badge).toLowerCase()}${payload.agencySuffix}`;
    const preview = {
      username,
      name: `${payload.lastName}, ${payload.firstName}`,
      email: payload.email || null,
      agencySuffix: payload.agencySuffix,
      template: payload.templateIndex,
      groups: [],
    };
    const effect = {
      username,
      email: payload.email || null,
      name: preview.name,
      attributes: { agency: payload.agencySuffix, created_template: payload.templateIndex, radio_callsign: payload.radioCallsign || undefined },
      groupIds: [],
    };
    if (opts.dryRun) return { dryRun: true, preview, effect, warnings: [] };
    created.push({ payload, opts });
    const user = { pk: "1", id: "1", username, email: payload.email, name: preview.name };
    // Like the real createUser: the token API's audit runs inside the create.
    if (opts.auditInTx) await opts.auditInTx({ user, groups: [] }, { tx: true });
    return { user, groups: [] };
  };

  const app = express();
  app.use(express.json());
  app.use("/api/v1", require("../services/apiTokenAuth.middleware"), require("../routes/apiV1.routes"));
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));

  try {
    let r = await request(server, "GET", "/api/v1/me");
    assert.strictEqual(r.status, 401, "no token, forged headers ignored");
    r = await request(server, "GET", "/api/v1/me", { token: apiTokens.generateToken().token });
    assert.strictEqual(r.status, 401, "unknown token");

    r = await request(server, "GET", "/api/v1/me", { token: gen.token });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(r.body.agencies.map((a) => a.suffix), ["rcso"]);
    // Nothing about who made the token or where it was used.
    for (const k of ["createdBy", "lastUsedIp", "lastUsedAt", "revokedBy", "tokenPrefix"]) {
      assert.ok(!(k in r.body.token), `/me leaks ${k}`);
    }
    assert.strictEqual(typeof r.body.token.permissions.canCreateGroups, "boolean");

    r = await request(server, "GET", "/api/v1/agencies", { token: gen.token });
    assert.deepStrictEqual(r.body.map((a) => a.suffix), ["rcso"]);
    assert.strictEqual(r.body[0].templates.length, 2);

    // In-memory request store; the real SQL is covered by apiRequests.pg.test.js.
    const apiRequests = require("../services/apiRequests.service");
    const store = new Map();
    let nextId = 0;
    const live = (row) => row && new Date(row.expires_at).getTime() > Date.now();
    apiRequests.createRequest = async ({ token, action, payload, plan, preview, agencySuffixes }) => {
      const id = String(++nextId).padStart(32, "0");
      const row = {
        id, token_id: token.id, token_name: token.name, action, payload, plan, preview,
        agency_suffixes: agencySuffixes, status: "pending", created_at: new Date().toISOString(), schema_version: 1,
        expires_at: new Date(Date.now() + 60000).toISOString(),
        plan_digest: apiRequests.planDigest({ action, tokenId: token.id, plan }),
      };
      store.set(id, row);
      return row;
    };
    apiRequests.getRequest = async (id) => store.get(String(id)) || null;
    apiRequests.claimForExecute = async (id, tokenId) => {
      const row = store.get(id);
      if (!row || row.token_id !== tokenId || row.status !== "approved" || !live(row)) return null;
      row.status = "executing";
      return { ...row };
    };
    apiRequests.finish = async (id, { ok, result, error, errorDetail }) => {
      const row = store.get(id);
      Object.assign(row, { status: ok ? "done" : "failed", result, error, error_detail: errorDetail });
      return row;
    };
    const approve = (id, by = "matt") => Object.assign(store.get(id), { status: "approved", decided_by: by });
    apiTokens.isTokenActive = async () => true;
    const markedFailed = new Set();
    apiRequests.heartbeat = async (id) => store.get(id)?.status === "executing" && !markedFailed.has(id);

    // Validate: default template, abbreviation lookup, scope, admin refusal, in-batch dupes,
    // no passwords, email required.
    r = await request(server, "POST", "/api/v1/users/validate", {
      token: gen.token,
      body: {
        users: [
          { badge: "1001", agency: "RCSO", firstName: "John", lastName: "Doe", email: "j@x.org", role: " medic " },
          { badge: "1002", agency: "mvem", firstName: "Jane", lastName: "Smith", email: "jane@x.org" },
          { badge: "1003", agency: "rcso", firstName: "Al", lastName: "Admin", permissions: "agency_admin", email: "al@x.org" },
          { badge: "1004", agency: "rcso", firstName: "Dup", lastName: "Email", email: "J@X.org" },
          { badge: "1001", agency: "rcso", firstName: "Dup", lastName: "User", email: "dup@x.org" },
          { badge: "1005", agency: "rcso", firstName: "Man", lastName: "Ual", template: "Manual Group Selection", email: "m@x.org" },
          { badge: "1006", agency: "rcso", firstName: "Pass", lastName: "Word", email: "p@x.org", password: "Known1!pass" },
          { badge: "1007", agency: "rcso", firstName: "No", lastName: "Email" },
          { badge: "1008", agency: "rcso", firstName: "Bad", lastName: "Role", email: "br@x.org", role: "Agency Admin" },
          { badge: "1009", agency: "rcso", firstName: "Zero", lastName: "Role", email: "zr@x.org", role: 0 },
        ],
      },
    });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.ok, true);
    assert.match(r.body.requestId, /^[0-9a-f]{32}$/);
    assert.strictEqual(r.body.status, "pending");
    const res = r.body.preview.results;
    assert.strictEqual(res[0].ok, true);
    assert.strictEqual(res[0].preview.template, "Patrol");
    // Out-of-scope agencies read as not found, so their names never leak.
    assert.match(res[1].error, /not found/);
    assert.match(res[2].error, /only creates regular users/);
    assert.match(res[3].error, /Same email as row 0/);
    assert.match(res[4].error, /Same username as row 0/);
    assert.match(res[5].error, /Manual group selection/);
    assert.match(res[6].error, /does not accept passwords/);
    assert.match(res[7].error, /Email is required/);
    assert.match(res[8].error, /Invalid role "Agency Admin"/);
    assert.match(res[9].error, /Invalid role "0"/);
    assert.strictEqual(created.length, 0, "validate writes nothing");
    const usersReq = r.body.requestId;
    assert.strictEqual(store.get(usersReq).payload.users.length, 1, "only passing rows are proposed");
    assert.ok(!JSON.stringify(store.get(usersReq).payload).includes("Known1!pass"));

    // Direct creation is gone.
    r = await request(server, "POST", "/api/v1/users", { token: gen.token, body: { badge: "2001" } });
    assert.strictEqual(r.status, 410);

    // Can't run before a person approves it.
    r = await request(server, "POST", `/api/v1/requests/${usersReq}/execute`, { token: gen.token });
    assert.strictEqual(r.status, 409);
    assert.strictEqual(r.body.status, "pending");
    assert.strictEqual(created.length, 0);

    // Another token can't see or run it.
    const other = apiTokens.generateToken();
    const prevFind = apiTokens.findActiveToken;
    apiTokens.findActiveToken = async (t) =>
      t === other.token ? row({ id: "ffffffffffff", name: "Other" }) : prevFind(t);
    approve(usersReq);
    r = await request(server, "GET", `/api/v1/requests/${usersReq}`, { token: other.token });
    assert.strictEqual(r.status, 404);
    r = await request(server, "POST", `/api/v1/requests/${usersReq}/execute`, { token: other.token });
    assert.strictEqual(r.status, 404);
    assert.strictEqual(created.length, 0);

    // Approved: runs once, forced to regular user, scoped assign list, audited as the token with the approver.
    r = await request(server, "GET", `/api/v1/requests/${usersReq}`, { token: gen.token });
    assert.strictEqual(r.body.status, "approved");
    assert.ok(!("payload" in r.body), "token view has no payload");
    r = await request(server, "POST", `/api/v1/requests/${usersReq}/execute`, { token: gen.token });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.status, "done");
    assert.strictEqual(r.body.result.ok, 1);
    assert.strictEqual(created.length, 1);
    assert.strictEqual(created[0].payload.permissions, "user");
    assert.strictEqual(created[0].payload.role, "Medic", "a known role is stored in its canonical form");
    assert.ok(!("password" in created[0].payload));
    assert.strictEqual(created[0].opts.allowAllAgencies, false);
    assert.deepStrictEqual(created[0].opts.allowedAgencySuffixesForAssign, ["rcso"]);
    assert.strictEqual(created[0].opts.creationMethod, "api");
    assert.deepStrictEqual(created[0].opts.expectedEffect, store.get(usersReq).plan.users[0], "write is bound to the approved effect");
    const audit = audits.find((a) => a.action === "CREATE_USER");
    assert.ok(audit && audit.actor.username === "api-token:abcdef123456");
    assert.ok(audit.durable && audit.inTx, "user audit written inside the create transaction");
    assert.strictEqual(audit.details.approved_by, "matt");
    assert.strictEqual(audit.details.api_request, usersReq);
    r = await request(server, "POST", `/api/v1/requests/${usersReq}/execute`, { token: gen.token });
    assert.strictEqual(r.status, 409, "runs only once");
    assert.strictEqual(created.length, 1);

    // Plan changed after approval (template now resolves to other groups): refused, nothing created.
    r = await request(server, "POST", "/api/v1/users/validate", {
      token: gen.token,
      body: { users: [{ badge: "3001", agency: "rcso", firstName: "Kim", lastName: "Lee", template: "command", email: "k@x.org" }] },
    });
    const changedReq = r.body.requestId;
    approve(changedReq);
    const realCreate = usersSvc.createUser;
    usersSvc.createUser = async (payload, opts) => {
      const out = await realCreate(payload, opts);
      if (opts.dryRun) out.effect.groupIds = ["g-admins"];
      return out;
    };
    r = await request(server, "POST", `/api/v1/requests/${changedReq}/execute`, { token: gen.token });
    assert.strictEqual(r.status, 409);
    assert.match(r.body.error, /changed since this request was approved/);
    assert.strictEqual(store.get(changedReq).status, "failed");
    assert.strictEqual(created.length, 1);
    usersSvc.createUser = realCreate;

    // Expired approval can't run.
    r = await request(server, "POST", "/api/v1/users/validate", {
      token: gen.token,
      body: { users: [{ badge: "4001", agency: "rcso", firstName: "Ex", lastName: "Pired", email: "e@x.org" }] },
    });
    const expiredReq = r.body.requestId;
    Object.assign(approve(expiredReq), { expires_at: new Date(Date.now() - 1000).toISOString() });
    r = await request(server, "POST", `/api/v1/requests/${expiredReq}/execute`, { token: gen.token });
    assert.strictEqual(r.status, 409);
    assert.strictEqual(r.body.status, "expired");

    // Revoked mid-batch: remaining rows don't run.
    r = await request(server, "POST", "/api/v1/users/validate", {
      token: gen.token,
      body: {
        users: [
          { badge: "5001", agency: "rcso", firstName: "A", lastName: "One", email: "a1@x.org" },
          { badge: "5002", agency: "rcso", firstName: "B", lastName: "Two", email: "b2@x.org" },
        ],
      },
    });
    const revokeReq = r.body.requestId;
    approve(revokeReq);
    let checks = 0;
    apiTokens.isTokenActive = async () => ++checks < 2;
    r = await request(server, "POST", `/api/v1/requests/${revokeReq}/execute`, { token: gen.token });
    assert.strictEqual(r.body.result.ok, 1);
    assert.match(r.body.result.results[1].error, /revoked/);
    apiTokens.isTokenActive = async () => true;
    assert.strictEqual(created.length, 2);

    // Every row fails at write time (e.g. the template changed between rows): failed, not done.
    r = await request(server, "POST", "/api/v1/users/validate", {
      token: gen.token,
      body: { users: [{ badge: "6001", agency: "rcso", firstName: "F", lastName: "Ail", email: "f@x.org" }] },
    });
    const allFailReq = r.body.requestId;
    approve(allFailReq);
    usersSvc.createUser = async (payload, opts) => {
      if (opts.dryRun) return realCreate(payload, opts);
      const e = new Error("This user's details changed since the request was approved");
      e.code = "PLAN_CHANGED";
      throw e;
    };
    r = await request(server, "POST", `/api/v1/requests/${allFailReq}/execute`, { token: gen.token });
    assert.strictEqual(r.body.status, "failed");
    assert.match(r.body.result.results[0].error, /changed since the request was approved/);

    // Upstream failures (Authentik bodies, database errors) never reach the
    // token; reviewers get the detail.
    for (const thrown of [
      new Error("Authentik operation failed and remains queued for retry: HTTP 400 {\"name\":[\"tak_OTH Secret exists\"]}"),
      Object.assign(new Error("duplicate key value violates unique constraint \"users_pkey\""), { severity: "ERROR", code: "23505" }),
      new Error("Some unexpected internal message about Other Town Police"),
    ]) {
      r = await request(server, "POST", "/api/v1/users/validate", {
        token: gen.token,
        body: { users: [{ badge: "6002", agency: "rcso", firstName: "U", lastName: "Pstream", email: "u@x.org" }] },
      });
      const upReq = r.body.requestId;
      approve(upReq);
      usersSvc.createUser = async (payload, opts) => {
        if (opts.dryRun) return realCreate(payload, opts);
        throw thrown;
      };
      r = await request(server, "POST", `/api/v1/requests/${upReq}/execute`, { token: gen.token });
      const seen = JSON.stringify(r.body);
      assert.ok(!seen.includes(thrown.message.slice(0, 30)), `leaked: ${seen}`);
      assert.ok(!("adminErrors" in (r.body.result || {})), "admin detail stripped");
      assert.match(r.body.result.results[0].error, /internal or upstream error/);
      assert.ok(store.get(upReq).error_detail.includes(thrown.message), "reviewer sees the detail");
      assert.ok(!JSON.stringify(store.get(upReq).result).includes(thrown.message.slice(0, 30)));
      r = await request(server, "GET", `/api/v1/requests/${upReq}`, { token: gen.token });
      assert.ok(!JSON.stringify(r.body).includes(thrown.message.slice(0, 30)), "status view hides it too");
    }
    usersSvc.createUser = realCreate;

    // Validate previews too: a runtime or database error during the dry run
    // shows as generic, a portal validation message as itself.
    for (const [thrown, shown] of [
      [new TypeError("Cannot read properties of undefined (reading 'agency_secret')"), /internal or upstream error/],
      [Object.assign(new Error("could not serialize access"), { severity: "ERROR", code: "40001" }), /internal or upstream error/],
      [new Error("Badge number must be digits."), /^Badge number must be digits\.$/],
    ]) {
      usersSvc.createUser = async () => {
        throw thrown;
      };
      r = await request(server, "POST", "/api/v1/users/validate", {
        token: gen.token,
        body: { users: [{ badge: "6003", agency: "rcso", firstName: "V", lastName: "Al", email: "va@x.org" }] },
      });
      assert.match(r.body.preview.results[0].error, shown, JSON.stringify(r.body));
    }
    usersSvc.createUser = realCreate;

    // A request saved by another schema version doesn't run.
    r = await request(server, "POST", "/api/v1/users/validate", {
      token: gen.token,
      body: { users: [{ badge: "7001", agency: "rcso", firstName: "V", lastName: "Er", email: "v@x.org" }] },
    });
    Object.assign(approve(r.body.requestId), { schema_version: 999 });
    r = await request(server, "POST", `/api/v1/requests/${r.body.requestId}/execute`, { token: gen.token });
    assert.strictEqual(r.status, 409);
    assert.match(r.body.error, /older portal version/);

    // An admin marks the run failed between rows: the rest don't run, and the
    // response reflects the stored state rather than "done".
    r = await request(server, "POST", "/api/v1/users/validate", {
      token: gen.token,
      body: {
        users: [
          { badge: "8001", agency: "rcso", firstName: "C", lastName: "One", email: "c1@x.org" },
          { badge: "8002", agency: "rcso", firstName: "D", lastName: "Two", email: "d2@x.org" },
        ],
      },
    });
    const markReq = r.body.requestId;
    approve(markReq);
    let beats = 0;
    const realBeat = apiRequests.heartbeat;
    apiRequests.heartbeat = async (id) => {
      if (++beats === 2) {
        markedFailed.add(id);
        Object.assign(store.get(id), { status: "failed", error: "Marked failed by matt" });
      }
      return realBeat(id);
    };
    const before = created.length;
    const realFinish = apiRequests.finish;
    apiRequests.finish = async (id, args) => (store.get(id).status === "executing" ? realFinish(id, args) : null);
    r = await request(server, "POST", `/api/v1/requests/${markReq}/execute`, { token: gen.token });
    assert.strictEqual(created.length, before + 1, "second row not run");
    assert.match(r.body.result.results[1].error, /marked failed/);
    assert.strictEqual(r.body.status, "failed", "response shows the stored state");
    apiRequests.heartbeat = realBeat;
    apiRequests.finish = realFinish;

    // Agencies need the flag.
    r = await request(server, "POST", "/api/v1/agencies/validate", { token: gen.token, body: { name: "X" } });
    assert.strictEqual(r.status, 403);

    // Agency fields are allowlisted: admin group grants and request links never reach the store.
    activeRow = row({ all_agencies: true, agency_suffixes: [], can_create_agencies: true });
    const agenciesRoutes = require("../routes/agencies.routes");
    const savedAgencyCreate = agenciesRoutes.createAgencyFromPayload;
    const agencyCalls = [];
    agenciesRoutes.createAgencyFromPayload = async (input, opts) => {
      agencyCalls.push({ input, opts });
      return opts.dryRun ? { dryRun: true, preview: { ...input } } : { mainGroup: { name: "tak_NEW" } };
    };
    r = await request(server, "POST", "/api/v1/agencies/validate", {
      token: gen.token,
      body: {
        name: "New Agency", suffix: "new", groupPrefix: "NEW", state: "TN", color: "Blue",
        allowedAdminGroupIds: ["g-admins"], adminGroups: ["authentik Admins"], sourceUserRequestId: "abc", isActive: false,
      },
    });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    for (const bad of ["allowedAdminGroupIds", "adminGroups", "sourceUserRequestId", "isActive"]) {
      assert.ok(!(bad in agencyCalls[0].input), `${bad} must not pass through`);
    }
    // The groups and Data Sync settings it will create are part of the plan.
    const agencyReq = r.body.requestId;
    assert.ok(store.get(agencyReq).plan.effects.adminGroup, "admin group in plan");
    assert.ok(Array.isArray(store.get(agencyReq).plan.effects.groups));
    assert.ok("dataSyncSettings" in store.get(agencyReq).plan.effects);
    approve(agencyReq);
    r = await request(server, "POST", `/api/v1/requests/${agencyReq}/execute`, { token: gen.token });
    assert.strictEqual(r.body.status, "done");
    assert.ok(!("allowedAdminGroupIds" in agencyCalls.at(-1).input));
    assert.deepStrictEqual(agencyCalls.at(-1).opts.expectedPlan, store.get(agencyReq).plan, "write bound to approved plan");
    assert.deepStrictEqual(agencyCalls.at(-1).opts.auditDetails, {
      api_token: "Test token", api_request: agencyReq, approved_by: "matt",
    });
    // STARTED is stored before the create, COMPLETED after.
    const runEvents = (req) => audits.filter((a) => a.details?.api_request === req && /^API_CREATE_/.test(a.action)).map((a) => a.action);
    assert.deepStrictEqual(runEvents(agencyReq), ["API_CREATE_AGENCY_STARTED", "API_CREATE_AGENCY_COMPLETED"]);

    // A settings change between approval and execute (e.g. auto-create groups) invalidates it.
    r = await request(server, "POST", "/api/v1/agencies/validate", {
      token: gen.token,
      body: { name: "Other Agency", suffix: "oth", groupPrefix: "OTH", state: "TN", color: "Blue" },
    });
    const agencyReq2 = r.body.requestId;
    approve(agencyReq2);
    const realDescribe = agenciesRoutes.describeAgencyCreateEffects;
    agenciesRoutes.describeAgencyCreateEffects = (a) => ({ ...realDescribe(a), groups: [{ scope: "state", name: "tak_TN Interop" }] });
    r = await request(server, "POST", `/api/v1/requests/${agencyReq2}/execute`, { token: gen.token });
    assert.strictEqual(r.status, 409);
    agenciesRoutes.describeAgencyCreateEffects = realDescribe;

    // A failure part-way through an agency create says some parts may exist.
    r = await request(server, "POST", "/api/v1/agencies/validate", {
      token: gen.token,
      body: { name: "Third Agency", suffix: "thd", groupPrefix: "THD", state: "TN", color: "Blue" },
    });
    const thirdReq = r.body.requestId;
    approve(thirdReq);
    agenciesRoutes.createAgencyFromPayload = async (input, opts) => {
      if (opts.dryRun) return { dryRun: true, preview: { ...input } };
      throw new Error("Data Sync down");
    };
    r = await request(server, "POST", `/api/v1/requests/${thirdReq}/execute`, { token: gen.token });
    assert.match(r.body.error, /Some parts may already exist/);
    assert.deepStrictEqual(runEvents(thirdReq), ["API_CREATE_AGENCY_STARTED", "API_CREATE_AGENCY_FAILED"]);
    assert.match(audits.find((a) => a.action === "API_CREATE_AGENCY_FAILED").details.error, /Data Sync down/);

    // If the STARTED event can't be stored, nothing runs.
    r = await request(server, "POST", "/api/v1/agencies/validate", {
      token: gen.token,
      body: { name: "Fourth Agency", suffix: "fth", groupPrefix: "FTH", state: "TN", color: "Blue" },
    });
    const fourthReq = r.body.requestId;
    approve(fourthReq);
    let fourthWrites = 0;
    agenciesRoutes.createAgencyFromPayload = async (input, opts) => {
      if (opts.dryRun) return { dryRun: true, preview: { ...input } };
      fourthWrites += 1;
      return {};
    };
    const realDurable = auditSvc.logEventDurable;
    auditSvc.logEventDurable = async () => { throw new Error("audit db down"); };
    r = await request(server, "POST", `/api/v1/requests/${fourthReq}/execute`, { token: gen.token });
    auditSvc.logEventDurable = realDurable;
    assert.notStrictEqual(r.status, 200);
    assert.strictEqual(fourthWrites, 0, "no agency write without a STARTED record");

    // A database blip on the COMPLETED event is retried.
    r = await request(server, "POST", "/api/v1/agencies/validate", {
      token: gen.token,
      body: { name: "Fifth Agency", suffix: "ffa", groupPrefix: "FFA", state: "TN", color: "Blue" },
    });
    const fifthReq = r.body.requestId;
    approve(fifthReq);
    let completedTries = 0;
    const completedIds = [];
    auditSvc.logEventDurable = async (e, c, o) => {
      if (e.action === "API_CREATE_AGENCY_COMPLETED") {
        completedIds.push(e.id);
        if (++completedTries === 1) throw new Error("blip");
      }
      return realDurable(e, c, o);
    };
    r = await request(server, "POST", `/api/v1/requests/${fifthReq}/execute`, { token: gen.token });
    auditSvc.logEventDurable = realDurable;
    assert.strictEqual(r.body.status, "done");
    assert.strictEqual(completedTries, 2);
    assert.ok(completedIds[0] && completedIds[0] === completedIds[1], "retry reuses the event ID");
    assert.deepStrictEqual(runEvents(fifthReq), ["API_CREATE_AGENCY_STARTED", "API_CREATE_AGENCY_COMPLETED"]);
    agenciesRoutes.createAgencyFromPayload = savedAgencyCreate;

    // Mutual aid needs the flag, and passwords never come back.
    activeRow = row();
    r = await request(server, "POST", "/api/v1/mutual-aid/validate", { token: gen.token, body: { type: "EVENT", title: "Fair" } });
    assert.strictEqual(r.status, 403);
    r = await request(server, "POST", "/api/v1/mutual-aid", { token: gen.token, body: { type: "EVENT", title: "Fair" } });
    assert.strictEqual(r.status, 410);
    activeRow = row({ can_create_mutual_aid: true });
    let createArgs = null;
    const secretItem = (title, type) => ({
      id: "m1",
      title,
      type,
      username: "ma-fair",
      groupName: "MA - Fair",
      password: "secret!",
      enrollmentQr: { enrollUrl: "tak://com.atakmap.app/enroll?token=secret!" },
      somethingNew: "secret!",
    });
    mutualAid.previewCreate = async (o) => ({
      type: o.type, title: o.title, username: "ma-fair", groupName: "MA - Fair", expireEnabled: false, expireAt: null,
    });
    mutualAid.create = async (o) => {
      createArgs = o;
      return secretItem(o.title, o.type);
    };
    // Caller can't pick an existing group (e.g. an admin group) or the password.
    r = await request(server, "POST", "/api/v1/mutual-aid/validate", {
      token: gen.token,
      body: { type: "EVENT", title: "Fair", groupMode: "existing", existingGroupId: "admins", password: "Known1!pass" },
    });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(createArgs, null, "validate creates nothing");
    approve(r.body.requestId);
    r = await request(server, "POST", `/api/v1/requests/${r.body.requestId}/execute`, { token: gen.token });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(createArgs.groupMode, "new");
    assert.strictEqual(createArgs.expectedPlan.username, "ma-fair", "write bound to approved plan");
    assert.ok(!("existingGroupId" in createArgs));
    assert.ok(!("password" in createArgs));
    assert.strictEqual(r.body.result.username, "ma-fair");
    assert.ok(!JSON.stringify(r.body).includes("secret!"), "no secret anywhere in the response");
    assert.deepStrictEqual(
      audits.filter((a) => /^API_CREATE_MUTUAL_AID/.test(a.action)).map((a) => a.action),
      ["API_CREATE_MUTUAL_AID_STARTED", "API_CREATE_MUTUAL_AID_COMPLETED"]
    );

    const savedList = mutualAid.listForUserWithCertStatus;
    mutualAid.listForUserWithCertStatus = async () => [secretItem("Fair", "EVENT")];
    r = await request(server, "GET", "/api/v1/mutual-aid", { token: gen.token });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body[0].title, "Fair");
    assert.ok(!JSON.stringify(r.body).includes("secret!"));
    mutualAid.listForUserWithCertStatus = savedList;

    // Groups: proposing needs Can create agency groups; reading doesn't.
    activeRow = row();
    r = await request(server, "POST", "/api/v1/groups/validate", { token: gen.token, body: { agency: "rcso", title: "Patrol" } });
    assert.strictEqual(r.status, 403);
    assert.match(r.body.error, /Can create agency groups/);
    r = await request(server, "POST", "/api/v1/shared-groups/validate", { token: gen.token, body: { scope: "county", agency: "rcso", title: "X", description: "Y" } });
    assert.strictEqual(r.status, 403);
    assert.match(r.body.error, /Can create county, state and region groups/);
    r = await request(server, "GET", "/api/v1/groups?scope=shared", { token: gen.token });
    assert.strictEqual(r.status, 403, "shared groups are listed only with a shared group permission");
    r = await request(server, "POST", "/api/v1/templates/validate", { token: gen.token, body: { agency: "rcso", name: "X", groups: ["a"] } });
    assert.strictEqual(r.status, 403);
    assert.match(r.body.error, /Can create templates/);
    r = await request(server, "POST", "/api/v1/group-members/validate", { token: gen.token, body: { group: "x", usernames: ["a"] } });
    assert.strictEqual(r.status, 403);
    assert.match(r.body.error, /Can add users to groups in bulk/);
    const groupsSvc = require("../services/groups.service");
    const savedSearch = groupsSvc.searchGroupsForAuthUser;
    let searchArgs = null;
    groupsSvc.searchGroupsForAuthUser = async (u, o) => {
      searchArgs = o;
      return {
        groups: [
          { pk: "g1", name: "tak_RCSO Patrol", attributes: { created_type: "Agency", created_type_detail: "Riverbend County Sheriff's Office" } },
          { pk: "g2", name: "tak_RCSO Command", attributes: { created_type: "Agency", created_type_detail: "Riverbend County Sheriff's Office", private: "yes" } },
        ],
        total: 2,
        hasNext: false,
      };
    };
    r = await request(server, "GET", "/api/v1/groups?pageSize=5000&includeMutualAid=1", { token: gen.token });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(searchArgs.pageSize, 100, "page size capped");
    assert.strictEqual(searchArgs.includeMutualAid, false);
    assert.deepStrictEqual(r.body.groups.map((g) => g.name), ["tak_RCSO Patrol"], "private group left out");
    assert.ok(!("total" in r.body));
    assert.ok("apiWritable" in r.body.groups[0]);
    groupsSvc.searchGroupsForAuthUser = savedSearch;

    r = await request(server, "GET", "/api/v1/nope", { token: gen.token });
    assert.strictEqual(r.status, 404);
  } finally {
    server.close();
  }

  console.log("apiTokens.test.js passed");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
