// Runs the Caddyfile from docs/caddy.md in a pinned Caddy container in front of
// stub Authentik and portal servers, and checks that the proxy plus the
// Express guard never let forged X-Authentik-* headers or disguised /api/v1
// paths reach header-trusting routes.
//
// Skipped unless CADDY_TEST=1 (needs Docker). The Caddyfile is read from the
// docs so the docs and the test can't drift apart.

const assert = require("assert");
const fs = require("fs");
const http = require("http");
const path = require("path");
const { execFileSync } = require("child_process");
const express = require("express");

const { apiPathGuard } = require("../services/apiPathGuard");

if (process.env.CADDY_TEST !== "1") {
  console.log("caddyProxy.docker: skipped (CADDY_TEST not set)");
  process.exit(0);
}

// Pinned so a Caddy upgrade that changes path matching shows up as a test change.
const CADDY_IMAGE = process.env.CADDY_TEST_IMAGE || "caddy:2.11.9-alpine";
// Docker Desktop reaches host loopback through host.docker.internal; on Linux
// set CADDY_TEST_BIND=0.0.0.0 (or the bridge address).
const BIND = process.env.CADDY_TEST_BIND || "127.0.0.1";
const FORGED = "forged";

function docker(args, opts = {}) {
  return execFileSync("docker", args, { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], ...opts }).trim();
}

function caddyfileFromDocs(appPort, authPort) {
  const md = fs.readFileSync(path.join(__dirname, "..", "docs", "caddy.md"), "utf8");
  const m = md.match(/```(?:caddyfile)?\n([\s\S]*?)```/);
  assert.ok(m, "no Caddyfile code block in docs/caddy.md");
  let cf = m[1];
  const swaps = [
    ["auth.your-domain-here.com {", "http://auth.test {"],
    ["takportal.your-domain-here.com {", "http://:80 {"],
    ["192.168.1.100:9000", `host.docker.internal:${authPort}`],
    ["192.168.1.100:3000", `host.docker.internal:${appPort}`],
  ];
  for (const [from, to] of swaps) {
    assert.ok(cf.includes(from), `docs/caddy.md no longer contains "${from}"`);
    cf = cf.split(from).join(to);
  }
  return cf;
}

function authentikHeaders(h) {
  return Object.fromEntries(Object.entries(h).filter(([k]) => k.startsWith("x-authentik-")));
}

function listen(app) {
  const server = http.createServer(app);
  return new Promise((r) => server.listen(0, BIND, () => r(server)));
}

// Every request the stubs see, so the test can check what got through.
const seen = [];

// Stub Authentik: the outpost path, and forward_auth that accepts one cookie.
const authApp = express();
authApp.use((req, res) => {
  seen.push({ server: "auth", url: req.originalUrl, headers: authentikHeaders(req.headers) });
  if (req.path === "/outpost.goauthentik.io/auth/caddy") {
    if (String(req.headers.cookie || "").includes("session=valid")) {
      res.set("X-Authentik-Username", "alice");
      res.set("X-Authentik-Groups", "real-group");
      return res.status(200).end();
    }
    return res.status(401).json({ from: "auth", denied: true });
  }
  return res.json({ from: "outpost" });
});

// Stub portal in the same order as server.js: token API mount, guard, then
// routes that trust identity headers.
const portalApp = express();
portalApp.use("/api/v1", (req, res) => {
  seen.push({ server: "portal", route: "tokenapi", url: req.originalUrl, headers: authentikHeaders(req.headers) });
  res.json({ from: "tokenapi" });
});
portalApp.use(apiPathGuard);
portalApp.use((req, res) => {
  const headers = authentikHeaders(req.headers);
  seen.push({ server: "portal", route: "trusting", url: req.originalUrl, headers });
  res.json({ from: "trusting", user: headers["x-authentik-username"] || null });
});

let proxyPort;
function send(rawPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port: proxyPort, method: "GET", path: rawPath, headers: { Host: "takportal.test", ...headers } },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => {
          let body = null;
          try {
            body = JSON.parse(data);
          } catch (_) {}
          resolve({ status: res.statusCode, body });
        });
      }
    );
    req.setTimeout(10000, () => req.destroy(new Error(`timeout: ${rawPath}`)));
    req.on("error", reject);
    req.end();
  });
}

const forgedHeaders = {
  "X-Authentik-Username": FORGED,
  "X-Authentik-Groups": FORGED,
  "X-Authentik-Uid": FORGED,
  "x-authentik-email": FORGED,
  "X-Authentik-User-Id": FORGED,
  "X-Authentik-Userid": FORGED,
  "X-Authentik-User-Pk": FORGED,
  "X-Authentik-Name": FORGED,
  "X-Authentik-Display-Name": FORGED,
  "X-Authentik-Jwt": FORGED,
};

// Response came from somewhere other than a header-trusting route.
function notTrusting(r) {
  return r.body?.from !== "trusting";
}

function source(r) {
  if (r.body?.from) return r.body.from;
  return r.body?.error === "Bad request path." ? "guard" : "proxy";
}

