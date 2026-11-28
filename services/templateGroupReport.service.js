// services/templateGroupReport.service.js
//
// Lists problems in existing templates' groups before the token API starts
// refusing users whose template contains them. Templates name their groups,
// and names aren't unique in the directory, so a template can silently point
// at a group nobody meant. Read-only.

const agenciesStore = require("./agencies.service");
const templatesStore = require("./templates.service");
const policy = require("./groupPolicy.service");
const db = require("./db");

function norm(s) {
  return String(s || "").trim().toLowerCase();
}

/**
 * Issue kinds:
 * - missing: no group with that name
 * - duplicate_name: more than one group has that name
 * - protected: admin / private / locked / mutual aid group (with reasons)
 * - other_agency: owned by a different agency than the template's
 * - ambiguous_owner: more than one agency claims the group (the API refuses it)
 * - shared: not owned by any agency (county/state/global); allowed, listed for review
 * - no_agency: the template has no agency
 */
// Unlike directoryRepo.getGroupsByNames, trims stored names too, so legacy
// rows with stray spaces show up here instead of silently not matching.
async function getGroupsByTrimmedNames(names, query = db.query) {
  const r = await query(
    `SELECT * FROM groups WHERE pending_delete = false AND lower(btrim(name)) = ANY($1::text[])`,
    [names]
  );
  const directoryRepo = require("./directoryRepo.service");
  return r.rows.map(directoryRepo.rowToGroup);
}

async function buildTemplateGroupReport({
  templates = templatesStore.load(),
  agencies = agenciesStore.load(),
  getGroupsByNames = (names) => getGroupsByTrimmedNames(names),
} = {}) {
  const list = Array.isArray(templates) ? templates : [];
  const names = Array.from(new Set(list.flatMap((t) => (Array.isArray(t?.groups) ? t.groups : []).map(norm)))).filter(Boolean);
  const groups = names.length ? await getGroupsByNames(names) : [];
  const byName = new Map();
  for (const g of groups) {
    const k = norm(g?.name);
    if (!byName.has(k)) byName.set(k, []);
    byName.get(k).push(g);
  }

  const out = [];
  const counts = {};
  const bump = (kind) => (counts[kind] = (counts[kind] || 0) + 1);

  for (const t of list) {
    const issues = [];
    const sfx = norm(t?.agencySuffix);
    const agency = agencies.find((a) => norm(a?.suffix) === sfx) || null;
    if (!agency) issues.push({ kind: "no_agency" });

    for (const raw of Array.isArray(t?.groups) ? t.groups : []) {
      const name = String(raw || "").trim();
      if (!name) continue;
      const matches = byName.get(norm(name)) || [];
      if (!matches.length) {
        issues.push({ group: name, kind: "missing" });
        continue;
      }
      if (matches.length > 1) {
        issues.push({ group: name, kind: "duplicate_name", groupIds: matches.map((g) => String(g.pk)) });
      }
      for (const g of matches) {
        const c = policy.classifyProtectedGroup(g, { agencies });
        if (c.protected) issues.push({ group: name, groupId: String(g.pk), kind: "protected", reasons: c.reasons });
        // Same ownership rule the API uses when it checks a user's groups.
        const owners = policy.groupOwners(g, agencies);
        if (!owners.length) {
          issues.push({ group: name, groupId: String(g.pk), kind: "shared" });
        } else if (owners.length > 1) {
          issues.push({
            group: name,
            groupId: String(g.pk),
            kind: "ambiguous_owner",
            owner: owners.map((a) => a.suffix).join(", "),
          });
        } else if (agency && !owners.some((a) => norm(a.suffix) === norm(agency.suffix))) {
          issues.push({
            group: name,
            groupId: String(g.pk),
            kind: "other_agency",
            owner: owners.map((a) => a.suffix).join(", "),
          });
        }
      }
    }
    issues.forEach((i) => bump(i.kind));
    if (issues.length) out.push({ template: t?.name || "", agencySuffix: sfx, issues });
  }

  return { templatesChecked: list.length, counts, templates: out };
}

/**
 * Duplicate emails and group names. Unique indexes would refuse to build while
 * these exist, so they're listed for cleanup; advisory locks cover new writes.
 */
const DUPLICATE_LIMIT = 500;

async function findDuplicates({ query = db.query } = {}) {
  // Fetch one extra row to know whether the list was cut off.
  const emails = await query(
    `SELECT lower(btrim(email)) AS key, array_agg(username ORDER BY username) AS usernames
       FROM users
      WHERE pending_delete = false AND email IS NOT NULL AND btrim(email) <> ''
      GROUP BY 1 HAVING count(*) > 1 ORDER BY 1 LIMIT ${DUPLICATE_LIMIT + 1}`
  );
  const groupNames = await query(
    // Same comparison the portal uses when it creates or renames a group:
    // case, spacing and the tak_ prefix don't make names different.
    `SELECT regexp_replace(regexp_replace(lower(btrim(name)), '\\s+', ' ', 'g'), '^tak_', '') AS key, array_agg(COALESCE(authentik_pk::text, id::text) ORDER BY COALESCE(authentik_pk::text, id::text)) AS group_ids
       FROM groups
      WHERE pending_delete = false
      GROUP BY 1 HAVING count(*) > 1 ORDER BY 1 LIMIT ${DUPLICATE_LIMIT + 1}`
  );
  return {
    emails: emails.rows.slice(0, DUPLICATE_LIMIT).map((r) => ({ email: r.key, usernames: r.usernames })),
    emailsTruncated: emails.rows.length > DUPLICATE_LIMIT,
    groupNames: groupNames.rows.slice(0, DUPLICATE_LIMIT).map((r) => ({ name: r.key, groupIds: r.group_ids })),
    groupNamesTruncated: groupNames.rows.length > DUPLICATE_LIMIT,
  };
}

async function buildPreflightReport(opts = {}) {
  const [templates, duplicates] = await Promise.all([buildTemplateGroupReport(opts), findDuplicates(opts)]);
  return { templates, duplicates };
}

module.exports = { buildTemplateGroupReport, findDuplicates, buildPreflightReport, getGroupsByTrimmedNames };
