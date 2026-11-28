const assert = require("assert");
const http = require("http");
const express = require("express");

const settingsStore = require("../services/settings.service");
settingsStore.get = (name, fallback) => (name === "TAK_PORTAL_PUBLIC_URL" ? "https://portal.example.org/" : fallback);
const { requireSameOrigin } = require("../services/sameOrigin.middleware");

(async () => {
  const app = express();
  app.use(express.json());
  app.use(requireSameOrigin);
  app.all("/x", (req, res) => res.json({ ok: true }));
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  const send = async (method, headers = {}, body = "{}") => {
    const r = await fetch(`http://127.0.0.1:${port}/x`, { method, headers, body: method === "GET" ? undefined : body });
    return r.status;
  };
  const json = { "Content-Type": "application/json" };

  try {
    assert.strictEqual(await send("GET"), 200, "reads pass");
    assert.strictEqual(await send("POST", { ...json, "Sec-Fetch-Site": "same-origin" }), 200);
    assert.strictEqual(await send("POST", { ...json, "Sec-Fetch-Site": "cross-site" }), 403);
    assert.strictEqual(await send("POST", { ...json, "Sec-Fetch-Site": "same-site" }), 403);
    assert.strictEqual(await send("POST", { ...json, Origin: "https://portal.example.org" }), 200, "configured public URL");
    // With a public URL configured, the Host header isn't trusted.
    assert.strictEqual(await send("POST", { ...json, Origin: `http://127.0.0.1:${port}` }), 403, "host fallback off when configured");
    assert.strictEqual(await send("POST", { ...json, Origin: "https://evil.example" }), 403);
    assert.strictEqual(await send("POST", { ...json, Origin: "null" }), 403);
    assert.strictEqual(await send("POST", json), 403, "no Origin and no Sec-Fetch-Site");
    // A cross-site form post can't set a JSON content type without a preflight.
    assert.strictEqual(
      await send("POST", { "Content-Type": "application/x-www-form-urlencoded", "Sec-Fetch-Site": "same-origin" }, "a=1"),
      403
    );
    assert.strictEqual(await send("POST", { "Content-Type": "text/plain", Origin: "https://portal.example.org" }, "{}"), 403);
    // Without one, the request's own host is accepted.
    settingsStore.get = (name, fallback) => fallback;
    assert.strictEqual(await send("POST", { ...json, Origin: `http://127.0.0.1:${port}` }), 200, "same host");
    assert.strictEqual(await send("POST", { ...json, Origin: "https://evil.example" }), 403);
  } finally {
    server.close();
  }
  console.log("sameOrigin tests passed");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
