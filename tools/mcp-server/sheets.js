// Read .xlsx / .csv / .tsv files into plain rows so a local model can map
// them to users. Read-only; nothing is sent anywhere.
//
// The model picks the path, and it reads outside email, so the path and the
// file are both hostile: only files inside TAK_PORTAL_FILES_DIR are read
// (no symlinks anywhere below it), and an .xlsx is checked as a zip before
// ExcelJS sees it, so a zip bomb is refused instead of expanded.

import fs from "node:fs/promises";
import { constants as fsc } from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import ExcelJS from "exceljs";

export const LIMITS = {
  maxFileBytes: 10 * 1024 * 1024,
  maxZipEntries: 1000,
  // ExcelJS loads the whole workbook into memory before any row limit
  // applies (its streaming reader fails on ordinary files), so the unpacked
  // XML itself is kept small enough to load safely.
  maxSheetXmlBytes: 10 * 1024 * 1024,
  maxSharedStringsBytes: 5 * 1024 * 1024,
  maxOtherEntryBytes: 5 * 1024 * 1024,
  maxTotalBytes: 30 * 1024 * 1024,
  maxSheets: 20,
  maxRows: 2000,
  maxColumns: 100,
  maxCellChars: 1000,
};

const EXTENSIONS = new Set([".csv", ".tsv", ".xlsx", ".xlsm"]);

export function parseDelimited(text, delimiter = ",") {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  const s = String(text || "").replace(/^﻿/, "");
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inQuotes) {
      if (c === '"') {
        if (s[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += c;
      }
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === delimiter) {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && s[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += c;
    }
  }
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((v) => String(v).trim() !== ""));
}

function cellText(v) {
  if (v === null || v === undefined) return "";
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === "object") {
    if (v.text !== undefined) return String(v.text);
    if (v.result !== undefined) return cellText(v.result);
    if (Array.isArray(v.richText)) return v.richText.map((p) => p.text).join("");
    if (v.hyperlink) return String(v.text || v.hyperlink).replace(/^mailto:/i, "");
    return "";
  }
  return String(v);
}

// Headers become object keys: blanks get a column name, repeats get a
// number ("Email", "Email (2)"), and rows have no prototype, so a header
// like "__proto__" or "constructor" is just a key.
function uniqueHeaders(header) {
  const taken = new Set();
  return header.map((h, i) => {
    const base = String(h || "").trim() || `column${i + 1}`;
    // A later header may already be spelled like a generated one
    // ("Email", "Email", "Email (2)"), so keep counting until it's free.
    let name = base;
    for (let n = 2; taken.has(name); n++) name = `${base} (${n})`;
    taken.add(name);
    return name;
  });
}

function toObjects(matrix, limits = LIMITS) {
  let cellsTruncated = false;
  let columnsTruncated = false;
  const clip = (r) => {
    if (r.length > limits.maxColumns) columnsTruncated = true;
    return r.slice(0, limits.maxColumns).map((v) => {
      const t = String(v ?? "");
      if (t.length > limits.maxCellChars) {
        cellsTruncated = true;
        return t.slice(0, limits.maxCellChars);
      }
      return t;
    });
  };
  const [header = [], ...body] = matrix;
  const headers = uniqueHeaders(clip(header));
  const rows = body.slice(0, limits.maxRows).map((raw) => {
    const r = clip(raw);
    const o = Object.create(null);
    headers.forEach((h, i) => {
      o[h] = String(r[i] ?? "").trim();
    });
    return o;
  });
  return { headers, rows, truncated: body.length > limits.maxRows, columnsTruncated, cellsTruncated };
}

/**
 * Resolve `filePath` (absolute, or relative to the files folder) to a file
 * inside TAK_PORTAL_FILES_DIR. Refuses anything outside it and any symlink
 * below it, then opens the file without following a final symlink.
 */
