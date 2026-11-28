// logEventDurable fails loudly: no database, or an insert that stored nothing.
const assert = require("assert");
const db = require("../services/db");
const store = require("../services/auditLog.store");
const audit = require("../services/auditLog.service");

(async () => {
  const realConfigured = db.isConfigured;
  db.isConfigured = () => false;
  await assert.rejects(audit.logEventDurable({ action: "X" }), /needs the database/);
  db.isConfigured = () => true;

  const seen = [];
  store.insertEvent = async (ev, client) => {
    seen.push({ ev, client });
    return 1;
  };
  await audit.logEventDurable({ action: "CREATE_USER", targetType: "user", details: {} }, { tx: 1 });
  assert.deepStrictEqual(seen[0].client, { tx: 1 }, "uses the caller's transaction");
  assert.match(seen[0].ev.id, /^[0-9a-f-]{36}$/, "UUID id");
  await audit.logEventDurable({ action: "CREATE_USER" });
  assert.notStrictEqual(seen[0].ev.id, seen[1].ev.id);

  store.insertEvent = async () => 0; // ON CONFLICT DO NOTHING hit
  store.eventExists = async (id) => id === "known";
  await assert.rejects(audit.logEventDurable({ action: "CREATE_USER" }), /not stored/);
  // A retry whose earlier attempt committed: the row is there, so it's fine.
  await audit.logEventDurable({ id: "known", action: "X_COMPLETED" }, null, { retryOf: true });
  // Not a retry, or the row isn't there: still an error.
  await assert.rejects(audit.logEventDurable({ id: "known", action: "X" }), /not stored/);
  await assert.rejects(audit.logEventDurable({ id: "other", action: "X" }, null, { retryOf: true }), /not stored/);

  // Fire-and-forget logging never throws.
  store.insertEvent = async () => { throw new Error("db down"); };
  const warn = console.warn;
  console.warn = () => {};
  assert.doesNotThrow(() => audit.logEvent({ action: "X" }));
  await new Promise((r) => setImmediate(r));
  console.warn = warn;

  db.isConfigured = realConfigured;
  console.log("auditDurable tests passed");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
