import { invalidField } from './errors.ts';

/**
 * Query parameter / credential assignment names that may carry secrets.
 * Extended N2 list; case-insensitive substring match.
 */
const SENSITIVE_QUERY_KEY_PATTERN =
  /(key|token|sig|secret|passw|pwd|auth|session|sess|sid|cookie|code|jwt|bearer|credential|access)/i;

const ALLOWED_URL_PROTOCOLS = new Set(['http:', 'https:']);
const WHOLE_URI_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:[^\s]*$/;
const EMBEDDED_URL_TEST = /[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s]+/;
const EMBEDDED_URL_GLOBAL = /[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s]+/g;
const DANGEROUS_SCHEME_PATTERN = /\b(?:javascript|data|file|ftp):/i;
const BEARER_PATTERN = /\bBearer\s+\S+/i;
const ASSIGNMENT_PATTERN = /(?:^|[?&;\s,()[\]{}])([A-Za-z0-9_%+.-]+)\s*=/g;

function decodeRepeatedly(value: string, maxRounds = 3): string[] {
  const variants: string[] = [value];
  let current = value;
  for (let index = 0; index < maxRounds; index += 1) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(current.replace(/\+/g, ' '));
    } catch {
      break;
    }
    if (decoded === current) break;
    variants.push(decoded);
    current = decoded;
  }
  return variants;
}

function isSensitiveKeyName(name: string): boolean {
  return decodeRepeatedly(name).some((candidate) => SENSITIVE_QUERY_KEY_PATTERN.test(candidate));
}

function valueHasSensitiveFragment(value: string): boolean {
  for (const variant of decodeRepeatedly(value)) {
    if (BEARER_PATTERN.test(variant)) return true;
    for (const segment of variant.split(';')) {
      const trimmed = segment.trim();
      if (trimmed.length === 0) continue;
      if (BEARER_PATTERN.test(trimmed)) return true;
      const equalsIndex = trimmed.indexOf('=');
      if (equalsIndex > 0) {
        const segmentKey = trimmed.slice(0, equalsIndex).trim();
        if (isSensitiveKeyName(segmentKey)) return true;
      }
    }
  }
  return false;
}

function containsCredentialInReference(reference: string): boolean {
  for (const variant of decodeRepeatedly(reference)) {
    if (BEARER_PATTERN.test(variant)) return true;
    if (DANGEROUS_SCHEME_PATTERN.test(variant)) return true;
    ASSIGNMENT_PATTERN.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = ASSIGNMENT_PATTERN.exec(variant)) !== null) {
      const key = match[1] as string;
      if (isSensitiveKeyName(key)) return true;
    }
  }
  return false;
}

function assertAllowedHttpUrl(url: URL, field: string): void {
  if (!ALLOWED_URL_PROTOCOLS.has(url.protocol)) {
    invalidField(field, 'URL scheme must be http or https', 'invalid_url');
  }
}

/**
 * Sanitize an http(s) URL before persistence/response:
 * - only http:/https: are accepted (javascript:, data:, file:, ftp:, foo: etc -> 400 invalid_url)
 * - drop userinfo (username/password)
 * - drop query parameters whose decoded (including repeatedly percent-encoded)
 *   name matches SENSITIVE_QUERY_KEY_PATTERN
 * - drop a parameter when any `;`-separated value fragment contains a sensitive
 *   assignment or Bearer credential (e.g. `a=1;token=x` drops `a`; safe `ok=1` preserved)
 * - drop fragment
 * Unparseable URLs are rejected with 400 validation_error (invalid_url) and
 * must not be written.
 */
export function sanitizeUrl(raw: string, field: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    invalidField(field, 'Must be a valid http(s) URL', 'invalid_url');
  }
  assertAllowedHttpUrl(parsed, field);
  parsed.username = '';
  parsed.password = '';
  parsed.hash = '';

  const keptParams = new URLSearchParams();
  for (const [key, value] of parsed.searchParams.entries()) {
    if (isSensitiveKeyName(key)) continue;
    if (valueHasSensitiveFragment(value)) continue;
    keptParams.append(key, value);
  }
  parsed.search = keptParams.toString();
  return parsed.toString();
}

/**
 * source_reference is usually a human reference string (not necessarily a URL).
 * - Full URL-like values (http/https) are sanitized with sanitizeUrl; other
 *   schemes (javascript:/data:/file:/ftp:/foo:) are rejected 400 invalid_url.
 * - Embedded URLs in plain text are sanitized with http(s)-only rules; embedded
 *   unparseable or non-http(s) URLs are rejected 400 invalid_url.
 * - Plain non-URL references containing credential patterns (Bearer tokens,
 *   sensitive `key=value`/query assignments such as token=abc or
 *   www.h.com/?token=x) are rejected 400 invalid_url; normal references remain.
 */
export function sanitizeSourceReference(raw: string, field = 'source_reference'): string {
  const trimmed = raw.trim();
  if (WHOLE_URI_PATTERN.test(trimmed)) {
    // Whole URI-like value: sanitizeUrl enforces http/https only and parses.
    return sanitizeUrl(trimmed, field);
  }
  if (EMBEDDED_URL_TEST.test(raw)) {
    const sanitized = raw.replace(EMBEDDED_URL_GLOBAL, (match) => sanitizeUrl(match, field));
    if (containsCredentialInReference(sanitized)) {
      invalidField(field, 'Reference contains credential material or invalid URL', 'invalid_url');
    }
    return sanitized;
  }
  if (containsCredentialInReference(raw)) {
    invalidField(field, 'Reference contains credential material or sensitive query', 'invalid_url');
  }
  return raw;
}
