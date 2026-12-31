import path from "node:path";

const SAFE_ENV_KEYS = Object.freeze(
  new Set([
    "COMSPEC", "HOME", "LANG", "LC_ALL", "LC_CTYPE", "PATH", "PATHEXT",
    "SystemRoot", "TEMP", "TMP", "TMPDIR", "TZ", "USERPROFILE", "WINDIR",
    "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy",
    "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS",
  ]),
);
const SAFE_ENV_KEYS_LOWER = new Set([...SAFE_ENV_KEYS].map((k) => k.toLowerCase()));
const SENSITIVE_QUERY_WORDS = new Set(["token", "secret", "password", "passwd", "pwd", "key", "signature", "sig", "credential", "credentials", "auth", "authorization", "apikey", "jwt", "bearer"]);
const SENSITIVE_QUERY_NAME_CACHE_LIMIT = 2048;
const sensitiveQueryNameCache = new Map();
const tokenizeKeyName = (name) =>
  name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
const isSensitiveQueryName = (name) => {
  const cached = sensitiveQueryNameCache.get(name);
  if (cached !== undefined) {
    sensitiveQueryNameCache.delete(name);
    sensitiveQueryNameCache.set(name, cached);
    return cached;
  }
  const result = tokenizeKeyName(name).some((w) => SENSITIVE_QUERY_WORDS.has(w));
  if (sensitiveQueryNameCache.size >= SENSITIVE_QUERY_NAME_CACHE_LIMIT) sensitiveQueryNameCache.delete(sensitiveQueryNameCache.keys().next().value);
  sensitiveQueryNameCache.set(name, result);
  return result;
};
const SENSITIVE_OBJECT_KEY_SINGLE = new Set([
  "password", "passwd", "pwd", "pass", "passphrase", "secret", "secrets", "token", "bearer", "jwt", "totp", "otp",
  "authorization", "cookie", "cookies", "credential", "credentials", "apikey", "accesstoken", "refreshtoken", "idtoken",
  "authtoken", "clientsecret", "privatekey", "secretkey", "accesskey", "signingkey", "encryptionkey", "masterkey",
]);
const SENSITIVE_OBJECT_KEY_PREFIX_GUARD = new Set([
  "has", "is", "use", "allow", "enable", "enabled", "require", "required", "with", "without",
  "max", "min", "num", "count", "total", "show", "hide", "check", "verify", "validate",
]);
const SENSITIVE_OBJECT_KEY_SUFFIX_GUARD = new Set([
  "count", "counts", "limit", "max", "min", "length", "size", "name", "names", "id", "ids", "type", "types",
  "policy", "hint", "path", "file", "dir", "enabled", "required", "present", "exists", "valid", "format", "mode",
  "method", "provider", "scheme", "algo", "algorithm", "ttl", "expiry", "expires", "timeout", "age", "url", "uri",
  "endpoint", "host", "domain", "scope", "scopes", "role", "roles", "status", "state", "error", "message", "label",
  "title", "description", "field", "fields", "prefix", "suffix", "pattern", "regex", "version",
]);
const SENSITIVE_OBJECT_KEY_TAILS = new Set([
  "password", "passwd", "pwd", "pass", "passphrase", "secret", "secrets", "cookie", "cookies", "authorization",
  "credential", "credentials", "bearer", "jwt", "totp", "otp", "apikey",
]);
const NON_SECRET_TOKEN_QUALIFIERS = new Set([
  "page", "continuation", "cursor", "sync", "resume", "next", "prev", "previous", "cancel", "cancellation", "abort",
  "input", "output", "prompt", "completion", "cached", "context", "reasoning", "thought", "max", "min", "total",
  "used", "remaining",
]);
const SENSITIVE_CODE_QUALIFIERS = new Set([
  "auth", "oauth", "authorization", "verification", "recovery", "backup", "mfa", "totp", "otp", "security", "access",
]);
const SENSITIVE_KEY_QUALIFIERS = new Set([
  "api", "secret", "private", "access", "auth", "oauth", "signing", "sign", "encrypt", "encryption", "decrypt",
  "decryption", "master", "token", "credential", "ssh", "gpg", "pgp", "tls", "ssl", "hmac", "jwt", "aes", "rsa",
  "ecdsa", "ed25519", "kms", "vault", "webhook", "stripe", "openai", "anthropic", "gemini", "google", "aws", "azure",
  "gcp", "github", "gitlab", "npm", "hf", "service", "license", "consumer",
]);
const SENSITIVE_OBJECT_KEY_HINT_RE = /password|passwd|pwd|pass|token|secret|cookie|authorization|credential|bearer|jwt|totp|otp|auth|key/i;
const SENSITIVE_OBJECT_KEY_CACHE_LIMIT = 2048;
const sensitiveObjectKeyCache = new Map();

/**
 * Returns true when an object key name likely holds a secret value.
 * @param {string} name
 * @returns {boolean}
 */
