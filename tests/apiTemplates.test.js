// Token API "create template": every group must be one the API may hand out,
// the default template needs its own permission, and execute re-checks the
// store before saving.
const assert = require("assert");

const settingsStore = require("../services/settings.service");
settingsStore.get = (_n, fallback) => fallback;

const agenciesStore = require("../services/agencies.service");
const templatesStore = require("../services/templates.service");
const mutualAidStore = require("../services/mutualAid.store");
const db = require("../services/db");
const auditSvc = require("../services/auditLog.service");
const groupsSvc = require("../services/groups.service");
const apiTokens = require("../services/apiTokens.service");
const { ACTIONS } = require("../services/apiActions.service");

const AGENCIES = [
  { suffix: "rcso", name: "Riverbend County Sheriff", groupPrefix: "RCSO", countyAbbrev: "RBD", autoApproveRequests: true },
  { suffix: "rfd", name: "Riverbend Fire", groupPrefix: "RFD", countyAbbrev: "RBD" },
  { suffix: "oth", name: "Other Town Police", groupPrefix: "OTH", countyAbbrev: "OTH" },
];
let saved = null;
agenciesStore.load = () => AGENCIES;
agenciesStore.save = () => {};
let TEMPLATES = [
  { name: "Patrol", agencySuffix: "rcso", role: "Team Member", groups: ["tak_RCSO Patrol", "tak_TN Interop"], isDefault: true },
];
templatesStore.load = () => TEMPLATES;
templatesStore.save = (list) => {
  saved = list;
};
let durableFails = 0; // how many saveDurable calls in a row fail
let onDurable = null;
templatesStore.saveDurable = async (list) => {
  saved = list;
  TEMPLATES = list;
  if (onDurable) onDurable();
  if (durableFails > 0) {
    durableFails -= 1;
    throw new Error("db down");
  }
};
mutualAidStore.load = () => [];

const agencyGroup = (pk, name, agencyName, extra = {}) => ({
  pk, name, attributes: { created_type: "Agency", created_type_detail: agencyName, ...extra },
});
const GROUPS = [
  agencyGroup("g1", "tak_RCSO Patrol", "Riverbend County Sheriff"),
  agencyGroup("g2", "tak_RCSO Night", "Riverbend County Sheriff"),
  agencyGroup("g3", "tak_RFD Main", "Riverbend Fire"),
  agencyGroup("g4", "tak_OTH Main", "Other Town Police"),
  agencyGroup("g5", "tak_RCSO Command", "Riverbend County Sheriff", { private: "yes" }),
  { pk: "g6", name: "tak_TN Interop", attributes: { created_type: "State", created_type_detail: "TN" } },
  { pk: "g7", name: "tak_TN Fire Interop", attributes: { created_type: "State", created_type_detail: "TN" } },
  { pk: "g8", name: "tak_RCSO Old", attributes: {} }, // legacy, owned by prefix only
  agencyGroup("g9", "tak_RCSO Dup", "Riverbend County Sheriff"),
  agencyGroup("g10", "RCSO  dup", "Riverbend County Sheriff"),
];
db.query = async (sql, params) => {
  if (/FROM groups/.test(sql)) {
    const keys = params[0];
    return { rows: GROUPS.filter((g) => keys.includes(groupsSvc.groupNameKey(g.name))).map((g) => ({ _g: g })) };
  }
  return { rows: [] };
};
const directoryRepo = require("../services/directoryRepo.service");
directoryRepo.rowToGroup = (r) => r._g;

const token = (perms = {}) =>
  apiTokens.buildAuthUserForToken(
    { id: "t1", name: "t", agency_suffixes: ["rcso", "rfd"], all_agencies: false, can_create_templates: true, ...perms },
    AGENCIES
  );
const { validate, execute } = ACTIONS.create_template;

