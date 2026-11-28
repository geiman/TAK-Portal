// What an error may say to an API token: only the portal's own messages.
const assert = require("assert");
const { publicApiMessage, publicError, adminErrorDetail, INTERNAL_MESSAGE } = require("../services/apiPublicError");

const plain = new Error("Agency \"X\" not found.");
const pub = publicError("Request is pending.", 409);
const typed = new TypeError("Cannot read properties of undefined (reading 'suffix')");
const pg = Object.assign(new Error("relation \"users\" does not exist"), { severity: "ERROR", code: "42P01" });
const sys = Object.assign(new Error("connect ECONNREFUSED 10.0.0.5:9000"), { errno: -61, syscall: "connect" });
const axios = Object.assign(new Error("Request failed with status code 400"), { response: { status: 400, data: { name: ["x"] } } });
const outbox = new Error("Authentik operation failed and remains queued for retry: {\"detail\":\"tak_OTH Secret\"}");
const coded = Object.assign(new Error("A user with this email address already exists."), { code: "EMAIL_ALREADY_EXISTS" });
const portal4xx = Object.assign(new Error("A group with that name already exists."), { statusCode: 409 });
const upstream4xx = Object.assign(new Error("upstream said no"), { statusCode: 401, response: {} });
const portal5xx = Object.assign(new Error("store write failed: disk full"), { statusCode: 500 });

// Never public, in either mode.
for (const e of [typed, pg, sys, axios, outbox, upstream4xx, null, undefined, "x", new Error("")]) {
  assert.strictEqual(publicApiMessage(e), INTERNAL_MESSAGE, String(e?.message || e));
  assert.strictEqual(publicApiMessage(e, { strict: true }), INTERNAL_MESSAGE, String(e?.message || e));
}
// Always public.
for (const e of [pub, coded, new Error("Username already exists")]) {
  assert.strictEqual(publicApiMessage(e), e.message);
  assert.strictEqual(publicApiMessage(e, { strict: true }), e.message);
}
// Plain portal validation errors: public at validate, and at execute only with a 4xx.
assert.strictEqual(publicApiMessage(plain), plain.message);
assert.strictEqual(publicApiMessage(plain, { strict: true }), INTERNAL_MESSAGE);
assert.strictEqual(publicApiMessage(portal4xx, { strict: true }), portal4xx.message);
assert.strictEqual(publicApiMessage(portal5xx, { strict: true }), INTERNAL_MESSAGE);
// Admins get everything, including the wrapped cause.
const wrapped = publicError("Could not save.", 500);
wrapped.adminDetail = "db down";
assert.strictEqual(adminErrorDetail(wrapped), "Could not save. (db down)");

console.log("apiPublicError tests passed");
