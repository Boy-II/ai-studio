import { invalidField } from './errors.ts';

/**
 * Query parameter names that may carry credentials/tokens/codes. Matches the
 * G review required pattern: /(key|token|sig|signature|secret|password|auth|session|cookie|code)/i
 */
const SENSITIVE_QUERY_KEY_PATTERN =
  /(key|token|sig|signature|secret|password|auth|session|cookie|code)/i;

const URL_SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const EMBEDDED_URL_TEST = /[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s]+/;
const EMBEDDED_URL_GLOBAL = /[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s]+/g;

/**
 * Sanitize a URL before persistence/response:
 * - drop userinfo (username/password)
 * - drop query parameters whose name matches SENSITIVE_QUERY_KEY_PATTERN
 * - drop fragment
 * Unparseable URLs are rejected with 400 validation_error (invalid_url) and
 * must not be written.
 */
export function sanitizeUrl(raw: string, field: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    invalidField(field, 'Must be a valid URL', 'invalid_url');
  }
  parsed.username = '';
  parsed.password = '';
  parsed.hash = '';

  const keptParams = new URLSearchParams();
  for (const [key, value] of parsed.searchParams.entries()) {
    if (SENSITIVE_QUERY_KEY_PATTERN.test(key)) continue;
    keptParams.append(key, value);
  }
  parsed.search = keptParams.toString();
  return parsed.toString();
}

/**
 * source_reference is usually a human reference string (not necessarily a URL).
 * When it is URL-like (whole value or embedded scheme:// URLs), sanitize URL
 * credentials/query secrets/fragments with the same rules as source_url.
 */
export function sanitizeSourceReference(raw: string, field = 'source_reference'): string {
  const trimmed = raw.trim();
  if (URL_SCHEME_PATTERN.test(trimmed) && !/\s/.test(trimmed)) {
    return sanitizeUrl(trimmed, field);
  }
  if (!EMBEDDED_URL_TEST.test(raw)) return raw;
  return raw.replace(EMBEDDED_URL_GLOBAL, (match) => sanitizeUrl(match, field));
}
