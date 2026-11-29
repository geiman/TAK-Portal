/**
 * API Tokens page: permissions are on/off switches beside their labels, the
 * agency list is a searchable picker like the Templates group picker and names
 * what is selected, Name and Expires share one grid row, and the intro is one
 * sentence.
 */
"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const ejs = require("ejs");

const file = path.join(__dirname, "..", "views", "api-tokens.ejs");
const src = fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");

// Every permission the create request sends has its own switch.
const PERMS = ["allAgencies", "canCreateAgencies", "canCreateMutualAid", "canCreateGroups", "canCreateTemplates", "canSetDefaultTemplate", "canAssignGroups"];
for (const p of PERMS) {
  assert.match(src, new RegExp(`class="settings-toggle is-off" data-perm="${p}" aria-pressed="false"`), `${p} is a switch`);
  if (p !== "allAgencies") assert.match(src, new RegExp(`${p}: [^\\n]*isOn\\("${p}"\\)`), `${p} is sent from its switch`);
}
assert.match(src, /const all = isOn\("allAgencies"\);[\s\S]*allAgencies: all,/, "allAgencies is sent from its switch");
assert.doesNotMatch(src, /apit-checks|id="apitAll"/, "old checkbox row is gone");

// Dependent switches lock off when their prerequisite is off, and are only sent with it.
assert.match(src, /setLocked\("canCreateAgencies", !all\)/);
assert.match(src, /setLocked\("canSetDefaultTemplate", !isOn\("canCreateTemplates"\)\)/);
assert.match(src, /canCreateAgencies: all && isOn\("canCreateAgencies"\)/);
assert.match(src, /canSetDefaultTemplate: isOn\("canCreateTemplates"\) && isOn\("canSetDefaultTemplate"\)/);

// Agency picker: search, Select All, Clear, one row per agency, and a line naming the picks.
for (const id of ["apitAgencySearch", "apitSelectAll", "apitClearAll", "apitAgencyList", "apitAgencyCount"]) {
  assert.match(src, new RegExp(`id="${id}"`), `${id} present`);
}
assert.match(src, /"Selected \(" \+ picked\.length \+ "\): " \+ picked\.join/);
assert.match(src, /\.apit-perms \{[^}]*grid-auto-flow: column; grid-template-rows: repeat\(4, auto\); grid-auto-columns: minmax\(0, 340px\)/, "columns fill four deep and are capped so the switch sits near its label");
assert.match(src, /@media \(max-width: 640px\) \{ \.apit-perms \{ grid-auto-flow: row; grid-template-rows: none;[^}]*grid-template-columns: 1fr; \} \}/, "one column on phones");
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

console.log("apiTokensPage tests passed");
