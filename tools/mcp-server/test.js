// Offline tests: node test.js
import assert from "node:assert";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { createRequire } from "node:module";
import ExcelJS from "exceljs";
const require_ = createRequire(import.meta.url);
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

process.env.TAK_PORTAL_MCP_NO_MAIN = "1";
const { buildServer } = await import("./server.js");
const { createPortalClient, checkPortalUrl } = await import("./client.js");
const { parseDelimited, readSpreadsheet, checkZip, LIMITS } = await import("./sheets.js");

// --- client config checks and request shape ---
assert.throws(() => createPortalClient({ baseUrl: "", token: "tpk_x" }), /TAK_PORTAL_URL/);
assert.throws(() => createPortalClient({ baseUrl: "https://p", token: "nope" }), /TAK_PORTAL_TOKEN/);
// The token only travels over https, except to this machine.
for (const ok of [
  "https://portal.example.org", "http://localhost:3000", "http://127.0.0.1:3000", "http://[::1]:3000",
  "http://portal.localhost", "http://localhost.:3000", "http://[::ffff:127.0.0.1]:3000", "http://2130706433/",
]) {
  assert.doesNotThrow(() => checkPortalUrl(ok), ok);
}
for (const bad of [
  "http://portal.example.org", "http://10.0.0.5", "http://localhost.example.org", "ftp://portal",
  "https://u:p@portal.example.org", "portal.example.org", "http://[::ffff:10.0.0.5]/", "http://128.0.0.1/",
]) {
  assert.throws(() => checkPortalUrl(bad), /TAK_PORTAL_URL/, bad);
}
assert.throws(() => createPortalClient({ baseUrl: "http://portal.example.org", token: "tpk_x" }), /https/);
const seen = [];
const fakeFetch = async (url, init) => {
  seen.push({ url, init });
  if (url.endsWith("/redirect")) return new Response("", { status: 302 });
  return new Response(JSON.stringify({ ok: 1 }), { status: 200 });
};
const c = createPortalClient({ baseUrl: "https://portal.test/", token: "tpk_abc", fetchImpl: fakeFetch });
await c.requestUsers([{ badge: "1" }]);
assert.strictEqual(seen[0].url, "https://portal.test/api/v1/users/validate");
assert.strictEqual(seen[0].init.headers.Authorization, "Bearer tpk_abc");
assert.deepStrictEqual(JSON.parse(seen[0].init.body), { users: [{ badge: "1" }] });
await c.executeRequest("a".repeat(32));
assert.strictEqual(seen[1].url, `https://portal.test/api/v1/requests/${"a".repeat(32)}/execute`);
assert.strictEqual(seen[1].init.method, "POST");
await c.requestStatus("b".repeat(32));
assert.strictEqual(seen[2].init.method, "GET");
const redirecting = createPortalClient({
  baseUrl: "https://portal.test",
  token: "tpk_abc",
  fetchImpl: async () => new Response("", { status: 302 }),
});
await assert.rejects(redirecting.me(), /redirected/);
const failing = createPortalClient({
  baseUrl: "https://portal.test",
  token: "tpk_abc",
  fetchImpl: async () => new Response(JSON.stringify({ error: "nope" }), { status: 403 }),
});
await assert.rejects(failing.me(), /nope/);

// --- spreadsheets ---
assert.deepStrictEqual(parseDelimited('a,b\n"x, y","he said ""hi"""\r\n\n1,2'), [
  ["a", "b"],
  ["x, y", 'he said "hi"'],
  ["1", "2"],
]);
const root = await fs.mkdtemp(path.join(os.tmpdir(), "tpmcp-"));
const dir = path.join(root, "files");
await fs.mkdir(dir);
process.env.TAK_PORTAL_FILES_DIR = dir;
const wb = new ExcelJS.Workbook();
const ws = wb.addWorksheet("Roster");
ws.addRow(["Badge", "First", "Last", "Email"]);
ws.addRow([1001, "John", "Doe", { text: "john@example.org", hyperlink: "mailto:john@example.org" }]);
ws.addRow([1002, "Jane", "Smith", ""]);
const xlsx = path.join(dir, "roster.xlsx");
await wb.xlsx.writeFile(xlsx);
const sheet = await readSpreadsheet(xlsx);
assert.strictEqual(sheet.sheet, "Roster");
assert.deepStrictEqual(sheet.headers, ["Badge", "First", "Last", "Email"]);
assert.deepStrictEqual({ ...sheet.rows[0] }, { Badge: "1001", First: "John", Last: "Doe", Email: "john@example.org" });
assert.strictEqual(Object.getPrototypeOf(sheet.rows[0]), null, "rows have no prototype");
assert.strictEqual(sheet.rows.length, 2);
const csv = path.join(dir, "r.csv");
await fs.writeFile(csv, "﻿badge,email\n7,a@b.c\n");
assert.deepStrictEqual((await readSpreadsheet(csv)).rows.map((r) => ({ ...r })), [{ badge: "7", email: "a@b.c" }]);
// A relative path is relative to the files folder.
assert.strictEqual((await readSpreadsheet("r.csv")).rows.length, 1);
await fs.writeFile(path.join(dir, "old.xls"), "x");
await assert.rejects(readSpreadsheet(path.join(dir, "old.xls")), /save as \.xlsx/);