export async function openContained(filePath, baseDir) {
  const base = String(baseDir || "").trim();
  if (!base) {
    throw new Error("TAK_PORTAL_FILES_DIR is not set; set it to the folder the spreadsheets are saved in.");
  }
  const lexicalBase = path.resolve(base);
  const realBase = await fs.realpath(lexicalBase);
  const raw = String(filePath || "");
  if (!raw || raw.includes("\0")) throw new Error("A file path is required.");
  const inside = (r) => (r && !r.startsWith("..") && !path.isAbsolute(r) ? r : undefined);
  // An absolute path may use either spelling of the folder (macOS /tmp vs /private/tmp).
  const rel = path.isAbsolute(raw)
    ? [lexicalBase, realBase].map((b) => inside(path.relative(b, path.resolve(raw)))).find(Boolean)
    : inside(path.relative(realBase, path.resolve(realBase, raw)));
  if (!rel) throw new Error(`Only files inside ${lexicalBase} can be read.`);

  const parts = rel.split(path.sep);
  const cur = path.join(realBase, ...parts);
  const noLinks = async () => {
    let p = realBase;
    for (const part of parts) {
      p = path.join(p, part);
      if ((await fs.lstat(p)).isSymbolicLink()) {
        throw new Error("Symbolic links are not followed; save the file itself in the folder.");
      }
    }
  };
  await noLinks();
  const ext = path.extname(cur).toLowerCase();
  if (ext === ".xls") throw new Error("Old .xls files are not supported. Open it and save as .xlsx or .csv first.");
  if (!EXTENSIONS.has(ext)) throw new Error(`Unsupported file type ${ext || "(none)"}. Use .xlsx, .csv or .tsv.`);

  const handle = await fs.open(cur, fsc.O_RDONLY | (fsc.O_NOFOLLOW || 0));
  try {
    const st = await handle.stat();
    if (!st.isFile()) throw new Error(`${cur} is not a file.`);
    // A hard link makes any file on the disk appear inside the folder.
    if (st.nlink > 1) throw new Error("Files with more than one hard link are not read; save a copy in the folder.");
    // O_NOFOLLOW covers only the last part of the path. Re-check after the
    // open that no folder on the way was swapped for a link and that the
    // opened file is the one at that path inside the folder.
    await noLinks();
    const [real, now] = await Promise.all([fs.realpath(cur), fs.lstat(cur)]);
    if (real !== cur || now.dev !== st.dev || now.ino !== st.ino) {
      throw new Error("The file changed while it was being opened; try again.");
    }
    if (st.size > LIMITS.maxFileBytes) throw new Error(`File is larger than ${LIMITS.maxFileBytes / 1024 / 1024} MB.`);
    return { abs: cur, ext, data: await handle.readFile() };
  } finally {
    await handle.close();
  }
}

/**
 * Check an .xlsx (zip) before parsing: entry count, declared sizes, no
 * encryption or zip64, and every entry really inflates to its declared size.
 * The inflate stops at that size, so an entry that lies can't expand.
 */
const UNICODE_PATH = 0x7075; // Info-ZIP Unicode Path extra field

const EXCELJS_SHEET_ENTRY = /xl\/worksheets\/sheet(\d+)[.]xml/i;

function isPlainEntryName(name) {
  if (!name || name.includes("\0") || name.includes("\\") || name.startsWith("/")) return false;
  // A trailing "/" marks a directory entry; every other part must be a real name.
  const parts = (name.endsWith("/") ? name.slice(0, -1) : name).split("/");
  return parts.every((part) => part !== "" && part !== "." && part !== "..");
}

function hasExtraField(extra, id) {
  for (let i = 0; i + 4 <= extra.length; ) {
    if (extra.readUInt16LE(i) === id) return true;
    i += 4 + extra.readUInt16LE(i + 2);
  }
  return false;
}