async function waitForProxy() {
  for (let i = 0; i < 50; i++) {
    try {
      await send("/request-access");
      return;
    } catch (_) {
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  throw new Error("Caddy did not start");
}

let container = null;
let tmp = null;

(async () => {
  const authServer = await listen(authApp);
  const portalServer = await listen(portalApp);
  const cf = caddyfileFromDocs(portalServer.address().port, authServer.address().port);

  container = docker([
    "create",
    "--rm",
    "--add-host",
    "host.docker.internal:host-gateway",
    "-p",
    "127.0.0.1::80",
    CADDY_IMAGE,
    "caddy",
    "run",
    "--config",
    "/etc/caddy/Caddyfile",
    "--adapter",
    "caddyfile",
  ]);
  tmp = fs.mkdtempSync(path.join(require("os").tmpdir(), "caddy-test-"));
  fs.writeFileSync(path.join(tmp, "Caddyfile"), cf);
  docker(["cp", path.join(tmp, "Caddyfile"), `${container}:/etc/caddy/Caddyfile`]);
  docker(["start", container]);
  proxyPort = Number(docker(["port", container, "80/tcp"]).split("\n")[0].split(":").pop());
  await waitForProxy();
  console.log(`caddyProxy.docker: ${docker(["exec", container, "caddy", "version"]).split(" ")[0]}`);

  // Public routes: reach the portal, forged headers stripped.
  for (const p of ["/request-access", "/lookup", "/locate/abc", "/styles.css", "/branding/x.png", "/public/x"]) {
    const r = await send(p, forgedHeaders);
    assert.strictEqual(r.body?.from, "trusting", `${p} should reach the portal: ${JSON.stringify(r)}`);
    assert.strictEqual(r.body.user, null, `${p} kept a forged header`);
  }

  // Protected routes: forward_auth decides, and its headers replace forged ones.
  let r = await send("/users", forgedHeaders);
  assert.strictEqual(r.status, 401, `/users without a session: ${JSON.stringify(r)}`);
  r = await send("/users", { ...forgedHeaders, Cookie: "session=valid" });
  assert.strictEqual(r.body?.user, "alice", `/users with a session: ${JSON.stringify(r)}`);
  r = await send("/api/v10/x", forgedHeaders);
  assert.strictEqual(r.status, 401, "/api/v10 is not the token API");

  // Token API: canonical spellings reach the mount.
  for (const p of ["/api/v1", "/api/v1/", "/api/v1/me", "/API/V1/me", "/Api/v1/requests?x=1"]) {
    r = await send(p, forgedHeaders);
    assert.strictEqual(r.body?.from, "tokenapi", `${p}: ${JSON.stringify(r)}`);
  }

  // Disguised spellings: Caddy may skip forward_auth for them, so each must be
  // refused (by Caddy, Authentik or the guard) or land on the token API, never
  // on a header-trusting route.
  const DISGUISED = [
    "/api/v%31/me",
    "/api/v%2531/me",
    "/api/v%252531/me",
    "/api/%76%31",
    "/api/%76%31/",
    "/API/%56%31/me",
    "/api/v1%2fme",
    "/api/v1%2Fme",
    "/api%2fv1/me",
    "/api/v%ZZ/me",
    "/api/v1%/me",
    "/api/v%3/me",
    "/api//v1/me",
    "//api/v1/me",
    "/api///v1",
    "/api/./v1/me",
    "/api/v1/./me",
    "/x/../api/v1/me",
    "/api/v1/../v1/me",
    "/api/x/%2e%2e/v1/me",
    "/api/x/%2E%2E/v1/me",
    "/api/x/..%2fv1/me",
    "/api\\v1\\me",
    "/api/V1",
    "/api/v1;x/me",
    "/api/v1%00/me",
    "/api/v1%20/me",
    "/api/v1%09/me",
  ];
  // Caddy routes this around forward_auth and Express misses the mount; only
  // the guard stops it.
  r = await send("/api/v%31/me", forgedHeaders);
  assert.strictEqual(source(r), "guard", JSON.stringify(r));

  const results = [];
  for (const p of DISGUISED) {
    for (const extra of [{}, { Cookie: "session=valid" }]) {
      r = await send(p, { ...forgedHeaders, ...extra });
      results.push(`${r.status} ${source(r)} ${extra.Cookie ? "session " : ""}${p}`);
      // With a real session, the trusting route may serve it as alice; without
      // one, nothing may.
      if (!extra.Cookie) assert.ok(notTrusting(r), `${p} reached a trusting route: ${JSON.stringify(r)}`);
      else if (r.body?.from === "trusting") assert.strictEqual(r.body.user, "alice", p);
    }
  }

  // Dot segments out of a public prefix must not escape forward_auth.
  const PUBLIC_ESCAPES = [
    "/request-access/../users",
    "/request-access/%2e%2e/users",
    "/request-access%2f..%2fusers",
    "/lookup/../api/users",
    "/public/..%2f..%2fusers",
    "/styles.css/../users",
    "/locate/x/../../users",
    "/branding/%2e%2e/%2e%2e/users",
    "/request-access/..;/users",
  ];
  for (const p of PUBLIC_ESCAPES) {
    r = await send(p, forgedHeaders);
    results.push(`${r.status} ${source(r)} ${p}`);
    if (r.body?.from === "trusting") assert.strictEqual(r.body.user, null, `${p} kept a forged header`);
  }

  // The outpost path is proxied to Authentik; forged headers are stripped there too.
  await send("/outpost.goauthentik.io/start", forgedHeaders);

  // Whatever the route, no stub ever saw a forged identity header.
  for (const s of seen) {
    for (const [k, v] of Object.entries(s.headers)) {
      assert.ok(!String(v).includes(FORGED), `${s.server} ${s.url} received forged ${k}: ${v}`);
    }
  }

  if (process.env.CADDY_TEST_VERBOSE === "1") console.log(results.join("\n"));
  console.log("caddyProxy.docker tests passed");
})()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => {
    if (container) {
      try {
        // rm -f also removes a container that was created but never started.
        docker(["rm", "-f", container]);
      } catch (_) {}
    }
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
    process.exit(process.exitCode || 0);
  });
