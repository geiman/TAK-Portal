// services/apiPathGuard.js
//
// Caddy routes /api/v1 around forward_auth. Caddy's path matcher decodes
// escapes, cleans dot segments, merges slashes and ignores case, but Express
// matches the raw path. A request like /api/v%31/x or /api//v1/x can therefore
// skip forward_auth in Caddy and still miss the token-auth mount in Express,
// landing in header-trusting routes with forged X-Authentik-* headers. Any
// request whose normalized path is under /api/v1 but that Express did not
// route to the token API is refused.

const MAX_DECODE_ROUNDS = 8;

// Same rule Express uses for the mount: case-insensitive, segment boundary.
const API_V1_RE = /^\/api\/v1(?:\/|$)/i;

function isApiV1MountPath(rawPath) {
  return API_V1_RE.test(String(rawPath || ""));
}

// Only ASCII escapes matter for matching "/api/v1", and decoding them one by
// one never throws, so a stray "%" (e.g. a literal "50%" in a group name) is
// left alone instead of breaking the request.
function decodeAsciiEscapes(p) {
  return p.replace(/%([0-7][0-9a-f])/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

/** Decode until stable, treat backslash as "/", merge slashes, resolve dot segments. */
function normalizePath(rawPath) {
  let p = String(rawPath || "");
  const q = p.indexOf("?");
  if (q !== -1) p = p.slice(0, q);
  for (let i = 0; i < MAX_DECODE_ROUNDS; i++) {
    const next = decodeAsciiEscapes(p);
    if (next === p) break;
    p = next;
  }
  // Some proxies treat backslash as a separator.
  p = p.replace(/\\/g, "/");
  const out = [];
  for (const seg of p.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      out.pop();
      continue;
    }
    out.push(seg);
  }
  return "/" + out.join("/");
}

/** True when the path is (or decodes to) the token API but isn't the raw mount. */
function isDisguisedApiV1Path(rawPath) {
  return isApiV1MountPath(normalizePath(rawPath));
}

/**
 * Mounted right after /api/v1. Anything reaching it never matched the raw
 * mount, so a normalized /api/v1 hit is a disguised path.
 */
function apiPathGuard(req, res, next) {
  const raw = String(req.originalUrl || req.url || "");
  if (isDisguisedApiV1Path(raw)) {
    return res.status(400).json({ error: "Bad request path." });
  }
  return next();
}

module.exports = { apiPathGuard, isApiV1MountPath, isDisguisedApiV1Path, normalizePath };