export function checkZip(buf, limits = LIMITS) {
  const fail = (m) => {
    throw new Error(`Not a usable .xlsx file: ${m}.`);
  };
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) fail("no zip directory");
  // Single-disk only, and the directory record must be the last thing in the file.
  if (buf.readUInt16LE(eocd + 4) !== 0 || buf.readUInt16LE(eocd + 6) !== 0) fail("multi-part zip");
  if (buf.readUInt16LE(eocd + 8) !== buf.readUInt16LE(eocd + 10)) fail("bad zip directory");
  if (eocd + 22 + buf.readUInt16LE(eocd + 20) !== buf.length) fail("data after the zip directory");
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) fail("zip64 is not supported");
  if (count > limits.maxZipEntries) fail(`more than ${limits.maxZipEntries} entries`);
  // JSZip reads every directory record it finds, not the declared count, so
  // the directory must hold exactly `count` records and end at the EOCD.
  if (cdOffset + cdSize !== eocd) fail("bad zip directory");

  let p = cdOffset;
  let total = 0;
  let sheets = 0;
  const names = new Set();
  for (let n = 0; n < count; n++) {
    if (p + 46 > eocd || buf.readUInt32LE(p) !== 0x02014b50) fail("bad zip directory entry");
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    if (flags & 0x1) fail("encrypted entries");
    if (compSize === 0xffffffff || size === 0xffffffff || localOffset === 0xffffffff) fail("zip64 is not supported");
    if (p + 46 + nameLen + extraLen + commentLen > eocd) fail("bad zip directory entry");
    // JSZip takes an entry's name from its local header (or a Unicode path
    // field), not from this directory, so the limits below must see that same
    // name: the two must match exactly and no name-override field is allowed.
    if (localOffset + 30 > cdOffset || buf.readUInt32LE(localOffset) !== 0x04034b50) fail("bad zip entry");
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    if (localOffset + 30 + localNameLen + localExtraLen > cdOffset) fail("bad zip entry");
    const cdName = buf.subarray(p + 46, p + 46 + nameLen);
    const localName = buf.subarray(localOffset + 30, localOffset + 30 + localNameLen);
    if (!cdName.equals(localName)) fail("entry names don't match");
    if (hasExtraField(buf.subarray(p + 46 + nameLen, p + 46 + nameLen + extraLen), UNICODE_PATH) ||
        hasExtraField(buf.subarray(localOffset + 30 + localNameLen, localOffset + 30 + localNameLen + localExtraLen), UNICODE_PATH)) {
      fail("Unicode path fields are not supported");
    }
    const rawName = buf.toString("utf8", p + 46, p + 46 + nameLen);
    // JSZip resolves "." and ".." and ExcelJS drops a leading "/", so only
    // names already in that plain form are accepted: then the name checked
    // here is the name they use.
    if (!isPlainEntryName(rawName)) fail("an entry name is not a plain path");
    const name = rawName.toLowerCase();
    if (names.has(name)) fail("duplicate entry names");
    names.add(name);
    // Same unanchored pattern ExcelJS uses to pick worksheet entries
    // (lib/xlsx/xlsx.js), so any path it would load as a sheet counts here.
    const isSheet = EXCELJS_SHEET_ENTRY.test(name);
    if (isSheet && ++sheets > limits.maxSheets) fail(`more than ${limits.maxSheets} sheets`);
    const cap = isSheet
      ? limits.maxSheetXmlBytes
      : name === "xl/sharedstrings.xml"
        ? limits.maxSharedStringsBytes
        : limits.maxOtherEntryBytes;
    if (size > cap) fail(`${isSheet ? "a sheet" : "an entry"} is too large`);
    total += size;
    if (total > limits.maxTotalBytes) fail("too large when unpacked");

    const start = localOffset + 30 + localNameLen + localExtraLen;
    if (start + compSize > cdOffset) fail("truncated zip entry");
    const comp = buf.subarray(start, start + compSize);
    if (method === 0) {
      if (compSize !== size) fail("stored entry size mismatch");
    } else if (method === 8 && size === 0 && compSize <= 2) {
      // Empty entry; some writers store it as zero bytes rather than an empty deflate block.
    } else if (method === 8) {
      let out;
      try {
        out = zlib.inflateRawSync(comp, { maxOutputLength: Math.max(1, size) });
      } catch (e) {
        fail(e instanceof RangeError || e?.code === "ERR_BUFFER_TOO_LARGE" ? "an entry is larger than it claims" : "an entry can't be unpacked");
      }
      if (out.length !== size) fail("an entry is not the size it claims");
    } else {
      fail(`compression method ${method}`);
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  if (p !== eocd) fail("bad zip directory");
  return { entries: count, totalBytes: total };
}

export async function readSpreadsheet(filePath, { sheet, baseDir = process.env.TAK_PORTAL_FILES_DIR } = {}) {
  const { abs, ext, data } = await openContained(filePath, baseDir);

  if (ext === ".csv" || ext === ".tsv") {
    const text = data.toString("utf8");
    return { file: abs, sheet: null, sheets: [], ...toObjects(parseDelimited(text, ext === ".tsv" ? "\t" : ",")) };
  }

  checkZip(data);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(data);
  const names = wb.worksheets.map((w) => w.name);
  const ws = sheet ? wb.getWorksheet(sheet) : wb.worksheets.find((w) => w.actualRowCount > 0) || wb.worksheets[0];
  if (!ws) throw new Error(sheet ? `Sheet "${sheet}" not found. Sheets: ${names.join(", ")}` : "Workbook has no sheets.");
  const matrix = [];
  // Header plus one extra row, so the result can say it was cut off.
  const stopAt = LIMITS.maxRows + 2;
  ws.eachRow({ includeEmpty: false }, (r) => {
    if (matrix.length >= stopAt) return;
    const vals = Array.isArray(r.values) ? r.values.slice(1, LIMITS.maxColumns + 2) : [];
    const row = vals.map(cellText);
    if (row.some((v) => v.trim() !== "")) matrix.push(row);
  });
  return { file: abs, sheet: ws.name, sheets: names, ...toObjects(matrix) };
}
