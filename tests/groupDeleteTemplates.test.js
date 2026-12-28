// Deleting a group takes it out of templates. An API-made template also pins the
// approved group IDs, which must lose the same group or creating users from the
// template fails.
const assert = require("assert");
const directoryRepo = require("../services/directoryRepo.service");
const templatesStore = require("../services/templates.service");
const outbox = require("../services/authentikOutbox.service");
const db = require("../services/db");
const groups = require("../services/groups.service");

const B = { pk: "b", id: "local-b", name: "tak_B", attributes: {} };
directoryRepo.getGroupById = async () => B;
directoryRepo.getGroupMembersPaged = async () => ({ total: 0, users: [] });
directoryRepo.markGroupPendingDelete = async () => {};
for (const k of Object.keys(outbox)) if (typeof outbox[k] === "function") outbox[k] = async () => ({});
db.query = async () => ({ rows: [] });
db.withTransaction = async (fn) => fn({ query: async () => ({ rows: [] }) });
let saved;
templatesStore.load = () => [
  { name: "Api", groups: ["tak_A", "tak_B"], approvedGroupIds: ["a", "b"] },
  { name: "Swapped", groups: ["tak_A", "tak_B"], approvedGroupIds: ["a", "other"] },
  { name: "Portal", groups: ["tak_A", "B"] },
  { name: "Untouched", groups: ["tak_A"], approvedGroupIds: ["a"] },
];
templatesStore.save = (t) => { saved = t; };

(async () => {
  await groups.deleteGroupWithCleanup("b");
  assert.deepStrictEqual(saved, [
    { name: "Api", groups: ["tak_A"], approvedGroupIds: ["a"] },
    // The deleted group wasn't the approved one: stays mismatched, so a person must look.
    { name: "Swapped", groups: ["tak_A"], approvedGroupIds: ["a", "other"] },
    { name: "Portal", groups: ["tak_A"] },
    { name: "Untouched", groups: ["tak_A"], approvedGroupIds: ["a"] },
  ]);
  console.log("groupDeleteTemplates.test.js: ok");
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