(async () => {
  const u = token();
  const v = await validate({ agency: "rcso", name: "Nights", groups: ["RCSO Night", "tak_rcso  patrol", "tak_TN Interop", "RCSO Night"] }, u);
  assert.deepStrictEqual(v.plan.template, {
    name: "Nights", agencySuffix: "rcso", colorOverride: "", role: "Team Member",
    groups: ["tak_RCSO Night", "tak_RCSO Patrol", "tak_TN Interop"], isDefault: false,
    approvedGroupIds: ["g2", "g1", "g6"],
  });
  assert.ok(v.preview.warnings.some((w) => /shared groups/.test(w)));
  // A group owned by another in-scope agency is allowed.
  assert.ok(await validate({ agency: "rcso", name: "Joint", groups: ["tak_RFD Main"] }, u));

  const refuse = (body, re, user = u) => assert.rejects(validate(body, user), re, JSON.stringify(body));
  await refuse({ agency: "rcso", name: "X", groups: ["tak_OTH Main"] }, /can't access/);
  await refuse({ agency: "rcso", name: "X", groups: ["tak_RCSO Command"] }, /private/);
  await refuse({ agency: "rcso", name: "X", groups: ["tak_TN Fire Interop"] }, /isn't in any of/); // shared, not used yet
  await refuse({ agency: "rcso", name: "X", groups: ["tak_RCSO Old"] }, /isn't marked as an agency group/);
  await refuse({ agency: "rcso", name: "X", groups: ["RCSO Dup"] }, /More than one group/);
  await refuse({ agency: "rcso", name: "X", groups: ["nope"] }, /not found/);
  await refuse({ agency: "rcso", name: "X", groups: [] }, /one or more/);
  await refuse({ agency: "rcso", name: "X", groups: Array(31).fill("RCSO Night") }, /At most 30/);
  await refuse({ agency: "rcso", name: "patrol", groups: ["RCSO Night"] }, /already has a template/);
  TEMPLATES.push({ name: "Night  Shift", agencySuffix: "rcso", groups: [] });
  await refuse({ agency: "rcso", name: "night shift", groups: ["RCSO Night"] }, /already has a template/);
  TEMPLATES.pop();
  await refuse({ agency: "rcso", name: "Manual  Group Selection", groups: ["RCSO Night"] }, /reserved/);
  await refuse({ agency: "rcso", name: "Manual Group Selection", groups: ["RCSO Night"] }, /reserved/);
  await refuse({ agency: "rcso", name: "Nights‐X", groups: ["RCSO Night"] }, /only letters/);
  await refuse({ agency: "rcso", name: "X", groups: ["RCSO Night"], role: "Admin" }, /role must be one of/);
  await refuse({ agency: "rcso", name: "X", groups: ["RCSO Night"], isDefault: "true" }, /true or false/);
  await refuse({ agency: "rcso", name: "X", groups: ["RCSO Night"], colorOverride: "Red" }, /not accepted/);
  await refuse({ agency: "oth", name: "X", groups: ["RCSO Night"] }, /not found/);
  // Default template needs its own permission.
  await refuse({ agency: "rcso", name: "X", groups: ["RCSO Night"], isDefault: true }, /cannot set an agency's default/);
  const ud = token({ can_set_default_template: true });
  const vd = await validate({ agency: "rcso", name: "New Default", groups: ["RCSO Night"], isDefault: true, role: "team lead" }, ud);
  assert.strictEqual(vd.plan.template.role, "Team Lead");
  assert.strictEqual(vd.plan.replacesDefault, "Patrol");
  assert.ok(vd.preview.warnings.some((w) => /replacing "Patrol"/.test(w)));
  assert.ok(vd.preview.warnings.some((w) => /auto-approves/.test(w)));

  // --- execute ---
  const events = [];
  auditSvc.logEventDurable = async (e) => events.push(e.action);
  auditSvc.logEvent = (e) => events.push(e.action);
  const ctx = { request: {}, requestId: "r1", approvedBy: "matt" };
  const orig = TEMPLATES;
  const before = JSON.stringify(orig);
  await execute(vd.payload, vd.plan, ud, ctx);
  assert.strictEqual(JSON.stringify(orig), before, "the live cache isn't mutated in place");
  assert.deepStrictEqual(saved.map((t) => [t.name, t.isDefault]), [["Patrol", false], ["New Default", true]]);
  assert.deepStrictEqual(events, ["API_CREATE_TEMPLATE_STARTED", "CREATE_TEMPLATE", "API_CREATE_TEMPLATE_COMPLETED"]);

  // The default changed after approval: refused, nothing saved.
  TEMPLATES = saved;
  saved = null;
  events.length = 0;
  const vd2 = { ...vd, plan: { ...vd.plan, template: { ...vd.plan.template, name: "Another" } } };
  await assert.rejects(execute(vd2.payload, vd2.plan, ud, ctx), (e) => e.statusCode === 409 && /default template changed/.test(e.message));
  assert.strictEqual(saved, null);
  assert.deepStrictEqual(events, ["API_CREATE_TEMPLATE_STARTED", "API_CREATE_TEMPLATE_FAILED"]);
  // Same name created meanwhile: refused.
  await assert.rejects(execute(v.payload, { ...v.plan, template: { ...v.plan.template, name: "new default" } }, u, ctx), /already has a template/);
  assert.strictEqual(saved, null);

  // The database write fails: refused, and the template is taken back out of
  // the in-memory list with the old default restored.
  TEMPLATES = [{ name: "Patrol", agencySuffix: "rcso", groups: [], isDefault: true }];
  const vd3 = await validate({ agency: "rcso", name: "Third", groups: ["RCSO Night"], isDefault: true }, ud);
  durableFails = 1;
  await assert.rejects(execute(vd3.payload, vd3.plan, ud, ctx), (e) => e.statusCode === 500 && /Nothing was created/.test(e.message));
  assert.deepStrictEqual(saved.map((t) => [t.name, t.isDefault]), [["Patrol", true]]);
  // If someone set another default while the save was failing, the undo
  // doesn't hand the old one back (no two defaults).
  TEMPLATES = [{ name: "Patrol", agencySuffix: "rcso", groups: [], isDefault: true }];
  const vd4 = await validate({ agency: "rcso", name: "Fourth", groups: ["RCSO Night"], isDefault: true }, ud);
  durableFails = 1;
  onDurable = () => {
    onDurable = null;
    TEMPLATES = [...TEMPLATES.map((x) => ({ ...x, isDefault: false })), { name: "Portal Default", agencySuffix: "rcso", groups: [], isDefault: true }];
  };
  await assert.rejects(execute(vd4.payload, vd4.plan, ud, ctx), /Nothing was created/);
  assert.deepStrictEqual(saved.filter((t) => t.isDefault).map((t) => t.name), ["Portal Default"]);
  assert.ok(!saved.some((t) => t.name === "Fourth"));
  // Both the save and the undo fail: the message says so.
  TEMPLATES = [{ name: "Patrol", agencySuffix: "rcso", groups: [], isDefault: true }];
  const vd5 = await validate({ agency: "rcso", name: "Fifth", groups: ["RCSO Night"] }, ud);
  durableFails = 2;
  await assert.rejects(execute(vd5.payload, vd5.plan, ud, ctx), /removing it again also failed/);
  durableFails = 0;

  // Renamed in the portal while the save was failing: still found (by its
  // request ID) and removed. A template a person edited is left and reported,
  // and so is a renamed old default.
  const failWith = async (mutate, plan, user) => {
    durableFails = 1;
    onDurable = () => {
      onDurable = null;
      TEMPLATES = mutate(TEMPLATES.map((x) => ({ ...x })));
    };
    return execute({}, plan, user, ctx).catch((e) => e);
  };
  TEMPLATES = [{ name: "Patrol", agencySuffix: "rcso", groups: [], isDefault: true }];
  const v6 = await validate({ agency: "rcso", name: "Sixth", groups: ["RCSO Night"] }, ud);
  let e6 = await failWith((l) => l.map((x) => (x.name === "Sixth" ? { ...x, name: "Renamed Sixth" } : x)), v6.plan, ud);
  assert.match(e6.message, /Nothing was created/);
  assert.deepStrictEqual(saved.map((x) => x.name), ["Patrol"]);
  TEMPLATES = [{ name: "Patrol", agencySuffix: "rcso", groups: [], isDefault: true }];
  e6 = await failWith((l) => l.map((x) => (x.name === "Sixth" ? { name: "Sixth", agencySuffix: "rcso", groups: ["x"], apiRequestId: x.apiRequestId } : x)), v6.plan, ud);
  assert.match(e6.message, /edited in the portal meanwhile and was left in place/);
  assert.ok(saved.some((x) => x.name === "Sixth"));
  TEMPLATES = [{ name: "Patrol", agencySuffix: "rcso", groups: [], isDefault: true }];
  const v7 = await validate({ agency: "rcso", name: "Seventh", groups: ["RCSO Night"], isDefault: true }, ud);
  const e7 = await failWith((l) => l.map((x) => (x.name === "Patrol" ? { ...x, name: "Patrol Old" } : x)), v7.plan, ud);
  assert.match(e7.message, /old default "Patrol" was renamed or removed/);
  assert.ok(!saved.some((x) => x.name === "Seventh"));

  console.log("apiTemplates tests passed");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