// --- path containment ---
await fs.writeFile(path.join(root, "secret.csv"), "a\n1\n");
await fs.writeFile(path.join(dir, "notes.txt"), "a\n1\n");
await assert.rejects(readSpreadsheet(path.join(root, "secret.csv")), /Only files inside/);
await assert.rejects(readSpreadsheet("../secret.csv"), /Only files inside/);
await assert.rejects(readSpreadsheet(`files/../../${path.basename(root)}/secret.csv`), /Only files inside|ENOENT/);
await assert.rejects(readSpreadsheet("/etc/passwd"), /Only files inside/);
await assert.rejects(readSpreadsheet("notes.txt"), /Unsupported file type/);
await assert.rejects(readSpreadsheet(""), /required/);
await fs.symlink(path.join(root, "secret.csv"), path.join(dir, "link.csv"));
await assert.rejects(readSpreadsheet("link.csv"), /Symbolic links/);
await fs.symlink(root, path.join(dir, "up"));
await assert.rejects(readSpreadsheet("up/secret.csv"), /Symbolic links/);
await assert.rejects(readSpreadsheet("r.csv", { baseDir: "" }), /TAK_PORTAL_FILES_DIR/);
// A hard link to a file outside the folder is refused.
await fs.link(path.join(root, "secret.csv"), path.join(dir, "hard.csv"));
await assert.rejects(readSpreadsheet("hard.csv"), /hard link/);
// The folder's real spelling works too (macOS /var vs /private/var).
assert.strictEqual((await readSpreadsheet(path.join(await fs.realpath(dir), "r.csv"))).rows.length, 1);

// --- headers and limits ---
await fs.writeFile(path.join(dir, "h.csv"), "__proto__,Email,Email,,constructor\nx,a@b.c,c@d.e,y,z\n");
const h = await readSpreadsheet("h.csv");
assert.deepStrictEqual(h.headers, ["__proto__", "Email", "Email (2)", "column4", "constructor"]);
// A header spelled like a generated one doesn't overwrite it.
await fs.writeFile(path.join(dir, "h2.csv"), "Email,Email,Email (2),column4,\n1,2,3,4,5\n");
const h2 = await readSpreadsheet("h2.csv");
assert.strictEqual(new Set(h2.headers).size, 5, h2.headers.join("|"));
assert.deepStrictEqual(Object.values({ ...h2.rows[0] }), ["1", "2", "3", "4", "5"]);
assert.strictEqual(h.rows[0]["__proto__"], "x");
assert.strictEqual({}.polluted, undefined);
const wide = Array.from({ length: LIMITS.maxColumns + 5 }, (_, i) => `c${i}`).join(",");
await fs.writeFile(path.join(dir, "wide.csv"), `${wide}\n${"x".repeat(LIMITS.maxCellChars + 50)}\n`);
const w = await readSpreadsheet("wide.csv");
assert.strictEqual(w.headers.length, LIMITS.maxColumns);
assert.ok(w.columnsTruncated && w.cellsTruncated);
assert.strictEqual(w.rows[0].c0.length, LIMITS.maxCellChars);
await fs.writeFile(path.join(dir, "long.csv"), "a\n" + "1\n".repeat(LIMITS.maxRows + 10));
const lg = await readSpreadsheet("long.csv");
assert.strictEqual(lg.rows.length, LIMITS.maxRows);
assert.strictEqual(lg.truncated, true);
await fs.writeFile(path.join(dir, "big.csv"), Buffer.alloc(LIMITS.maxFileBytes + 1, 97));
await assert.rejects(readSpreadsheet("big.csv"), /larger than/);

