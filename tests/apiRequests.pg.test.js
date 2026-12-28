// Real-Postgres check of the API request state machine (migration 013).
// Skipped unless TEST_DATABASE_URL is set; like userCreateLocks.pg.test.js it
// creates and drops its own throwaway database on that server.

const assert = require("assert");
const crypto = require("crypto");
const { Client } = require("pg");

const adminUrl = String(process.env.TEST_DATABASE_URL || "").trim();
if (!adminUrl) {
  console.log("apiRequests.pg: skipped (TEST_DATABASE_URL not set)");
  process.exit(0);
}

const testDbName = `tak_req_test_${crypto.randomBytes(6).toString("hex")}`;

async function admin(sql) {
  const c = new Client({ connectionString: adminUrl });
  await c.connect();
  try {
    await c.query(sql);
  } finally {
    await c.end();
  }
}

let db;

async function run() {
  await admin(`CREATE DATABASE ${testDbName}`);
  const u = new URL(adminUrl);
  u.pathname = `/${testDbName}`;
  process.env.DATABASE_URL = u.toString();
  db = require("../services/db");
  const reqs = require("../services/apiRequests.service");
  await db.migrate();

  for (const id of ["tok_a", "tok_b"]) {
    await db.query(
      "INSERT INTO api_tokens (id, name, token_hash, token_prefix) VALUES ($1, $1, $2, 'tpk_x')",
      [id, crypto.randomBytes(16).toString("hex")]
    );
  }
  // Every permission flag has a column and survives a round trip; off by default.
  const apiTokens = require("../services/apiTokens.service");
  const flags = Object.keys(apiTokens.PERMISSION_FLAGS);
  const full = await apiTokens.createToken({ name: "all on", allAgencies: true, ...Object.fromEntries(flags.map((k) => [k, true])) });
  const stored = apiTokens.rowToPublic(await apiTokens.findActiveToken(full.token));
  const plain = (await apiTokens.listTokens()).find((t) => t.id === "tok_a");
  for (const k of flags) {
    assert.strictEqual(stored[k], true, `${k} stored`);
    assert.strictEqual(plain[k], false, `${k} off by default`);
  }

  const tokA = { id: "tok_a", name: "A" };
  const tokB = { id: "tok_b", name: "B" };
  const base = { action: "create_users", payload: { users: [] }, plan: { users: [{ username: "x" }] }, preview: {} };

  // Create: pending, digest stored, 30-minute window.
  const r1 = await reqs.createRequest({ token: tokA, ...base });
  assert.strictEqual(r1.status, "pending");
  assert.strictEqual(r1.plan_digest, reqs.planDigest({ action: "create_users", tokenId: "tok_a", plan: base.plan }));
  assert.ok(new Date(r1.expires_at) - Date.now() > 29 * 60000);
  assert.deepStrictEqual(r1.payload, base.payload);

  // Can't execute before approval; other token can't claim.
  assert.strictEqual(await reqs.claimForExecute(r1.id, "tok_a"), null);

  // Approve once; second decision loses.
  const ap = await reqs.decide(r1.id, { approve: true, decidedBy: "matt" });
  assert.strictEqual(ap.status, "approved");
  assert.strictEqual(ap.decided_by, "matt");
  assert.strictEqual(await reqs.decide(r1.id, { approve: false, decidedBy: "eve" }), null);
  assert.strictEqual(await reqs.claimForExecute(r1.id, "tok_b"), null, "other token can't run it");

  // Ten concurrent executes: exactly one claims it.
  const claims = await Promise.all(Array.from({ length: 10 }, () => reqs.claimForExecute(r1.id, "tok_a")));
  assert.strictEqual(claims.filter(Boolean).length, 1);
  const fin = await reqs.finish(r1.id, { ok: true, result: { ok: 1 } });
  assert.strictEqual(fin.status, "done");
  assert.deepStrictEqual(fin.result, { ok: 1 });
  assert.strictEqual(await reqs.claimForExecute(r1.id, "tok_a"), null, "done can't run again");
  assert.strictEqual(await reqs.finish(r1.id, { ok: false }), null, "finish only from executing");

  // Reject.
  const r2 = await reqs.createRequest({ token: tokA, ...base });
  assert.strictEqual((await reqs.decide(r2.id, { approve: false, decidedBy: "matt", note: "no" })).status, "rejected");
  assert.strictEqual(await reqs.claimForExecute(r2.id, "tok_a"), null);

  // Expired pending can't be approved; expired approval can't run.
  const r3 = await reqs.createRequest({ token: tokA, ...base });
  await db.query("UPDATE api_requests SET expires_at = now() - interval '1 second' WHERE id = $1", [r3.id]);
  assert.strictEqual(await reqs.decide(r3.id, { approve: true, decidedBy: "matt" }), null);
  assert.strictEqual(reqs.effectiveStatus(await reqs.getRequest(r3.id)), "expired");
  const r4 = await reqs.createRequest({ token: tokA, ...base });
  await reqs.decide(r4.id, { approve: true, decidedBy: "matt" });
  await db.query("UPDATE api_requests SET expires_at = now() - interval '1 second' WHERE id = $1", [r4.id]);
  assert.strictEqual(await reqs.claimForExecute(r4.id, "tok_a"), null);

  // Approval gives a fresh window.
  const r5 = await reqs.createRequest({ token: tokA, ...base });
  await db.query("UPDATE api_requests SET expires_at = now() + interval '1 minute' WHERE id = $1", [r5.id]);
  const ap5 = await reqs.decide(r5.id, { approve: true, decidedBy: "matt" });
  assert.ok(new Date(ap5.expires_at) - Date.now() > 29 * 60000);

  // Open-request cap per token (r5 is approved and open; r1-r4 are closed or expired).
  const open = [r5];
  while (open.length < reqs.MAX_OPEN_PER_TOKEN) open.push(await reqs.createRequest({ token: tokA, ...base }));
  await assert.rejects(reqs.createRequest({ token: tokA, ...base }), (e) => e.statusCode === 429);
  await reqs.createRequest({ token: tokB, ...base }); // other token unaffected

  // The limit holds under concurrent proposals from one token.
  await db.query(
    "INSERT INTO api_tokens (id, name, token_hash, token_prefix) VALUES ('tok_c', 'C', $1, 'tpk_x')",
    [crypto.randomBytes(16).toString("hex")]
  );
  const burst = await Promise.allSettled(
    Array.from({ length: 30 }, () => reqs.createRequest({ token: { id: "tok_c", name: "C" }, ...base }))
  );
  assert.strictEqual(burst.filter((x) => x.status === "fulfilled").length, reqs.MAX_OPEN_PER_TOKEN);
  assert.ok(burst.filter((x) => x.status === "rejected").every((x) => x.reason.statusCode === 429));

  // A request left executing by a crash: always listed, can be marked failed only once stuck.
  const r6 = await reqs.createRequest({ token: tokB, ...base });
  await reqs.decide(r6.id, { approve: true, decidedBy: "matt" });
  await reqs.claimForExecute(r6.id, "tok_b");
  assert.strictEqual(await reqs.markStuckFailed(r6.id, { by: "matt" }), null, "not stuck yet");
  // A long run that is still sending heartbeats is never stuck, however old.
  await db.query(
    "UPDATE api_requests SET executed_at = now() - interval '2 days', expires_at = now() - interval '2 days' WHERE id = $1",
    [r6.id]
  );
  assert.strictEqual(await reqs.heartbeat(r6.id), true);
  assert.strictEqual(await reqs.markStuckFailed(r6.id, { by: "matt" }), null, "alive run can't be marked failed");
  assert.strictEqual(reqs.toReviewView(await reqs.getRequest(r6.id)).stuck, false);
  // No heartbeat for over 10 minutes: stuck.
  await db.query("UPDATE api_requests SET heartbeat_at = now() - interval '11 minutes' WHERE id = $1", [r6.id]);
  const listedStuck = await reqs.listRequests({ status: "open" });
  const view = reqs.toReviewView(listedStuck.find((r) => r.id === r6.id));
  assert.ok(view, "old executing request still listed");
  assert.strictEqual(view.stuck, true);
  assert.deepStrictEqual(view.plan, base.plan, "reviewer sees the exact plan");
  const marked = await reqs.markStuckFailed(r6.id, { by: "matt" });
  assert.strictEqual(marked.status, "failed");
  assert.match(marked.error, /Some changes may have been made/);
  assert.ok(!reqs.toTokenView(marked).error.includes("matt"), "token view doesn't name the admin");
  assert.match(reqs.toReviewView(marked).errorDetail, /matt/);
  assert.strictEqual(await reqs.claimForExecute(r6.id, "tok_b"), null);
  assert.strictEqual(await reqs.heartbeat(r6.id), false, "a run marked failed learns it should stop");
  assert.strictEqual(await reqs.finish(r6.id, { ok: true }), null, "and can't overwrite the failed state");

  // Bad IDs never reach SQL.
  assert.strictEqual(await reqs.getRequest("../x"), null);
  assert.strictEqual(await reqs.getRequest("' OR 1=1 --"), null);

  // Review list shows open ones.
  const listed = await reqs.listRequests({ status: "open" });
  assert.ok(listed.some((r) => r.id === r5.id));
  assert.ok(!listed.some((r) => r.id === r1.id));
}

(async () => {
  let failed = null;
  try {
    await run();
  } catch (err) {
    failed = err;
  }
  try {
    if (db) await db.end();
  } catch (_) {}
  try {
    await admin(`DROP DATABASE IF EXISTS ${testDbName} WITH (FORCE)`);
  } catch (err) {
    console.error(`apiRequests.pg: could not drop ${testDbName}:`, err.message);
    failed = failed || err;
  }
  if (failed) {
    console.error(failed);
    process.exit(1);
  }
  console.log("apiRequests.pg tests passed");
})();
