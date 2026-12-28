/**
 * API Tokens page: permissions are on/off switches beside their labels, the
 * agency list is a searchable picker like the Templates group picker and names
 * what is selected, Name and Expires share one grid row, and the intro is one
 * sentence. Revoked tokens hide behind a Show revoked switch. The API Requests
 * page has a one-sentence intro and a switch, not a checkbox, for older requests.
 */
"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const ejs = require("ejs");

const file = path.join(__dirname, "..", "views", "api-tokens.ejs");
const src = fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");

// Every permission the create request sends has its own switch.
const PERMS = ["allAgencies", "canCreateAgencies", "canCreateMutualAid", "canCreateGroups", "canCreateTemplates", "canSetDefaultTemplate", "canUseSharedGroups", "canAssignGroups", "canCreateSharedGroups", "canAssignSharedGroups"];
for (const p of PERMS) {
  assert.match(src, new RegExp(`class="settings-toggle is-off" data-perm="${p}" aria-pressed="false"`), `${p} is a switch`);
  if (p !== "allAgencies") assert.match(src, new RegExp(`${p}: [^\\n]*isOn\\("${p}"\\)`), `${p} is sent from its switch`);
}
assert.match(src, /const all = isOn\("allAgencies"\);[\s\S]*allAgencies: all,/, "allAgencies is sent from its switch");
assert.doesNotMatch(src, /apit-checks|id="apitAll"/, "old checkbox row is gone");

// Dependent switches lock off when their prerequisite is off, and are only sent with it.
assert.match(src, /setLocked\("canCreateAgencies", !all\)/);
assert.match(src, /setLocked\("canSetDefaultTemplate", !isOn\("canCreateTemplates"\)\)/);
assert.match(src, /setLocked\("canUseSharedGroups", !isOn\("canCreateTemplates"\)\)/);
assert.match(src, /canUseSharedGroups: isOn\("canCreateTemplates"\) && isOn\("canUseSharedGroups"\)/);
assert.match(src, /setLocked\("canAssignSharedGroups", !isOn\("canAssignGroups"\)\)/);
assert.match(src, /canAssignSharedGroups: isOn\("canAssignGroups"\) && isOn\("canAssignSharedGroups"\)/);
assert.match(src, /canCreateAgencies: all && isOn\("canCreateAgencies"\)/);
assert.match(src, /canSetDefaultTemplate: isOn\("canCreateTemplates"\) && isOn\("canSetDefaultTemplate"\)/);