// --- zip checks ---
// Builds a zip; `claim` lets an entry declare a size other than its real one.
function makeZip(entries, { declaredCount, trailing } = {}) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name);
    const localName = Buffer.from(e.localName ?? e.name);
    const extra = e.extra || Buffer.alloc(0);
    const data = e.method === 0 ? e.data : zlib.deflateRawSync(e.data);
    const size = e.claim ?? e.data.length;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(e.flags || 0, 6);
    lh.writeUInt16LE(e.method ?? 8, 8);
    lh.writeUInt32LE(data.length, 18);
    lh.writeUInt32LE(size, 22);
    lh.writeUInt16LE(localName.length, 26);
    lh.writeUInt16LE(extra.length, 28);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(e.flags || 0, 8);
    ch.writeUInt16LE(e.method ?? 8, 10);
    ch.writeUInt32LE(data.length, 20);
    ch.writeUInt32LE(size, 24);
    ch.writeUInt16LE(name.length, 28);
    ch.writeUInt16LE(extra.length, 30);
    ch.writeUInt32LE(offset, 42);
    locals.push(lh, localName, extra, data);
    centrals.push(ch, name, extra);
    offset += 30 + localName.length + extra.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(declaredCount ?? entries.length, 8);
  eocd.writeUInt16LE(declaredCount ?? entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd, ...(trailing ? [trailing] : [])]);
}
const zeros = Buffer.alloc(5 * 1024 * 1024);
assert.doesNotThrow(() => checkZip(makeZip([{ name: "a.xml", data: Buffer.from("<a/>") }])));
// Bomb that lies about its size: refused without expanding past the claim.
assert.throws(() => checkZip(makeZip([{ name: "a.xml", data: zeros, claim: 100 }])), /larger than it claims/);
// Honest but too big.
assert.throws(
  () => checkZip(makeZip([{ name: "a.xml", data: zeros }]), { ...LIMITS, maxOtherEntryBytes: 1024 * 1024 }),
  /too large/
);
assert.throws(
  () => checkZip(makeZip(Array.from({ length: 3 }, (_, i) => ({ name: `${i}.xml`, data: zeros }))), { ...LIMITS, maxTotalBytes: 10 * 1024 * 1024 }),
  /too large when unpacked/
);
assert.throws(
  () => checkZip(makeZip(Array.from({ length: 5 }, (_, i) => ({ name: `${i}`, data: Buffer.from("x") }))), { ...LIMITS, maxZipEntries: 4 }),
  /more than 4 entries/
);
assert.throws(() => checkZip(makeZip([{ name: "a", data: Buffer.from("x"), flags: 1 }])), /encrypted/);
assert.doesNotThrow(() => checkZip(makeZip([{ name: "empty", data: Buffer.alloc(0) }, { name: "dir/", data: Buffer.alloc(0), method: 0 }])));
assert.throws(() => checkZip(makeZip([{ name: "a", data: Buffer.from("x"), claim: 0xffffffff }])), /zip64/);
assert.throws(() => checkZip(Buffer.from("not a zip at all, just text")), /no zip directory/);
// Declares one entry but the directory holds two (JSZip would read both).
assert.throws(
  () => checkZip(makeZip([{ name: "a.xml", data: Buffer.from("<a/>") }, { name: "b.xml", data: zeros, claim: 10 }], { declaredCount: 1 })),
  /bad zip directory/
);
assert.throws(() => checkZip(makeZip([{ name: "a.xml", data: Buffer.from("x") }], { trailing: Buffer.from("junk") })), /after the zip directory/);
assert.throws(() => checkZip(makeZip([{ name: "a.xml", data: Buffer.from("x") }, { name: "A.XML", data: Buffer.from("y") }])), /duplicate/);
// The name JSZip uses (local header) must be the one that was checked.
assert.throws(
  () => checkZip(makeZip([{ name: "docProps/a.xml", localName: "xl/worksheets/sheet1.xml", data: Buffer.from("x") }])),
  /names don't match/
);
// Names JSZip would rewrite (dot segments, leading slash, backslash, empty
// parts) are refused, so the sheet count can't be dodged by renaming.
for (const bad of ["cover1/../xl/worksheets/sheet1.xml", "./xl/workbook.xml", "/xl/workbook.xml", "xl\\workbook.xml", "xl//workbook.xml", "xl/./a.xml", ".."]) {
  assert.throws(() => checkZip(makeZip([{ name: bad, data: Buffer.from("x") }])), /not a plain path/, bad);
}
assert.throws(
  () => checkZip(makeZip(Array.from({ length: LIMITS.maxSheets + 1 }, (_, i) => ({ name: `cover${i}/../xl/worksheets/sheet${i + 1}.xml`, data: Buffer.from("<x/>") })))),
  /not a plain path/
);
assert.doesNotThrow(() => checkZip(makeZip([{ name: "xl/", data: Buffer.alloc(0), method: 0 }, { name: "xl/.rels.xml", data: Buffer.from("x") }])));
// ExcelJS loads any path containing xl/worksheets/sheetN.xml as a sheet, so
// nested copies count toward the sheet limit and get the sheet size cap.
assert.throws(
  () => checkZip(makeZip(Array.from({ length: LIMITS.maxSheets + 1 }, (_, i) => ({ name: `xl/a${i}/xl/worksheets/sheet${i + 1}.xml`, data: Buffer.from("<x/>") })))),
  /more than 20 sheets/
);
assert.throws(
  () => checkZip(makeZip([{ name: "x/xl/worksheets/sheet1.xml.bak", data: zeros }]), { ...LIMITS, maxSheetXmlBytes: 1024 * 1024 }),
  /a sheet is too large/
);
const unicodePath = Buffer.alloc(4 + 5 + 3);
unicodePath.writeUInt16LE(0x7075, 0);
unicodePath.writeUInt16LE(8, 2);
assert.throws(() => checkZip(makeZip([{ name: "a.xml", data: Buffer.from("x"), extra: unicodePath }])), /Unicode path/);
// Other extra fields (e.g. timestamps) are fine.
const timestamp = Buffer.alloc(9);
timestamp.writeUInt16LE(0x5455, 0);
timestamp.writeUInt16LE(5, 2);
assert.doesNotThrow(() => checkZip(makeZip([{ name: "a.xml", data: Buffer.from("x"), extra: timestamp }])));
// Per-kind caps: a sheet, the shared strings, and the number of sheets.
assert.throws(
  () => checkZip(makeZip([{ name: "xl/worksheets/sheet1.xml", data: zeros }]), { ...LIMITS, maxSheetXmlBytes: 1024 * 1024 }),
  /a sheet is too large/
);
assert.throws(
  () => checkZip(makeZip([{ name: "xl/sharedStrings.xml", data: zeros }]), { ...LIMITS, maxSharedStringsBytes: 1024 * 1024 }),
  /too large/
);
assert.throws(
  () => checkZip(makeZip(Array.from({ length: LIMITS.maxSheets + 1 }, (_, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: Buffer.from("<x/>") })))),
  /more than 20 sheets/
);
// A real workbook passes; a bomb renamed .xlsx is refused before ExcelJS sees it.
assert.doesNotThrow(() => checkZip(require_("fs").readFileSync(xlsx)));
await fs.writeFile(path.join(dir, "bomb.xlsx"), makeZip([{ name: "xl/workbook.xml", data: zeros, claim: 10 }]));
await assert.rejects(readSpreadsheet("bomb.xlsx"), /larger than it claims/);

