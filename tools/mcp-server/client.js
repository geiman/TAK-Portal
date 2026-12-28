// Minimal client for the TAK Portal token API (/api/v1).

export class PortalError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

// The token goes in every request, so it is only sent over https; plain
// http is allowed only to this machine (a portal run locally for testing).
function isLoopbackHost(host) {
  // URL has already turned numeric forms (2130706433, 0x7f.1) into dotted IPv4.
  const h = String(host || "").replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");
  if (h === "localhost" || h.endsWith(".localhost") || h === "::1") return true;
  if (/^127(\.\d{1,3}){3}$/.test(h)) return true;
  // IPv4-mapped IPv6: URL writes [::ffff:127.0.0.1] as [::ffff:7f00:1].
  const mapped = h.match(/^::ffff:([0-9a-f]{1,4}):[0-9a-f]{1,4}$/);
  return !!mapped && parseInt(mapped[1], 16) >> 8 === 127;
}

export function checkPortalUrl(root) {
  let u;
  try {
    u = new URL(root);
  } catch {
    throw new Error("TAK_PORTAL_URL is not a valid URL (for example https://takportal.example.org).");
  }
  if (u.username || u.password) throw new Error("TAK_PORTAL_URL must not contain a username or password.");
  if (u.protocol === "https:") return;
  if (u.protocol === "http:" && isLoopbackHost(u.hostname)) return;
  throw new Error("TAK_PORTAL_URL must use https:// (http:// only for localhost).");
}

export function createPortalClient({ baseUrl, token, fetchImpl = globalThis.fetch } = {}) {
  const root = String(baseUrl || "").trim().replace(/\/+$/, "");
  if (!root) throw new Error("TAK_PORTAL_URL is not set (for example https://takportal.example.org).");
  checkPortalUrl(root);
  if (!String(token || "").startsWith("tpk_")) {
    throw new Error("TAK_PORTAL_TOKEN is not set or is not a TAK Portal API token (tpk_...).");
  }

  async function call(method, path, body) {
    const res = await fetchImpl(`${root}/api/v1${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "manual",
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch (_) {
      data = null;
    }
    if (res.status >= 300 && res.status < 400) {
      throw new PortalError(
        `The portal redirected the request (HTTP ${res.status}). The reverse proxy is probably sending /api/v1 through Authentik login; see docs/API-AND-MCP.md.`,
        res.status
      );
    }
    if (!res.ok) {
      const msg = (data && (data.error || data.message)) || `HTTP ${res.status}`;
      throw new PortalError(String(msg), res.status);
    }
    if (data === null) {
      throw new PortalError("The portal returned a non-JSON response; check TAK_PORTAL_URL and the proxy setup.", res.status);
    }
    return data;
  }

  return {
    me: () => call("GET", "/me"),
    listAgencies: () => call("GET", "/agencies"),
    agencyTemplates: (agency) => call("GET", `/agencies/${encodeURIComponent(agency)}/templates`),
    searchUsers: ({ query = "", agency = "", page = 1, pageSize = 25 } = {}) => {
      const qs = new URLSearchParams({ q: query, page: String(page), pageSize: String(pageSize) });
      if (agency) qs.set("agencySuffix", agency);
      return call("GET", `/users/search?${qs}`);
    },
    requestUsers: (users) => call("POST", "/users/validate", { users }),
    requestAgency: (agency) => call("POST", "/agencies/validate", agency),
    listMutualAid: () => call("GET", "/mutual-aid"),
    requestMutualAid: (item) => call("POST", "/mutual-aid/validate", item),
    listGroups: ({ query = "", page = 1, pageSize = 50, shared = false } = {}) => {
      const qs = new URLSearchParams({ q: query, page: String(page), pageSize: String(pageSize) });
      if (shared) qs.set("scope", "shared");
      return call("GET", `/groups?${qs}`);
    },
    requestGroup: (group) => call("POST", "/groups/validate", group),
    requestSharedGroup: (group) => call("POST", "/shared-groups/validate", group),
    requestTemplate: (template) => call("POST", "/templates/validate", template),
    requestGroupMembers: (body) => call("POST", "/group-members/validate", body),
    requestStatus: (id) => call("GET", `/requests/${encodeURIComponent(id)}`),
    executeRequest: (id) => call("POST", `/requests/${encodeURIComponent(id)}/execute`, {}),
  };
}
