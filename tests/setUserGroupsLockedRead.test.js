"use strict";

// setUserGroups takes the user's membership lock first and works from the user row read after
// it: a group replace that waited on the lock must not write back template attributes from
// before the wait (overwriting an agency change), and the keepGroups re-check must see the
// user as it is now.

const assert = require("assert");
const db = require("../services/db");
const directoryRepo = require("../services/directoryRepo.service");
const authentikOutbox = require("../services/authentikOutbox.service");
const usersSvc = require("../services/users.service");
const mutualAidStore = require("../services/mutualAid.store");

const UID = "08078bff-cca2-4b47-b4aa-fd87229168ef";
const GID = "18078bff-cca2-4b47-b4aa-fd87229168ef";

(async () => {
  const steps = [];
  const before = { uuid: UID, id: UID, authentik_pk: "42", username: "u1", attributes: { agency: "afd", note: "old" }, groups: [] };
  const now = { ...before, attributes: { agency: "bpd", note: "new" } };
  let reads = 0;

  directoryRepo.getUserById = async (_id, client) => {
    reads += 1;
    if (client) {
      steps.push("read-locked");
      return now;
    }
    return before;
  };
  directoryRepo.getGroupsByPks = async () => [{ uuid: GID, id: GID, authentik_pk: "7", pk: "7", name: "G" }];
  directoryRepo.lockUsersForMembershipChange = async (ids) => steps.push(`lock:${ids.join(",")}`);
  directoryRepo.setUserMemberships = async () => steps.push("set");
  let written = null;
  directoryRepo.updateLocalUser = async (_id, patch) => {
    written = patch.attributes;
  };
  db.withTransaction = async (fn) => fn({ query: async () => ({ rows: [] }) });
  authentikOutbox.enqueue = async () => "ob1";
  authentikOutbox.waitForOutbox = async () => {};

  let seenUser = null;
  await usersSvc.setUserGroups(UID, ["7"], {
    currentTemplate: "Patrol",
    waitForOutbox: false,
    keepGroups: async (_current, { user }) => {
      seenUser = user;
      return [];
    },
  });

  assert.deepStrictEqual(steps.slice(0, 2), [`lock:${UID}`, "read-locked"], "lock, then read the user");
  assert.strictEqual(seenUser, now, "keepGroups gets the user read under the lock");
  assert.strictEqual(written.agency, "bpd", "template write keeps the agency set while waiting");
  assert.strictEqual(written.note, "new");
  assert.strictEqual(written.current_template, "Patrol");

  // A refusal from keepGroups rolls back: nothing written.
  steps.length = 0;
  written = null;
  await assert.rejects(
    usersSvc.setUserGroups(UID, ["7"], {
      currentTemplate: "Patrol",
      waitForOutbox: false,
      keepGroups: async () => {
        throw Object.assign(new Error("no"), { status: 403 });
      },
    }),
    (e) => e.status === 403
  );
  assert.ok(!steps.includes("set"), "no membership write after a refusal");
  assert.strictEqual(written, null, "no attribute write after a refusal");
  assert.ok(reads >= 2);

  // Deleted, or being deleted, while waiting on the lock: refused, nothing written.
  let enqueued = 0;
  authentikOutbox.enqueue = async () => { enqueued += 1; return "ob2"; };
  for (const gone of [null, { ...now, pending_delete: true }]) {
    steps.length = 0;
    written = null;
    directoryRepo.getUserById = async (_id, client) => (client ? gone : before);
    await assert.rejects(
      usersSvc.setUserGroups(UID, ["7"], { waitForOutbox: false, keepGroups: async () => [] }),
      (e) => e.status === 404
    );
    assert.ok(!steps.includes("set") && written === null && enqueued === 0, "no writes for a user that is gone");
  }

  // Add / remove work on the memberships read under the lock, not on an earlier read.
  directoryRepo.getUserById = async (_id, client) => (client ? now : { ...before, groups: ["5"] });
  const lockedRows = [
    { id: "g8", authentik_pk: "8", name: "Eight", attributes: {} },
    { id: "g9", authentik_pk: "9", name: "Nine", attributes: {} },
  ];
  db.withTransaction = async (fn) =>
    fn({ query: async (sql) => (/FROM group_members gm/i.test(sql) ? { rows: lockedRows } : { rows: [] }) });
  let setTo = null;
  directoryRepo.setUserMemberships = async (_uid, pks) => { setTo = pks; };
  authentikOutbox.enqueue = async () => "ob3";
  await usersSvc.addUserGroups(UID, ["7"], { waitForOutbox: false });
  assert.deepStrictEqual(setTo.slice().sort(), ["7", "8", "9"], "add merges into the locked memberships");
  await usersSvc.removeUserGroups(UID, ["8"], { waitForOutbox: false });
  assert.deepStrictEqual(setTo, ["9"], "remove works on the locked memberships");
  let seenMode = null;
  await usersSvc.removeUserGroups(UID, ["g9"], { waitForOutbox: false, keepGroups: async (_c, ch) => { seenMode = ch; return []; } });
  assert.deepStrictEqual(setTo, ["8"], "remove matches a membership by its local id too");
  assert.strictEqual(seenMode.mode, "remove");
  assert.deepStrictEqual(seenMode.removeIds, ["g9"]);

  // Replace with preserveMutualAidGroups keeps mutual aid memberships as they are under the
  // lock: one added while waiting stays, one removed while waiting does not come back.
  mutualAidStore.getMutualAidGroupIdSet = () => new Set(["ma1", "ma2"]);
  directoryRepo.getGroupsByPks = async () => [{ uuid: GID, id: GID, authentik_pk: "7", pk: "7", name: "G" }];
  // Before the wait the user had ma1; under the lock they have ma2 (added) and not ma1 (removed).
  directoryRepo.getUserById = async (_id, client) => (client ? now : { ...before, groups: ["ma1"] });
  lockedRows.length = 0;
  lockedRows.push({ id: "ma2", authentik_pk: "ma2", name: "MA Two", attributes: {} });
  await usersSvc.setUserGroups(UID, ["7"], { waitForOutbox: false, preserveMutualAidGroups: true });
  assert.deepStrictEqual(setTo.slice().sort(), ["7", "ma2"], "mutual aid taken from the locked memberships");

  console.log("setUserGroupsLockedRead tests passed");
  process.exit(0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