// --- MCP tool surface ---
const calls = [];
const portal = new Proxy(
  {},
  {
    get: (_, name) => async (arg) => {
      calls.push({ name, arg });
      if (name === "executeRequest") throw new Error("portal said no");
      return { name };
    },
  }
);
const server = buildServer(portal);
const [a, b] = InMemoryTransport.createLinkedPair();
await server.connect(a);
const client = new Client({ name: "test", version: "1" });
await client.connect(b);
const { tools } = await client.listTools();
const names = tools.map((t) => t.name).sort();
// No tool creates anything directly; writes are proposals a person approves.
assert.deepStrictEqual(names, [
  "execute_request",
  "list_agencies",
  "list_groups",
  "list_mutual_aid",
  "read_spreadsheet",
  "request_agency",
  "request_group",
  "request_group_members",
  "request_mutual_aid",
  "request_shared_group",
  "request_status",
  "request_template",
  "request_users",
  "search_users",
  "whoami",
]);
assert.ok(tools.find((t) => t.name === "request_status").annotations.readOnlyHint);
assert.ok(!names.some((n) => n.startsWith("create_") || n.startsWith("approve")));

const user = { badge: "1001", agency: "RCSO", firstName: "John", lastName: "Doe", email: "j@x.org" };
let r = await client.callTool({ name: "request_users", arguments: { users: [user] } });
assert.ok(!r.isError);
assert.deepStrictEqual(calls.at(-1), { name: "requestUsers", arg: [user] });
// Password isn't part of the schema; the zod object strips it.
r = await client.callTool({ name: "request_users", arguments: { users: [{ ...user, password: "Known1!pass" }] } });
assert.ok(!("password" in calls.at(-1).arg[0]));
r = await client.callTool({ name: "execute_request", arguments: { requestId: "c".repeat(32) } });
assert.ok(r.isError);
assert.match(r.content[0].text, /portal said no/);
r = await client.callTool({ name: "execute_request", arguments: { requestId: "../../users" } });
assert.ok(r.isError, "request IDs must be hex");
r = await client.callTool({ name: "read_spreadsheet", arguments: { path: xlsx } });
assert.match(r.content[0].text, /john@example.org/);
r = await client.callTool({ name: "request_users", arguments: { users: [{ badge: "1" }] } });
assert.ok(r.isError, "schema rejects incomplete rows");

