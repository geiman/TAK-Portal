// Token API "create group": validate refuses anything but a plain Agency group
// for an in-scope active agency with an unprotected free name; execute locks
// and re-checks the name and writes the audit event in the create transaction.
const assert = require("assert");

const SETTINGS = {};
const settingsStore = require("../services/settings.service");
settingsStore.get = (name, fallback) => (name in SETTINGS ? SETTINGS[name] : fallback);

const agenciesStore = require("../services/agencies.service");
const directoryRepo = require("../services/directoryRepo.service");
const mutualAidStore = require("../services/mutualAid.store");
const db = require("../services/db");
const outbox = require("../services/authentikOutbox.service");
const auditSvc = require("../services/auditLog.service");
const apiTokens = require("../services/apiTokens.service");
const { ACTIONS } = require("../services/apiActions.service");
const { publicGroup } = require("../services/apiGroupActions.service");

const AGENCIES = [
  { suffix: "rcso", name: "Riverbend County Sheriff", groupPrefix: "RCSO", countyAbbrev: "RBD" },
  { suffix: "off", name: "Off Agency", groupPrefix: "OFF", countyAbbrev: "RBD", isActive: false },
  { suffix: "oth", name: "Other Town Police", groupPrefix: "OTH", countyAbbrev: "OTH" },
];
agenciesStore.load = () => AGENCIES;
mutualAidStore.load = () => [];
let existing = [];
const groupsSvc = require("../services/groups.service");
// Duplicate lookups compare groupNameKey(name), as the SQL does.
const dupRows = (key) => existing.filter((g) => groupsSvc.groupNameKey(g.name) === key).map((g) => ({ name: g.name }));
db.query = async (sql, params) => (/FROM groups/.test(sql) ? { rows: dupRows(params[0]) } : { rows: [] });

const tokenUser = apiTokens.buildAuthUserForToken(
  { id: "t1", name: "t", agency_suffixes: ["rcso", "off"], all_agencies: false, can_create_groups: true },
  AGENCIES
);
const { validate, execute } = ACTIONS.create_group;

