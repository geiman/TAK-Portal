const assert = require("assert");
const http = require("http");
const express = require("express");

const { apiPathGuard, isApiV1MountPath, isDisguisedApiV1Path, normalizePath } = require("../services/apiPathGuard");
const apiTokens = require("../services/apiTokens.service");
const apiTokenAuth = require("../services/apiTokenAuth.middleware");

// --- normalization ---
assert.strictEqual(normalizePath("/api//v1/./me"), "/api/v1/me");
assert.strictEqual(normalizePath("/x/../api/v1"), "/api/v1");
assert.strictEqual(normalizePath("/api/v%31/me?x=1"), "/api/v1/me");
assert.strictEqual(normalizePath("/groups/50%"), "/groups/50%");
assert.strictEqual(normalizePath("/groups/%E2%9C%93"), "/groups/%E2%9C%93");

// --- the raw mount uses Express's own rule ---
for (const p of ["/api/v1", "/api/v1/", "/api/v1/me", "/API/V1/me"]) assert.ok(isApiV1MountPath(p), p);
for (const p of ["/api/v10", "/api/v1x/me", "/api/v", "/api/users"]) assert.ok(!isApiV1MountPath(p), p);

// --- disguised spellings Caddy would route around forward_auth ---
const DISGUISED = [
  "/api/v%31/me",
  "/api/v%2531/me",
  "/api/%76%31",
  "/api//v1/me",
  "//api/v1/me",
  "/api/./v1/me",
  "/x/../api/v1/me",
  "/api/users/123%2F..%2F..%2Fv1%2Fx/portal-role",
  "/api/v1%2Fme",
  "/api\\v1\\me",
  "/API/%56%31",
];
for (const p of DISGUISED) assert.ok(isDisguisedApiV1Path(p), p);
for (const p of ["/api/users/123/portal-role", "/api/v10/x", "/groups/50%", "/request-access"]) {
  assert.ok(!isDisguisedApiV1Path(p), p);
}

(async () => {
  // Same order as server.js: skip global parser for /api/v1, token auth,
  // small parser, token API, guard, then a route that trusts headers.
  const app = express();
  const parseJsonBody = express.json({ limit: "25mb" });
  app.use((req, res, next) => (isApiV1MountPath(req.path) ? next() : parseJsonBody(req, res, next)));
  app.use(
    "/api/v1",
    apiTokenAuth,
    express.json({ limit: "1mb" }),
    (err, req, res, next) => {
      const tooLarge = err?.type === "entity.too.large";
      res.status(tooLarge ? 413 : 400).json({ error: tooLarge ? "too large" : "bad json" });
    },
    (req, res) => res.json({ api: true, size: JSON.stringify(req.body || {}).length })
  );
  app.use(apiPathGuard);
  app.use((req, res) => res.json({ trustedHeaderUser: req.headers["x-authentik-username"] || null }));

  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();

  // Raw http so dot segments and double slashes reach the server as sent.
  function send(method, path, { headers = {}, body } = {}) {
    return new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => {
          let json = null;
          try {
            json = JSON.parse(data);
          } catch (_) {}
          resolve({ status: res.statusCode, body: json });
        });
      });
      req.on("error", reject);
      if (body) req.write(body);
      req.end();
    });
  }

  const forged = { "X-Authentik-Username": "akadmin", "X-Authentik-Groups": "authentik Admins" };
  for (const p of DISGUISED) {
    const r = await send("GET", p, { headers: forged });
    assert.strictEqual(r.status, 400, `${p} -> ${r.status} ${JSON.stringify(r.body)}`);
  }
  // Normal paths are untouched.
  let r = await send("GET", "/api/users/123/portal-role", { headers: forged });
  assert.strictEqual(r.status, 200);
  r = await send("GET", "/api/v10/x");
  assert.strictEqual(r.status, 200);

  // No token: 401 before any body is read, however big.
  const big = JSON.stringify({ users: [{ pad: "x".repeat(3 * 1024 * 1024) }] });
  r = await send("POST", "/api/v1/users/validate", {
    headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(big) },
    body: big,
  });
  assert.strictEqual(r.status, 401);

  // With a valid token: 1 MB limit applies, small bodies are parsed.
  const gen = apiTokens.generateToken();
  const savedFind = apiTokens.findActiveToken;
  const savedTouch = apiTokens.touchToken;
  apiTokens.findActiveToken = async (t) =>
    t === gen.token ? { id: gen.id, name: "t", all_agencies: true, agency_suffixes: [] } : null;
  apiTokens.touchToken = () => {};
  const auth = { "Content-Type": "application/json", Authorization: `Bearer ${gen.token}` };
  r = await send("POST", "/api/v1/users/validate", {
    headers: { ...auth, "Content-Length": Buffer.byteLength(big) },
    body: big,
  });
  assert.strictEqual(r.status, 413);
  const small = JSON.stringify({ users: [{ firstName: "A" }] });
  r = await send("POST", "/api/v1/users/validate", {
    headers: { ...auth, "Content-Length": Buffer.byteLength(small) },
    body: small,
  });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.api, true);
  assert.strictEqual(r.body.size, small.length);
  r = await send("POST", "/api/v1/users/validate", { headers: { ...auth, "Content-Length": 5 }, body: "{bad}" });
  assert.strictEqual(r.status, 400);
  apiTokens.findActiveToken = savedFind;
  apiTokens.touchToken = savedTouch;

  server.close();
  console.log("apiPathGuard tests passed");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