export function isSensitiveObjectKey(name) {
  const cached = sensitiveObjectKeyCache.get(name);
  if (cached !== undefined) {
    sensitiveObjectKeyCache.delete(name);
    sensitiveObjectKeyCache.set(name, cached);
    return cached;
  }
  const tokens = tokenizeKeyName(name);
  let result = false;
  if (tokens.length === 1) {
    result = SENSITIVE_OBJECT_KEY_SINGLE.has(tokens[0]);
  } else if (tokens.length >= 2) {
    if (!SENSITIVE_OBJECT_KEY_PREFIX_GUARD.has(tokens[0]) && !SENSITIVE_OBJECT_KEY_SUFFIX_GUARD.has(tokens[tokens.length - 1])) {
      const last = tokens[tokens.length - 1];
      const effective = last === "value" || last === "header" ? tokens.slice(0, -1) : tokens;
      const tail = effective[effective.length - 1];
      const prev = effective.length >= 2 ? effective[effective.length - 2] : "";
      if (SENSITIVE_OBJECT_KEY_TAILS.has(tail)) result = true;
      else if (tail === "token") result = !NON_SECRET_TOKEN_QUALIFIERS.has(prev);
      else if (tail === "auth") result = true;
      else if (tail === "code") result = SENSITIVE_CODE_QUALIFIERS.has(prev);
      else if (tail === "key") result = SENSITIVE_KEY_QUALIFIERS.has(prev);
    }
  }
  if (sensitiveObjectKeyCache.size >= SENSITIVE_OBJECT_KEY_CACHE_LIMIT) sensitiveObjectKeyCache.delete(sensitiveObjectKeyCache.keys().next().value);
  sensitiveObjectKeyCache.set(name, result);
  return result;
}

/**
 * Fast precheck for whether a serialized payload may contain a sensitive object key.
 * @param {string} text
 * @returns {boolean}
 */