(async () => {
  // --- validate ---
  const v = await validate({ agency: "RCSO", title: "  Night   Patrol ", description: "Nights" }, tokenUser);
  assert.strictEqual(v.plan.group.name, "tak_RCSO Night Patrol");
  assert.deepStrictEqual(v.plan.group.attributes, {
    description: "Nights", private: "no", created_type: "Agency", created_type_detail: "Riverbend County Sheriff",
  });
  assert.deepStrictEqual(v.agencySuffixes, ["rcso"]);

  const refuse = async (body, re) => assert.rejects(validate(body, tokenUser), re, JSON.stringify(body));
  await refuse({ agency: "oth", title: "Patrol" }, /not found/); // out of scope
  await refuse({ agency: "off", title: "Patrol" }, /disabled/);
  await refuse({ agency: "rcso" }, /title is required/);
  await refuse({ agency: "rcso", title: "x".repeat(49) }, /48 characters/);
  await refuse({ agency: "rcso", title: "A\nB" }, /control characters/);
  await refuse({ agency: "rcso", title: "Patrol", private: "yes" }, /private is not accepted/);
  await refuse({ agency: "rcso", title: "Patrol", groupType: "Global" }, /groupType is not accepted/);
  await refuse({ agency: "rcso", title: 7 }, /must be text/);
  await refuse([{ agency: "rcso", title: "Patrol" }], /required|not accepted/);
  // Lookalike characters (here a Unicode hyphen) and other non-ASCII are refused.
  await refuse({ agency: "rcso", title: "Night\u2010AgencyAdmin" }, /only letters, digits/);
  await refuse({ agency: "rcso", title: "Patr\u043El" }, /only letters, digits/);
  // Names the portal treats as admin groups are refused.
  SETTINGS.PORTAL_AUTH_REQUIRED_GROUP = "tak_RCSO Admins";
  await refuse({ agency: "rcso", title: "Admins" }, /admin_group/);
  delete SETTINGS.PORTAL_AUTH_REQUIRED_GROUP;
  // Already taken, under either spelling, any case or spacing.
  existing = [{ pk: "g1", name: "RCSO Patrol" }];
  await refuse({ agency: "rcso", title: "Patrol" }, /already exists/);
  existing = [{ pk: "g1", name: "tak_rcso   night  patrol" }];
  await refuse({ agency: "rcso", title: "Night Patrol" }, /already exists/);
  existing = [];

  // --- execute ---
  const queries = [];
  let audited = null;
  let inserted = null;
  let takenInTx = false;
  db.withTransaction = async (fn) =>
    fn({
      query: async (sql, params) => {
        queries.push({ sql, params });
        if (/FROM groups/.test(sql)) return { rows: takenInTx ? [{ name: "tak_RCSO Night Patrol" }] : [] };
        return { rows: [] };
      },
    });
  directoryRepo.insertLocalGroup = async (g) => {
    inserted = g;
    return { id: "local-1", uuid: "local-1", name: g.name };
  };
  outbox.enqueue = async () => "ob1";
  outbox.waitForOutbox = async () => {};
  // Not there before the insert (createGroup's precheck), there after it.
  directoryRepo.getGroupById = async () => (inserted ? { pk: "local-1", name: "tak_RCSO Night Patrol" } : null);
  auditSvc.logEventDurable = async (ev, c) => {
    audited = { ev, inTx: !!c };
  };
  const ctx = { request: {}, requestId: "r1", approvedBy: "matt" };
  const out = await execute(v.payload, v.plan, tokenUser, ctx);
  assert.deepStrictEqual(out, { id: "local-1", name: "tak_RCSO Night Patrol", agencySuffix: "rcso" });
  // createGroup locks the normalized name and checks it, for every caller.
  assert.ok(/pg_advisory_xact_lock/.test(queries[0].sql) && queries[0].params[0] === "group:rcso night patrol");
  assert.ok(/regexp_replace/.test(queries[1].sql) && queries[1].params[0] === "rcso night patrol");
  assert.strictEqual(inserted.attributes.created_type, "Agency");
  assert.strictEqual(inserted.attributes.private, "no");
  assert.strictEqual(inserted.attributes.created_by_username, tokenUser.username);
  assert.ok(audited.inTx && audited.ev.action === "CREATE_GROUP" && audited.ev.details.approved_by === "matt");

  // Someone made the same name after approval: refused inside the transaction.
  takenInTx = true;
  inserted = null;
  await assert.rejects(execute(v.payload, v.plan, tokenUser, ctx), (e) => e.code === "GROUP_EXISTS" && /already exists/.test(e.message));
  assert.strictEqual(inserted, null, "nothing inserted");
  takenInTx = false;
  // The name became protected after approval.
  SETTINGS.PORTAL_BRIDGE_MEMBER_GROUPS = "tak_RCSO Night Patrol";
  await assert.rejects(execute(v.payload, v.plan, tokenUser, ctx), /protected/);
  assert.strictEqual(inserted, null);
  delete SETTINGS.PORTAL_BRIDGE_MEMBER_GROUPS;

  // A UI create (no hooks) gets the same duplicate check.
  takenInTx = true;
  await assert.rejects(groupsSvc.createGroup("RCSO Night Patrol", { attributes: {} }), (e) => e.code === "GROUP_EXISTS");
  assert.strictEqual(inserted, null);
  takenInTx = false;

  // --- listing ---
  const own = { pk: "a", name: "tak_RCSO Patrol", attributes: { created_type: "Agency", created_type_detail: "Riverbend County Sheriff" } };
  const priv = { pk: "b", name: "tak_RCSO Command", attributes: { created_type: "Agency", created_type_detail: "Riverbend County Sheriff", private: "yes" } };
  const state = { pk: "c", name: "tak_TN Interop", attributes: { created_type: "State", created_type_detail: "TN" } };
  assert.deepStrictEqual(
    [own, priv, state].map((g) => [publicGroup(g, tokenUser, AGENCIES).apiWritable, publicGroup(g, tokenUser, AGENCIES).protected]),
    [[true, false], [false, true], [false, false]]
  );
  // Private and mutual aid groups aren't listed at all; neither are hidden prefixes.
  const { isListable } = require("../services/apiGroupActions.service");
  const ma = { pk: "d", name: "MA - Fair", attributes: {} };
  mutualAidStore.load = () => [{ groupId: "e" }];
  const linked = { pk: "e", name: "tak_County Fair", attributes: {} };
  SETTINGS.GROUPS_HIDDEN_PREFIXES = "zz";
  const hidden = { pk: "f", name: "tak_zz Secret", attributes: {} };
  assert.deepStrictEqual([own, priv, state, ma, linked, hidden].map((g) => isListable(g, AGENCIES)), [true, false, true, false, false, false]);
  delete SETTINGS.GROUPS_HIDDEN_PREFIXES;
  mutualAidStore.load = () => [];

  console.log("apiGroups tests passed");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