// Groups, templates and bulk add are proposals too.
r = await client.callTool({ name: "list_groups", arguments: { query: "rcso" } });
assert.deepStrictEqual(calls.at(-1), { name: "listGroups", arg: { query: "rcso", page: undefined, shared: undefined } });
r = await client.callTool({ name: "request_shared_group", arguments: { scope: "county", agency: "rcso", title: "Interop", description: "All" } });
assert.deepStrictEqual(calls.at(-1), { name: "requestSharedGroup", arg: { scope: "county", agency: "rcso", title: "Interop", description: "All" } });
r = await client.callTool({ name: "request_shared_group", arguments: { scope: "global", agency: "rcso", title: "X", description: "Y" } });
assert.ok(r.isError, "only county, state or region");
// Extra fields are refused rather than dropped (a silently public group would
// not be what was asked for).
let n0 = calls.length;
r = await client.callTool({ name: "request_group", arguments: { agency: "rcso", title: "Night Patrol", private: "yes" } });
assert.ok(r.isError);
r = await client.callTool({ name: "request_template", arguments: { agency: "rcso", name: "N", groups: ["g"], colorOverride: "Red" } });
assert.ok(r.isError);
r = await client.callTool({ name: "request_group_members", arguments: { group: "g", usernames: ["u"], remove: true } });
assert.ok(r.isError);
assert.strictEqual(calls.length, n0);
// Lengths are left to the portal, which trims spaces first.
r = await client.callTool({ name: "request_group", arguments: { agency: "rcso", title: "  Night   Patrol  " + " ".repeat(60) } });
assert.ok(!r.isError);
r = await client.callTool({ name: "request_group", arguments: { agency: "rcso", title: "Night Patrol" } });
assert.deepStrictEqual(calls.at(-1), { name: "requestGroup", arg: { agency: "rcso", title: "Night Patrol" } });
r = await client.callTool({ name: "request_template", arguments: { agency: "rcso", name: "Nights", groups: ["RCSO Night Patrol"] } });
assert.strictEqual(calls.at(-1).name, "requestTemplate");
r = await client.callTool({ name: "request_template", arguments: { agency: "rcso", name: "Nights", groups: [] } });
assert.ok(r.isError, "a template needs groups");
r = await client.callTool({ name: "request_group_members", arguments: { group: "RCSO Night Patrol", usernames: ["1001rcso"] } });
assert.deepStrictEqual(calls.at(-1), { name: "requestGroupMembers", arg: { group: "RCSO Night Patrol", usernames: ["1001rcso"] } });
const before = calls.length;
r = await client.callTool({ name: "request_group_members", arguments: { group: "x", usernames: ["a"], fromAgencies: ["rcso"] } });
assert.ok(r.isError, "exactly one source");
r = await client.callTool({ name: "request_group_members", arguments: { group: "x" } });
assert.ok(r.isError, "a source is required");
assert.strictEqual(calls.length, before, "invalid input never reaches the portal");
// Client paths.
const seen2 = [];
const c2 = createPortalClient({ baseUrl: "https://portal.test", token: "tpk_abc", fetchImpl: async (url, init) => { seen2.push({ url, init }); return new Response("{}", { status: 200 }); } });
await c2.listGroups({ query: "a b", page: 2 });
await c2.requestGroupMembers({ group: "g", usernames: ["u"] });
assert.strictEqual(seen2[0].url, "https://portal.test/api/v1/groups?q=a+b&page=2&pageSize=50");
assert.strictEqual(seen2[1].url, "https://portal.test/api/v1/group-members/validate");
assert.strictEqual(seen2[1].init.method, "POST");
await c2.listGroups({ shared: true });
assert.match(seen2.at(-1).url, /[?&]scope=shared/);

await client.close();
await fs.rm(root, { recursive: true, force: true });
console.log("tak-portal-mcp tests passed");
