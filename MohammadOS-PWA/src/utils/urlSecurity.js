// src/utils/urlSecurity.js
// D1.10-H4: canonical external-URL contract for user/import-supplied links.
//
// OWASP XSS Prevention Cheat Sheet: allow-list http/https only, reject the
// javascript:/data: protocols, and canonicalize input BEFORE validation.
// The WHATWG URL parser (used here via the global URL constructor) performs
// the canonicalization: it is case-insensitive for the scheme and strips
// embedded tab/newline characters, so "JaVaScRiPt:" and "java\tscript:"
// resolve to "javascript:" and are rejected by the protocol check.
//
// Protocol-relative URLs ("//host") are REJECTED: without a base they cannot
// be parsed as absolute URLs, and inheriting the current scheme is not a
// property we want from untrusted import data.

const ALLOWED_PROTOCOLS = new Set(["http:", "https:"]);

export function isSafeExternalUrl(value) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (trimmed === "") return false;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  return ALLOWED_PROTOCOLS.has(parsed.protocol);
}

export function assertOptionalSafeExternalUrl(value, fieldName = "URL") {
  if (value === undefined || value === null || value === "") return;
  if (!isSafeExternalUrl(value)) {
    throw new Error(`${fieldName} must be an absolute http(s) URL or empty.`);
  }
}
