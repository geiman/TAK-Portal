// services/sameOrigin.middleware.js
//
// CSRF guard for admin POSTs that ride on the Authentik session cookie (API
// token management, API request approval). A page on another site could
// otherwise make the admin's browser approve a request or mint a token.
// Requires a JSON body type (forms can't send one cross-site without a
// preflight) and a same-origin Sec-Fetch-Site or Origin header; requests with
// neither header are refused.

const { getString } = require("./env");

function originOf(url) {
  try {
    return new URL(url).origin.toLowerCase();
  } catch (_) {
    return "";
  }
}

// The configured public URL is the only trusted origin when set; the Host
// header is a fallback for installs that haven't set it.
function allowedOrigins(req) {
  const configured = originOf(String(getString("TAK_PORTAL_PUBLIC_URL", "") || "").trim());
  if (configured) return new Set([configured]);
  const out = new Set();
  const host = String(req.get("host") || "").trim().toLowerCase();
  if (host) {
    out.add(`https://${host}`);
    out.add(`http://${host}`);
  }
  return out;
}

function requireSameOrigin(req, res, next) {
  const method = String(req.method || "").toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return next();

  const deny = (why) => res.status(403).json({ error: `Request blocked: ${why}` });
  if (!req.is("application/json")) return deny("send Content-Type: application/json.");

  const site = String(req.get("sec-fetch-site") || "").trim().toLowerCase();
  if (site) {
    return site === "same-origin" ? next() : deny("cross-site request.");
  }
  const origin = String(req.get("origin") || "").trim();
  if (!origin) return deny("missing Origin header.");
  return allowedOrigins(req).has(originOf(origin)) ? next() : deny("cross-site request.");
}

module.exports = { requireSameOrigin };
