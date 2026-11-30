// services/apiPublicError.js
//
// What an error may say to an API token (and so to the LLM driving it).
// Messages from Authentik, TAK, Postgres or the network can carry internal
// details, other agencies' names or raw upstream bodies, so only the portal's
// own messages pass. The full message stays with admins (api_requests
// error_detail, server log).

const INTERNAL_MESSAGE =
  "The portal could not finish this because of an internal or upstream error. " +
  "A portal admin can see the details on the API Requests page.";

// Portal errors whose messages are written for the caller and already scoped
// (EMAIL_ALREADY_EXISTS is redacted before it gets here).
const SAFE_CODES = new Set(["EMAIL_ALREADY_EXISTS", "PLAN_CHANGED", "GROUP_POLICY"]);

// Plain createUser validation errors a run can still hit after approval.
const SAFE_MESSAGES = [
  /^Username already exists$/,
  /^Invalid agency$/,
  /^Template "[^"]{1,200}" not found for agency\.$/,
  /^(First|Last) name required$/,
];

// Plain Errors thrown by portal code. TypeError, RangeError and other
// subclasses are programming or runtime failures, not messages for a caller.
function isPlainPortalError(err) {
  return !!err && Object.getPrototypeOf(err) === Error.prototype && !looksInternal(err);
}

function looksInternal(err) {
  if (!err || typeof err !== "object") return true;
  if (err.response || err.isAxiosError || err.request) return true;
  // Node system errors and pg errors.
  if (err.errno !== undefined || err.syscall || err.severity) return true;
  return /^Authentik operation failed/.test(String(err.message || ""));
}

/**
 * Messages pass when marked public (err.publicMessage, set by the token API's
 * own fail() helpers), or carry an allowlisted code or exact message.
 * strict (execute, where every check already ran at validate) stops there,
 * apart from plain portal Errors with a 4xx statusCode. Otherwise (validate,
 * reads) plain Errors from portal checks pass too, since that is how the
 * portal's validation reports problems; anything that looks upstream, or is
 * not a plain Error, never does.
 */
function publicApiMessage(err, { strict = false } = {}) {
  const msg = String(err?.message || "").trim().slice(0, 500);
  if (!msg || looksInternal(err)) return INTERNAL_MESSAGE;
  if (err.publicMessage === true || SAFE_CODES.has(err.code) || SAFE_MESSAGES.some((re) => re.test(msg))) return msg;
  if (!isPlainPortalError(err)) return INTERNAL_MESSAGE;
  if (!strict) return msg;
  const status = Number(err.statusCode);
  return status >= 400 && status < 500 ? msg : INTERNAL_MESSAGE;
}

/** Full detail for admins only. */
function adminErrorDetail(err) {
  const own = String(err?.message || err || "");
  return (err?.adminDetail ? `${own} (${err.adminDetail})` : own).slice(0, 2000);
}

/** Error whose message is written for the token. */
function publicError(message, statusCode = 400) {
  const e = new Error(message);
  e.statusCode = statusCode;
  e.publicMessage = true;
  return e;
}

module.exports = { publicApiMessage, adminErrorDetail, publicError, INTERNAL_MESSAGE };