// Agency picker: search, Select All, Clear, one row per agency, and a line naming the picks.
for (const id of ["apitAgencySearch", "apitSelectAll", "apitClearAll", "apitAgencyList", "apitAgencyCount"]) {
  assert.match(src, new RegExp(`id="${id}"`), `${id} present`);
}
assert.match(src, /"Selected \(" \+ picked\.length \+ "\): " \+ picked\.join/);
assert.match(src, /\.apit-perms \{ margin-top: 8px; max-width: 340px; \}/, "one capped column on phones");
assert.match(src, /@media \(min-width: 641px\) \{ \.apit-perms \{ column-count: 2; column-gap: 32px; max-width: 712px; \} \}/, "two balanced, capped columns above phone width");
assert.match(src, /\.apit-perm \{[^}]*break-inside: avoid/, "a switch row never splits across columns");
assert.match(src, /\.apit-perm \{ max-width: 340px;/, "All agencies row is capped too");
assert.match(src, /\.apit-item \{[^}]*flex-direction: row/, "checkbox sits beside the agency name");
assert.match(src, /\.apit-item:hover \{ background: var\(--hover\); \}/, "hover follows the theme");
assert.match(src, /\.apit-item \.apit-abbr[^\n]*\n\s*@media \(max-width: 640px\) \{\s*\.apit-pick-bar \{ flex-wrap: wrap; \}\s*\.apit-pick-bar input \{ flex: 1 1 100%; \}/, "search bar stacks on phones, after the base rules");

// Name and Expires in one top-aligned grid row.
assert.match(src, /<div class="grid2" style="align-items:start;">\s*<label>Name/);

// One-sentence intro.
const intro = src.match(/<p class="apit-hint" style="margin:-4px 0 14px;">([\s\S]*?)<\/p>/);
assert.ok(intro, "intro present");
assert.strictEqual((intro[1].replace(/<[^>]+>/g, "").match(/\./g) || []).length, 1, "intro is one sentence");

// Agency names are escaped.
const html = ejs.render(src.replace(/<%- include\([^)]*\) %>/g, ""), {
  agencies: [{ name: "<b>Bad</b>", abbreviation: "X\"Y", suffix: "bad" }],
});
assert.ok(!html.includes("<b>Bad</b>") && html.includes("&lt;b&gt;Bad&lt;/b&gt;"), "agency name escaped");
assert.ok(html.includes("X&#34;Y"), "abbreviation escaped");

// Revoked tokens are hidden until the Show revoked switch, which sits beside its label, is on.
assert.match(src, /<label class="apit-filter" for="apitShowRevoked">\s*<span id="apitShowRevokedText">Show revoked<\/span>\s*<button type="button" class="settings-toggle is-off" id="apitShowRevoked" aria-pressed="false">/);
assert.match(src, /const shown = showRevoked\(\) \? tokens : tokens\.filter\(\(t\) => t\.status !== "revoked"\)/);
assert.match(src, /const rows = shown\.map\(/, "only the shown tokens are rendered");
assert.match(src, /\.apit-filter \{[^}]*flex-direction: row/, "switch beside its label, not under it");

// API Requests page: one-sentence intro and a switch beside its label instead of a checkbox.
const req = fs.readFileSync(path.join(__dirname, "..", "views", "api-requests.ejs"), "utf8").replace(/\r\n/g, "\n");
const reqIntro = req.match(/<p class="apir-intro">([\s\S]*?)<\/p>/);
assert.ok(reqIntro, "requests intro present");
assert.strictEqual((reqIntro[1].replace(/<[^>]+>/g, "").match(/\./g) || []).length, 1, "requests intro is one sentence");
assert.doesNotMatch(req, /type="checkbox" id="apirAll"/, "old checkbox is gone");
assert.match(req, /<label class="apir-filter" for="apirAll">\s*<span>Show finished and older requests<\/span>\s*<button type="button" class="settings-toggle is-off" id="apirAll" aria-pressed="false">/);
assert.match(req, /\.apir-filter \{[^}]*flex-direction: row/, "switch beside its label, not under it");
assert.match(req, /showAll\(\) \? "\?status=all" : ""/, "the switch drives the list filter");
assert.match(req, /g\.description \? " " \+ esc\(g\.description\)/, "agency approval shows each new group's description, escaped");
assert.match(req, /p\.shared \? '<div class="apir-warn">Shared group/, "adding to a shared group is flagged for the approver");
assert.match(req, /create_shared_group: "Create shared group"/);
assert.match(reqIntro[1], /the token can run it once/, "says the token runs it, not the approval");

// Run each page's script against a small fake DOM to prove the switches filter.
function fakePage(html, fetchItems) {
  const els = new Map();
  const el = () => {
    const listeners = {};
    const attrs = {};
    const node = {
      style: {}, dataset: {}, textContent: "", innerHTML: "", value: "", checked: false, disabled: false,
      classList: { toggle() {}, add() {}, remove() {} },
      getAttribute: (k) => (k in attrs ? attrs[k] : null),
      setAttribute: (k, v) => { attrs[k] = String(v); },
      addEventListener: (t, f) => { (listeners[t] = listeners[t] || []).push(f); },
      dispatchEvent() {}, reset() {}, scrollIntoView() {},
      closest: () => el(),
      click: () => (listeners.click || []).forEach((f) => f({ target: node })),
    };
    return node;
  };
  const get = (key) => { if (!els.has(key)) els.set(key, el()); return els.get(key); };
  const urls = [];
  const timers = [];
  const ctx = {
    document: { getElementById: get, querySelector: get, querySelectorAll: () => [] },
    fetch: async (u) => { urls.push(u); return { ok: true, json: async () => ({ items: fetchItems(u) }) }; },
    setInterval: (f) => timers.push(f),
    confirm: () => true, alert() {}, Event: function () {}, console,
  };
  const script = html.match(/<script>([\s\S]*?)<\/script>\s*<\/div>\s*<\/body>/)[1];
  require("vm").runInNewContext(script, ctx);
  return { get, urls, timers };
}
const tick = () => new Promise((r) => setImmediate(r));

(async () => {
  const tokens = [
    { id: "a", name: "Live token", status: "active", agencySuffixes: [] },
    { id: "b", name: "Old token", status: "revoked", agencySuffixes: [] },
  ];
  const tp = fakePage(html, () => tokens);
  await tick();
  assert.ok(tp.get("apitRows").innerHTML.includes("Live token"), "active token shown");
  assert.ok(!tp.get("apitRows").innerHTML.includes("Old token"), "revoked token hidden by default");
  assert.strictEqual(tp.get("apitShowRevokedText").textContent, "Show revoked (1)");
  tp.get("apitShowRevoked").click();
  assert.ok(tp.get("apitRows").innerHTML.includes("Old token"), "switch on shows revoked tokens");
  tp.get("apitShowRevoked").click();
  assert.ok(!tp.get("apitRows").innerHTML.includes("Old token"), "switch off hides them again");
  const onlyRevoked = fakePage(html, () => [tokens[1]]);
  await tick();
  assert.match(onlyRevoked.get("apitRows").innerHTML, /No active tokens\./, "empty state when everything is revoked");

  const rp = fakePage(ejs.render(req.replace(/<%- include\([^)]*\) %>/g, ""), {}), () => []);
  await tick();
  assert.deepStrictEqual(rp.urls, ["/api/settings/api-requests"], "pending requests by default");
  rp.get("apirAll").click();
  await tick();
  assert.strictEqual(rp.urls[1], "/api/settings/api-requests?status=all", "switch on asks for all requests");
  rp.timers[0]();
  await tick();
  assert.strictEqual(rp.urls[2], "/api/settings/api-requests?status=all", "the 15s refresh keeps the filter");

  console.log("apiTokensPage tests passed");
})().catch((e) => { console.error(e); process.exit(1); });
