// The portal's template routes and API-made templates: a delete that waits
// on a user update keeps templates added meanwhile, and an edit in the portal
// clears an API template's approved group IDs.
const assert = require("assert");
const http = require("http");
const express = require("express");

const settingsStore = require("../services/settings.service");
settingsStore.get = (_n, fallback) => fallback;
const templatesStore = require("../services/templates.service");
const agenciesSvc = require("../services/agencies.service");
const usersSvc = require("../services/users.service");
const auditSvc = require("../services/auditLog.service");

let LIST = [];
templatesStore.load = () => LIST;
templatesStore.save = (l) => {
  LIST = JSON.parse(JSON.stringify(l));
};
agenciesSvc.load = () => [{ suffix: "rcso", name: "Riverbend County Sheriff", groupPrefix: "RCSO" }];
agenciesSvc.save = () => {};
agenciesSvc.assertAgencyActiveBySuffix = () => {};
auditSvc.logEvent = () => {};

const router = require("../routes/templates.routes");

function request(server, method, path, body) {
  return new Promise((resolve, reject) => {
    const { port } = server.address();
    const data = body ? JSON.stringify(body) : null;
    const req = http.request(
      { host: "127.0.0.1", port, method, path, headers: data ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } : {} },
      (res) => {
        let buf = "";
        res.on("data", (c) => (buf += c));
        res.on("end", () => resolve({ status: res.statusCode, body: buf ? JSON.parse(buf) : null }));
      }
    );
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.authentikUser = { username: "matt", isGlobalAdmin: true, groups: ["authentik Admins"] };
    next();
  });
  app.use("/api/templates", router);
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    // Delete "Old" while an API template lands during the delete's await.
    LIST = [
      { name: "Old", agencySuffix: "rcso", role: "Team Member", groups: ["a"], isDefault: false },
      { name: "Keep", agencySuffix: "rcso", role: "Team Member", groups: ["b"], isDefault: false },
    ];
    usersSvc.bulkSetCurrentTemplateForAgencyUsers = async () => {
      LIST = [...LIST, { name: "From API", agencySuffix: "rcso", role: "Team Member", groups: ["c"], isDefault: false, approvedGroupIds: ["g3"] }];
      return { matched: 0, updated: 0 };
    };
    let r = await request(server, "DELETE", "/api/templates/0");
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(LIST.map((t) => t.name), ["Keep", "From API"], "API template kept");

    // Renamed while the delete waited: nothing removed, and the reply says
    // users were already moved off it.
    usersSvc.bulkSetCurrentTemplateForAgencyUsers = async () => {
      LIST = LIST.map((t) => (t.name === "Keep" ? { ...t, name: "Kept" } : t));
      return { matched: 2, updated: 2 };
    };
    r = await request(server, "DELETE", "/api/templates/0");
    assert.strictEqual(r.status, 409);
    assert.match(r.body.error, /2 updated/);
    assert.deepStrictEqual(LIST.map((t) => t.name), ["Kept", "From API"]);
    LIST[0].name = "Keep";

    // A portal edit clears approvedGroupIds (groups are now chosen by name).
    usersSvc.bulkSetCurrentTemplateForAgencyUsers = async () => ({ matched: 0, updated: 0 });
    usersSvc.syncUsersForTemplateSave = async () => ({ matched: 0, updated: 0 });
    r = await request(server, "PUT", "/api/templates/1", { name: "From API", agencySuffix: "rcso", role: "Team Member", groups: ["c", "d"] });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.ok(!("approvedGroupIds" in LIST[1]));
    assert.deepStrictEqual(LIST[1].groups, ["c", "d"]);
  } finally {
    server.close();
  }
  console.log("templatesRoutesApi tests passed");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