export function mightContainSensitiveObjectKey(text) {
  return Boolean(text && SENSITIVE_OBJECT_KEY_HINT_RE.test(text));
}
const decodeQueryName = (name) => {
  if (!name.includes("%")) return name;
  try { return decodeURIComponent(name); } catch { return name; }
};
const SHELL_PORT_VAR_URL_RE =
  /^(https?:\/\/(?:\[[0-9a-f:]+\]|[a-z0-9.-]+)):(?:\$(?:\{(?:env:)?([a-z_][a-z0-9_]*)\}|(?:env:)?([a-z_][a-z0-9_]*))|%([a-z_][a-z0-9_]*)%)(?=$|[/?#])/i;

function isAllowedEnvKey(key, extraLowerSet, extraSet) {
  return process.platform === "win32"
    ? SAFE_ENV_KEYS_LOWER.has(key.toLowerCase()) || extraLowerSet?.has(key.toLowerCase())
    : SAFE_ENV_KEYS.has(key) || extraSet?.has(key);
}

export function buildSanitizedEnv(source = process.env, extra = {}) {
  const env = {};
  for (const [key, value] of Object.entries(source)) if (typeof value === "string" && isAllowedEnvKey(key)) env[key] = value;
  for (const [key, value] of Object.entries(extra)) if (typeof value === "string") env[key] = value;
  return env;
}

export function sanitizeProcessEnv(extraAllowedKeys = []) {
  const extraSet = new Set(extraAllowedKeys);
  const extraLowerSet = new Set([...extraSet].map((k) => k.toLowerCase()));
  for (const key of Object.keys(process.env)) if (!isAllowedEnvKey(key, extraLowerSet, extraSet)) delete process.env[key];
}

const sortedSecretsCache = new WeakMap();

const sortSecrets = (secrets) => [...secrets].filter((s) => typeof s === "string" && s.length > 0).sort((a, b) => b.length - a.length);
function sortedSecretsFor(secrets) {
  if (!secrets) return undefined;
  const isArray = Array.isArray(secrets);
  if (!isArray && !(secrets instanceof Set)) return sortSecrets(secrets);
  const cached = sortedSecretsCache.get(secrets);
  if (cached && cached.raw.length === (isArray ? secrets.length : secrets.size) && cached.raw.every((v, i) => isArray ? v === secrets[i] : secrets.has(v))) return cached.sorted;
  const raw = [...secrets], sorted = sortSecrets(raw);
  sortedSecretsCache.set(secrets, { raw, sorted });
  return sorted;
}

export const PEM_TRIGGER_RE = /-----BEGIN/i;
export const SECRET_ENV_KEY_RE = /(?:key|token|secret|pass|pwd|auth|credential|cookie|private|bearer|session)/i;
const AUTH_HEADER_NAMES = "authorization|proxy-authorization|x-api-key|cookie|set-cookie";
const SECRET_KEY_NAMES = "password|passwd|pwd|pass|token|secret|api[-_]key|apikey|access[-_]key|private[-_]key|client[-_]secret|accessToken|clientSecret|privateKey|refreshToken|authToken|secretKey|accessKey|[A-Z0-9_-]+[-_](?:KEY|TOKEN|SECRET|PASSWORD|PASS)";
const BEARER_TRIGGER_RE = /\bBearer\s/i;
const AUTH_HEADER_TRIGGER_RE = new RegExp(String.raw`\b(?:${AUTH_HEADER_NAMES})\s*:`, "i");
const KEY_VALUE_TRIGGER_RE = new RegExp(String.raw`\b(?:${SECRET_KEY_NAMES})["']?\s*[:=]`, "i");
const AUTH_HEADER_VALUE_RE = new RegExp(String.raw`\b(${AUTH_HEADER_NAMES})\s*:\s*([^\r\n]+)`, "gi");
const KEY_VALUE_RE = new RegExp(String.raw`\b(${SECRET_KEY_NAMES})["']?\s*[:=]\s*("(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|\x60(?:[^\x60\\\r\n]|\\.)*\x60|["'\x60][^\s]*|[^\s"'\x60{}()[\],;][^\s"'\x60]*)`, "gi");
const SECRET_PREFIX_RULES = [
  [["eyJ"], /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g],
  [["ya29."], /\bya29\.[A-Za-z0-9._-]{10,}\b/g],
  [["1//"], /\b1\/\/[A-Za-z0-9._-]{10,}\b/g],
  [["sk-"], /\bsk-[A-Za-z0-9_-]{10,}/g],
  [["AIza"], /\bAIza[0-9A-Za-z_-]{6,}/g],
  [["ghp_", "gho_", "ghu_", "ghs_", "ghr_"], /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{6,}/g],
  [["github_pat_"], /\bgithub_pat_[A-Za-z0-9_]{22,}/g],
  [["sk_live_", "sk_test_"], /\bsk_(?:live|test)_[A-Za-z0-9]{10,}\b/g],
  [["npm_", "hf_"], /\b(?:npm|hf)_[A-Za-z0-9]{16,}\b/g],
  [["glpat-"], /\bglpat-[A-Za-z0-9_-]{16,}\b/g],
  [["AKIA", "ASIA"], /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  [["xoxb-", "xoxa-", "xoxp-", "xoxr-", "xoxs-"], /\bxox[baprs]-[A-Za-z0-9-]{4,}/g],
];
const SECRET_PREFIXES_SOURCE = SECRET_PREFIX_RULES.flatMap(([tokens]) => tokens).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
const NON_PUNCT_TRIGGER_RE = new RegExp(`-----[Bb][Ee][Gg][Ii][Nn]|\\b[Bb][Ee][Aa][Rr][Ee][Rr]\\s|${SECRET_PREFIXES_SOURCE}`);

const URL_USERINFO_PRECHECK_RE = /\/\/[^\s/?#@]+@/;
const QUERY_PARAM_ASSIGN_RE = /[?&](?:[A-Za-z0-9_.+~-]|%[0-9A-Fa-f]{2}|[\x5B\x5D])+=/;
const AUTH_HEADER_HINT_RE = /authorization|cookie|x-api-key/i;
const KEY_VALUE_HINT_RE = /password|passwd|pwd|pass|token|secret|[-_]key|apikey|accessToken|clientSecret|privateKey|refreshToken|authToken|secretKey|accessKey/i;

/**
 * Returns precomputed scrub trigger flags when `text` might contain a secret, or undefined for clean text.
 * Pass the result to `scrubSecrets(text, secrets, triggers)` to skip rescanning the same string.
 * @param {string} text
 * @returns {{ hasColon: boolean; hasColonOrEq: boolean; hasQuerySep: boolean; hasNonPunctTrigger: boolean } | undefined}
 */
export function analyzeSecretTriggers(text) {
  if (!text) return undefined;
  const hasQuerySep = text.includes("?") || text.includes("&"), hasNonPunctTrigger = NON_PUNCT_TRIGGER_RE.test(text);
  const matched = hasNonPunctTrigger ||
    (text.includes("://") && text.includes("@") && URL_USERINFO_PRECHECK_RE.test(text)) ||
    (hasQuerySep && QUERY_PARAM_ASSIGN_RE.test(text)) ||
    AUTH_HEADER_TRIGGER_RE.test(text) ||
    KEY_VALUE_TRIGGER_RE.test(text);
  if (!matched) return undefined;
  const hasColon = text.includes(":");
  return { hasColon, hasColonOrEq: hasColon || text.includes("="), hasQuerySep, hasNonPunctTrigger };
}

/** Returns true if `text` matches any built-in secret trigger checked by `scrubSecrets`. */
export function mightContainSecret(text) {
  return analyzeSecretTriggers(text) !== undefined;
}

/** Returns the largest byte offset `<= maxBytes` that does not split a UTF-8 sequence in `buffer`. */
export function utf8SafePrefixEnd(buffer, maxBytes) {
  let end = Math.min(Math.max(0, maxBytes), buffer.byteLength);
  if (end === 0) return 0;
  if (end < buffer.byteLength) while (end > 0 && (buffer[end] & 0xc0) === 0x80) end -= 1;
  if (end === 0) return 0;
  let seqStart = end - 1;
  while (seqStart >= 0 && seqStart >= end - 4 && (buffer[seqStart] & 0xc0) === 0x80) seqStart -= 1;
  if (seqStart >= 0) {
    const lead = buffer[seqStart];
    const expectedLen = lead < 0x80 ? 1 : (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : (lead & 0xf8) === 0xf0 ? 4 : 0;
    if (expectedLen > 0 && seqStart + expectedLen > end) end = seqStart;
  }
  return end;
}

/** Returns the smallest byte offset `>= buffer.byteLength - maxBytes` that does not split a UTF-8 sequence in `buffer`. */
export function utf8SafeSuffixStart(buffer, maxBytes) {
  let start = Math.max(0, buffer.byteLength - Math.max(0, maxBytes));
  while (start < buffer.byteLength && (buffer[start] & 0xc0) === 0x80) start += 1;
  return start;
}

/** Returns true when `text` fits within `limit` UTF-8 bytes. */
export function fitsUtf8Bytes(text, limit) {
  return text.length <= limit && (text.length * 3 <= limit || Buffer.byteLength(text, "utf8") <= limit);
}

const isSurrogatePairAt = (str, i) => str.charCodeAt(i - 1) >= 0xd800 && str.charCodeAt(i - 1) <= 0xdbff && str.charCodeAt(i) >= 0xdc00 && str.charCodeAt(i) <= 0xdfff;
function trimUtf8Side(str, maxBytes, fromTail) {
  if (maxBytes <= 0 || !str) return "";
  let idx = str.length > maxBytes ? (fromTail ? str.length - maxBytes : maxBytes) : (fromTail ? 0 : str.length);
  if (idx > 0 && idx < str.length && isSurrogatePairAt(str, idx)) idx += fromTail ? 1 : -1;
  const capped = fromTail ? (idx > 0 ? str.slice(idx) : str) : (idx < str.length ? str.slice(0, idx) : str);
  if (capped.length * 3 <= maxBytes) return capped;
  const buf = Buffer.from(capped, "utf8");
  return (fromTail ? buf.subarray(utf8SafeSuffixStart(buf, maxBytes)) : buf.subarray(0, utf8SafePrefixEnd(buf, maxBytes))).toString("utf8");
}

/** Returns the longest prefix or suffix of `str` fitting within `maxBytes` UTF-8 bytes without splitting code points. */
export function trimUtf8(str, maxBytes) { return trimUtf8Side(str, maxBytes, false); }
export function trimUtf8Tail(str, maxBytes) { return trimUtf8Side(str, maxBytes, true); }

function truncateAroundMarker(text, limit, marker, fallback, roundHeadUp) {
  const avail = limit - Buffer.byteLength(marker, "utf8");
  if (avail <= 0) return trimUtf8(fallback, limit);
  const head = roundHeadUp ? Math.ceil(avail / 2) : Math.floor(avail / 2);
  return `${trimUtf8(text, head)}${marker}${trimUtf8Tail(text, avail - head)}`;
}

/** Truncates `body` in the middle around `marker` within `maxBytes` UTF-8 bytes; returns `trimUtf8(marker, maxBytes)` when `marker` leaves no room. */
export function truncateMiddleUtf8(body, maxBytes, marker) { return truncateAroundMarker(body, maxBytes, marker, marker, false); }

/** Returns `text` unchanged if it fits within `maxBytes` UTF-8 bytes, or truncates the middle around `marker` (or truncates `text` when `maxBytes <= markerBytes`). */
export function truncateUtf8(text, maxBytes, marker = "\n...[truncated middle]...\n") {
  const limit = Math.max(0, maxBytes);
  if (fitsUtf8Bytes(text, limit)) return text;
  return truncateAroundMarker(text, limit, marker, text, true);
}

/** Returns `text` unchanged if it fits within `maxBytes` UTF-8 bytes, or trims the tail and appends `suffix` when it leaves room. */
export function truncateUtf8WithSuffix(text, maxBytes, suffix) {
  if (maxBytes <= 0) return "";
  if (fitsUtf8Bytes(text, maxBytes)) return text;
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  return maxBytes <= suffixBytes ? trimUtf8(text, maxBytes) : `${trimUtf8(text, maxBytes - suffixBytes)}${suffix}`;
}

const QUERY_SEP_RE = /[?&]/g;
const QUERY_NAME_RE = /(?:%[0-9A-Fa-f]{2}|[\w.\-\[\]+~])+/y;

function redactSensitiveQueryParams(text) {
  let out = null, last = 0, i = 0, sep;
  const length = text.length;
  while ((QUERY_SEP_RE.lastIndex = i, sep = QUERY_SEP_RE.exec(text))) {
    i = sep.index;
    QUERY_NAME_RE.lastIndex = i + 1;
    const nameMatch = QUERY_NAME_RE.exec(text);
    const j = i + 1 + (nameMatch ? nameMatch[0].length : 0);
    if (j === i + 1 || text.charCodeAt(j) !== 61) {
      i = j;
      continue;
    }
    const valueStart = j + 1;
    let k = valueStart;
    while (k < length) {
      const c = text.charCodeAt(k);
      if (c === 92 && k + 1 < length) {
        const next = text.charCodeAt(k + 1);
        if (next !== 10 && next !== 13 && next !== 0x2028 && next !== 0x2029) { k += 2; continue; }
      }
      const valueChar = c > 32 && c < 127 ? c !== 34 && c !== 35 && c !== 38 && c !== 39 : c <= 32 ? c !== 32 && (c < 9 || c > 13) : !/\s/.test(text[k]);
      if (!valueChar) break;
      k += 1;
    }
    if (k > valueStart && isSensitiveQueryName(decodeQueryName(text.slice(i + 1, j)))) {
      out = (out ?? "") + text.slice(last, valueStart) + "[REDACTED]";
      last = k;
    }
    i = k;
  }
  return out === null ? text : out + text.slice(last);
}

function scrubDeepWithSorted(value, sorted, seen = new WeakSet(), depth = 0) {
  if (typeof value === "string") return scrubSecretsWithSorted(value, sorted);
  if (typeof value !== "object" || value === null || value instanceof Date || ArrayBuffer.isView(value)) return value;
  if (depth >= 64) return "[MaxDepth]";
  if (seen.has(value)) return "[Circular]";
  const isArray = Array.isArray(value), proto = isArray ? undefined : Object.getPrototypeOf(value);
  if (!isArray && proto !== Object.prototype && proto !== null) return value;
  seen.add(value);
  try {
    if (isArray) return value.map((item) => scrubDeepWithSorted(item, sorted, seen, depth + 1));
    const out = {};
    for (const key of Object.keys(value)) {
      const scrubbedKey = scrubSecretsWithSorted(key, sorted), scrubbedVal = scrubDeepWithSorted(value[key], sorted, seen, depth + 1);
      if (scrubbedKey === "__proto__") Object.defineProperty(out, scrubbedKey, { value: scrubbedVal, enumerable: true, writable: true, configurable: true });
      else out[scrubbedKey] = scrubbedVal;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/** Recursively scrubs secrets from strings, arrays, and object keys and values. */
export function scrubDeepValue(value, secrets) {
  return scrubDeepWithSorted(value, sortedSecretsFor(secrets));
}

export function scrubSecrets(text, secrets, triggers) {
  if (!text) return text;
  return scrubSecretsWithSorted(text, sortedSecretsFor(secrets), triggers);
}

function scrubSecretsWithSorted(text, sorted, precomputedTriggers) {
  if (!text) return text;
  let scrubbed = text, secretsReplaced = false;
  if (sorted) {
    for (const v of sorted) {
      if (scrubbed.includes(v)) { scrubbed = scrubbed.split(v).join("[REDACTED]"); secretsReplaced = true; }
    }
  }
  const triggers = precomputedTriggers && !secretsReplaced ? precomputedTriggers : analyzeSecretTriggers(scrubbed);
  if (!triggers) return scrubbed;
  const { hasColon, hasColonOrEq, hasQuerySep, hasNonPunctTrigger } = triggers;
  if (hasNonPunctTrigger && PEM_TRIGGER_RE.test(scrubbed)) {
    scrubbed = scrubbed.replace(/(?:\b[A-Za-z0-9_]*key["']?\s*[:=]\s*)?["']?\s*-----BEGIN[A-Z ]*-----[\s\S]{0,16384}?-----END [A-Z ]+-----["']?/gi, "[REDACTED]");
  }
  if (hasColon && scrubbed.includes("@") && scrubbed.includes("://") && URL_USERINFO_PRECHECK_RE.test(scrubbed)) {
    scrubbed = scrubbed.replace(/([a-z][a-z0-9+.-]{0,31}:\/\/)([^/\s?#:]*)(?::([^/\s?#]*))?@/gi, (match, scheme, user, password) =>
      !user && !password ? match : password === undefined ? `${scheme}[REDACTED]@` : `${scheme}[REDACTED]:[REDACTED]@`,
    );
  }
  if (hasQuerySep) {
    scrubbed = redactSensitiveQueryParams(scrubbed);
  }
  if (hasNonPunctTrigger && BEARER_TRIGGER_RE.test(scrubbed)) {
    scrubbed = scrubbed.replace(/\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi, "Bearer [REDACTED]");
  }
  if (hasColon && (scrubbed.length <= 256 || AUTH_HEADER_HINT_RE.test(scrubbed))) {
    scrubbed = scrubbed.replace(AUTH_HEADER_VALUE_RE, (_m, h) => `${h}: [REDACTED]`);
  }
  if (hasNonPunctTrigger) {
    for (const [tokens, re] of SECRET_PREFIX_RULES) {
      if (tokens.some((t) => scrubbed.includes(t))) scrubbed = scrubbed.replace(re, "[REDACTED]");
    }
  }
  if (hasColonOrEq && (scrubbed.length <= 256 || KEY_VALUE_HINT_RE.test(scrubbed))) {
    scrubbed = scrubbed.replace(
      KEY_VALUE_RE,
      (_m, name) => `${name}=[REDACTED]`,
    );
  }
  return scrubbed;
}

/** Normalizes backslashes to POSIX forward slashes. */
export const toPosixPath = (p) => String(p).replaceAll("\\", "/");

/** Returns true when `p` contains a colon outside a leading Windows drive prefix. */
export const hasNonDriveColon = (p) => String(p).replace(/^[A-Za-z]:(?:[\\/]|$)/, "").includes(":");

/** Formats and scrubs an error message, capped at 4000 characters. */
export const formatError = (error, secrets) => scrubSecrets(error instanceof Error ? error.message : String(error), secrets).slice(0, 4_000);

/** Computes Levenshtein edit distance between two strings. */
export function editDistance(a, b) {
  const l = String(a ?? ""), r = String(b ?? "");
  if (l === r) return 0;
  if (!l.length || !r.length) return l.length || r.length;
  let prev = Array.from({ length: r.length + 1 }, (_, i) => i);
  for (let i = 1, cur; i <= l.length; i += 1, prev = cur) {
    cur = [i];
    for (let j = 1; j <= r.length; j += 1) cur.push(Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (l[i - 1] === r[j - 1] ? 0 : 1)));
  }
  return prev[r.length];
}

/** Ranks candidate names closest to `target` using prefix, substring, and edit distance. */
export function suggestNames(target, candidates, max = 5) {
  const text = typeof target === "string" ? target : String(target ?? ""), lowered = text.toLowerCase();
  const scored = [...new Set((candidates ?? []).filter((c) => typeof c === "string" && c.length > 0))].map((candidate) => {
    const lc = candidate.toLowerCase();
    return { candidate, rank: lowered && lc.startsWith(lowered) ? 0 : lowered && lc.includes(lowered) ? 1 : 2, distance: editDistance(text, candidate) };
  });
  scored.sort((x, y) => x.rank - y.rank || x.distance - y.distance || x.candidate.localeCompare(y.candidate));
  return scored.slice(0, typeof max === "number" && Number.isFinite(max) ? Math.max(0, Math.trunc(max)) : 5).map((e) => e.candidate);
}

const ENV_TEMPLATE_BASENAMES = new Set([".env.example", ".env.sample", ".env.template"]);
const SENSITIVE_DIRECTORIES = new Set([".agy", ".antigravity", ".aws", ".azure", ".docker", ".gemini", ".gnupg", ".kube", ".secrets", ".ssh", "credentials", "credential", "secrets", "gcloud"]);
const SENSITIVE_BASENAMES = new Set([
  ".env", ".envrc", ".git-credentials", ".htpasswd", ".my.cnf", ".netrc", ".npmrc", ".pgpass", ".pypirc", ".vault-token",
  "application_default_credentials.json", "auth.json", "credentials", "credentials.json", "id_dsa", "id_ecdsa",
  "id_ed25519", "id_rsa", "known_hosts", "ntuser.dat", "oauth_creds.json", "secrets.json", "service-account.json", "service_account.json",
]);
const SENSITIVE_EXTENSIONS = new Set([".jks", ".kdbx", ".key", ".keystore", ".mobileconfig", ".ovpn", ".p12", ".p8", ".pem", ".pfx", ".ppk", ".tfvars"]);

export const ANSI_ESCAPE_RE = /\u001b\][^\u0007]*(?:\u0007|\u001b\\)|\u001b\[[0-?]*[ -/]*[@-~]|\u001b[@-_]/g;
export const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;
export const SENSITIVE_GLOB_NAMES = Object.freeze([...new Set([...SENSITIVE_DIRECTORIES, ...[...SENSITIVE_BASENAMES].map((name) => name.replace(/\.json$/, "")), ".git", "secret", "token"])]);

export function isPathInsideRoot(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

const isPathSlash = (c) => c === 47 || c === 92;
const nextPathSegmentStart = (text, length, from) => { while (from < length && isPathSlash(text.charCodeAt(from))) from += 1; return from; };
const nextPathSegmentEnd = (text, length, start) => { let end = start; while (end < length && !isPathSlash(text.charCodeAt(end))) end += 1; return end; };

function hasPathTraversalSegment(text, start, length) {
  for (let pos = start; pos < length; ) {
    const s = nextPathSegmentStart(text, length, pos), e = nextPathSegmentEnd(text, length, s);
    if (e === s) break;
    if (e - s === 2 && text.charCodeAt(s) === 46 && text.charCodeAt(s + 1) === 46) return true;
    pos = e;
  }
  return false;
}

function segmentLowerEquals(text, start, end, expected) {
  if (end - start !== expected.length) return false;
  for (let i = 0; i < expected.length; i += 1) {
    const c = text.charCodeAt(start + i);
    if (c > 127) return text.slice(start, end).toLowerCase() === expected;
    if ((c >= 65 && c <= 90 ? c + 32 : c) !== expected.charCodeAt(i)) return false;
  }
  return true;
}

function forEachColonPart(lowerSegment, visit) {
  for (let partStart = 0; ; ) {
    let partEnd = lowerSegment.indexOf(":", partStart);
    if (partEnd === -1) partEnd = lowerSegment.length;
    if (partEnd > partStart) {
      let trimmedEnd = partEnd;
      while (trimmedEnd > partStart && (lowerSegment.charCodeAt(trimmedEnd - 1) === 46 || lowerSegment.charCodeAt(trimmedEnd - 1) === 32)) trimmedEnd -= 1;
      if (visit(partStart === 0 && trimmedEnd === lowerSegment.length ? lowerSegment : lowerSegment.slice(partStart, trimmedEnd))) return true;
    }
    if (partEnd === lowerSegment.length) return false;
    partStart = partEnd + 1;
  }
}

const SENSITIVE_ID_RE = /^(?:id_rsa|id_dsa|id_ecdsa|id_ed25519)(?:\.|$)/i;
const SENSITIVE_SEGMENT_FIRST = (() => {
  const table = new Uint8Array(128);
  for (const ch of ".acgiknost") table[ch.charCodeAt(0)] = 1;
  return table;
})();

function isSensitiveDirectoryPart(s, blockGitDir) {
  return SENSITIVE_DIRECTORIES.has(s) || Boolean(blockGitDir && s === ".git") ||
    ((s === ".env" || s.startsWith(".env.")) && !ENV_TEMPLATE_BASENAMES.has(s)) ||
    (s.startsWith("id_") && SENSITIVE_ID_RE.test(s));
}

function isGeminiSkillsExemption(raw, length, segmentEnd, traversal) {
  if (traversal) return false;
  const firstStart = nextPathSegmentStart(raw, length, segmentEnd), firstEnd = nextPathSegmentEnd(raw, length, firstStart);
  const secondStart = nextPathSegmentStart(raw, length, firstEnd), secondEnd = nextPathSegmentEnd(raw, length, secondStart);
  return firstEnd > firstStart && secondEnd > secondStart &&
    segmentLowerEquals(raw, firstStart, firstEnd, "config") && segmentLowerEquals(raw, secondStart, secondEnd, "skills");
}

export function isSensitiveRelativePath(relativePath, options = {}) {
  const raw = typeof relativePath === "string" ? relativePath : String(relativePath ?? "");
  const length = raw.length;
  let scanStart = 0;
  if (options.allowDrivePrefix === true) {
    const drive = /^[\\/]?[A-Za-z]:[\\/]/.exec(raw);
    if (drive) scanStart = drive[0].length;
  }
  const blockColon = options.blockColonSegments === true;
  let pos = scanStart;
  let sawSegment = false;
  let traversal;
  let lastLowerSegment = "";
  const isSensitiveSegmentPart = (part, segmentEnd, blockGitDir) => {
    if (part === ".gemini") {
      if (traversal === undefined) traversal = hasPathTraversalSegment(raw, scanStart, length);
      if (isGeminiSkillsExemption(raw, length, segmentEnd, traversal)) return false;
    }
    return isSensitiveDirectoryPart(part, blockGitDir);
  };
  while (true) {
    const segmentStart = nextPathSegmentStart(raw, length, pos), segmentEnd = nextPathSegmentEnd(raw, length, segmentStart);
    pos = segmentEnd;
    if (pos <= segmentStart) break;
    sawSegment = true;
    let hasColon = false, needsLower = false;
    for (let i = segmentStart; i < segmentEnd; i += 1) {
      const c = raw.charCodeAt(i);
      if (c === 58) hasColon = true;
      else if ((c >= 65 && c <= 90) || c >= 128) needsLower = true;
    }
    if (!hasColon && !needsLower) {
      const rawSegment = raw.slice(segmentStart, segmentEnd);
      lastLowerSegment = rawSegment;
      let trimmedEnd = segmentEnd;
      while (trimmedEnd > segmentStart && (raw.charCodeAt(trimmedEnd - 1) === 46 || raw.charCodeAt(trimmedEnd - 1) === 32)) trimmedEnd -= 1;
      if (trimmedEnd > segmentStart && SENSITIVE_SEGMENT_FIRST[raw.charCodeAt(segmentStart)]) {
        const part = trimmedEnd === segmentEnd ? rawSegment : raw.slice(segmentStart, trimmedEnd);
        if (isSensitiveSegmentPart(part, segmentEnd, options.blockGitDir)) return true;
      }
      continue;
    }
    const segment = raw.slice(segmentStart, segmentEnd);
    const lowerSegment = needsLower ? segment.toLowerCase() : segment;
    lastLowerSegment = lowerSegment;
    if (blockColon && hasColon) return true;
    if (hasColon) {
      if (forEachColonPart(lowerSegment, (s) => isSensitiveSegmentPart(s, segmentEnd, options.blockGitDir))) return true;
    } else {
      let trimmedEnd = lowerSegment.length;
      while (trimmedEnd > 0 && (lowerSegment.charCodeAt(trimmedEnd - 1) === 46 || lowerSegment.charCodeAt(trimmedEnd - 1) === 32)) trimmedEnd -= 1;
      if (trimmedEnd > 0) {
        const part = trimmedEnd === lowerSegment.length ? lowerSegment : lowerSegment.slice(0, trimmedEnd);
        if (isSensitiveSegmentPart(part, segmentEnd, options.blockGitDir)) return true;
      }
    }
  }
  if (sawSegment && forEachColonPart(lastLowerSegment, (base) => {
    const dot = base.lastIndexOf(".");
    return SENSITIVE_BASENAMES.has(base) ||
      (base.startsWith("terraform.tfstate") && (base.length === 17 || base.charCodeAt(17) === 46)) ||
      ((base.startsWith("service") || base.startsWith("token")) && /^(?:service[-_]?account|token).+\.json$/i.test(base)) ||
      base === "token.json" ||
      (dot >= 0 && SENSITIVE_EXTENSIONS.has(base.slice(dot)));
  })) return true;
  return false;
}

const GLOB_SEGMENT_REGEXP_CACHE_LIMIT = 512;
const globSegmentRegExpCache = new Map();
const lowerGlobTargetsCache = new WeakMap();

function globSegmentRegExp(segment, checkRelativePath) {
  const star = checkRelativePath ? "[^/]*" : ".*", single = checkRelativePath ? "[^/]" : ".";
  const buildPattern = (allowCharacterClasses) => {
    let pattern = "";
    for (let i = 0; i < segment.length; i += 1) {
      const ch = segment[i];
      if (ch === "*") pattern += star;
      else if (ch === "?") pattern += single;
      else if (ch === "[" && allowCharacterClasses && segment.indexOf("]", i + 1) > i + 1) {
        const end = segment.indexOf("]", i + 1);
        let body = segment.slice(i + 1, end);
        if (body.startsWith("!") || body.startsWith("^")) body = `^${body.slice(1)}`;
        pattern += `[${body.replaceAll("\\", "\\\\")}]`;
        i = end;
      } else pattern += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
    return pattern;
  };
  try {
    return new RegExp(`^${buildPattern(true)}$`, "i");
  } catch {
    return new RegExp(`^${buildPattern(false)}$`, "i");
  }
}

function cachedGlobSegmentRegExp(segment, checkRelativePath) {
  const key = `${checkRelativePath ? 1 : 0}\0${segment}`;
  const cached = globSegmentRegExpCache.get(key);
  if (cached) return cached;
  const compiled = globSegmentRegExp(segment, checkRelativePath);
  if (globSegmentRegExpCache.size >= GLOB_SEGMENT_REGEXP_CACHE_LIMIT) globSegmentRegExpCache.delete(globSegmentRegExpCache.keys().next().value);
  globSegmentRegExpCache.set(key, compiled);
  return compiled;
}

function lowerGlobTargets(targets) {
  const cached = lowerGlobTargetsCache.get(targets);
  if (cached && cached.raw.length === targets.length && cached.raw.every((target, i) => target === targets[i])) return cached;
  const raw = [...targets], lower = raw.map((target) => target.toLowerCase());
  const entry = { raw, lower, set: new Set(lower) };
  lowerGlobTargetsCache.set(targets, entry); return entry;
}

/**
 * Returns true when a glob token has a segment matching any sensitive target.
 * @param {string} raw
 * @param {{ targets: readonly string[]; skipDoubleStar?: boolean; checkRelativePath?: boolean }} options
 */
export function matchesSensitiveGlobToken(raw, { targets, skipDoubleStar = false, checkRelativePath = false }) {
  if (!/[*?[\]]/.test(raw)) return false;
  const lowerTargets = lowerGlobTargets(targets);
  for (const segment of raw.replaceAll("\\", "/").split("/")) {
    if (!segment || (skipDoubleStar && segment === "**")) continue;
    if (/[*?[\]]/.test(segment)) {
      const re = cachedGlobSegmentRegExp(segment, checkRelativePath);
      if (targets.some((target) => re.test(target))) return true;
    } else if (lowerTargets.set.has(segment.toLowerCase()) || (checkRelativePath && isSensitiveRelativePath(segment, { blockGitDir: true }))) return true;
  }
  return false;
}

const RESOURCE_RELATIVE_OPTIONS = Object.freeze({ blockGitDir: true, allowDrivePrefix: true });
const EXTERNAL_SENSITIVE_OPTIONS = Object.freeze({ allowDrivePrefix: true, blockGitDir: true, blockColonSegments: true });

function inspectSensitiveResource(resource) {
  let value = String(resource ?? "").trim();
  if (!value) return { blocked: false, relative: undefined };
  const isHttp = /^https?:/i.test(value);
  if (isHttp || /^file:/i.test(value)) {
    if (isHttp) {
      value = value.replace(/^(https?:)[\\/]*/i, "$1//");
      const portVarMatch = SHELL_PORT_VAR_URL_RE.exec(value);
      const portVarName = portVarMatch ? (portVarMatch[2] ?? portVarMatch[3] ?? portVarMatch[4] ?? "") : "";
      if (portVarMatch && portVarName && !isSensitiveQueryName(portVarName)) value = `${portVarMatch[1]}:0${value.slice(portVarMatch[0].length)}`;
    }
    try {
      const url = new URL(value);
      if (url.username || url.password || [...url.searchParams.keys()].some(isSensitiveQueryName)) return { blocked: true, relative: undefined };
      if (isHttp) {
        try { value = decodeURIComponent(url.pathname); } catch { value = url.pathname; }
      } else {
        value = decodeURIComponent(url.pathname);
      }
    } catch {
      return { blocked: true, relative: undefined };
    }
  }
  const norm = path.posix.normalize(value.replaceAll("\\", "/").toLowerCase());
  if (norm === "/etc/shadow" || norm === "/etc/passwd" || norm.includes("/appdata/local/microsoft/credentials") || norm.includes("/appdata/roaming/microsoft/credentials") || /\/proc\/[^/]+\/environ$/.test(norm)) return { blocked: true, relative: undefined };
  return { blocked: false, relative: norm };
}

export function isSensitiveResource(resource) {
  const { blocked, relative } = inspectSensitiveResource(resource);
  return blocked || (relative !== undefined && isSensitiveRelativePath(relative, RESOURCE_RELATIVE_OPTIONS));
}

/** Returns true when an absolute external path matches sensitive path or resource rules. */
export function isSensitiveExternalPath(absolute) {
  return isSensitiveRelativePath(absolute, EXTERNAL_SENSITIVE_OPTIONS) || inspectSensitiveResource(absolute).blocked;
}
