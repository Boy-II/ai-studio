import { invalidField } from './errors.ts';

/**
 * Credential-like names (case-insensitive substring match). Used both to
 * reject sensitive keys and as a conservative value/reference blacklist check.
 */
const SENSITIVE_QUERY_KEY_PATTERN =
  /(key|token|sig|secret|passw|pwd|auth|session|sess|sid|cookie|code|jwt|bearer|credential|access)/i;

/** Conservative positive allowlists for raw query parameter names and values. */
const SAFE_PARAM_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
const SAFE_PARAM_VALUE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/**
 * Conservative positive allowlist for non-URL plain source_reference text.
 * R1: allows common Traditional-Chinese fullwidth punctuation ONLY here (plain
 * source_reference, never URL query params): ，。、：；「」『』《》〈〉（）！—…・
 * R1-B1: fullwidth query/meta characters ＝？＆％＜＞ and ASCII = ? & % < > are
 * excluded/rejected; fullwidth colon/letters are scheme-checked via NFKC.
 */
const SAFE_PLAIN_REFERENCE_PATTERN =
  /^[\p{L}\p{N}\p{M}\s._\-§:#()\[\]/，。、：；「」『』《》〈〉（）！—…・]+$/u;

const ALLOWED_URL_PROTOCOLS = new Set(['http:', 'https:']);
const WHOLE_URI_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:[^\s]*$/;
const SCHEME_PREFIX_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]*[:：]/;
/** Stop embedded URL matching at fullwidth punctuation so trailing text is preserved. */
const EMBEDDED_URL_TEST =
  /[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s，。、：；「」『』《》〈〉（）！？—…・]+/;
const EMBEDDED_URL_GLOBAL =
  /[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s，。、：；「」『』《》〈〉（）！？—…・]+/g;
const DANGEROUS_SCHEME_PATTERN = /\b(?:javascript|data|file|ftp|vbscript)\s*:/i;
const SCHEME_WITH_SLASHES_PATTERN = /[A-Za-z][A-Za-z0-9+.-]*\s*[:：]\s*\/\//;
const BEARER_PATTERN = /\bBearer(?:\s+\S+)?/i;
const TOKEN_LIKE_PATTERN =
  /(?:^|[^A-Za-z0-9])(?:sk|pk|rk|ghp|gho|xox[baprs])[-_][A-Za-z0-9_-]{2,}|eyJ[A-Za-z0-9_-]{8,}\b|[A-Fa-f0-9]{32,}/i;
const SUSPICIOUS_WWW_PATTERN = /\bwww\.[A-Za-z0-9-]+/i;
const ASSIGNMENT_PATTERN =
  /(?:^|[?&;\s,()[\]{}，。、：；「」『』《》〈〉（）！？—…・])([A-Za-z0-9_%+.-]+)\s*=/g;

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

/**
 * Variants used ONLY for scheme/credential guards (never for persistence):
 * original, URI-decoded, NFKC-normalized (fullwidth ASCII/colon -> ASCII),
 * and decoded NFKC forms.
 */
function checkVariants(value: string): string[] {
  const variants = new Set<string>();
  for (const decoded of decodeRepeatedly(value)) {
    variants.add(decoded);
    const nfkc = decoded.normalize('NFKC');
    variants.add(nfkc);
    for (const decodedNfkc of decodeRepeatedly(nfkc)) variants.add(decodedNfkc);
  }
  return [...variants];
}

function isSensitiveKeyName(name: string): boolean {
  return decodeRepeatedly(name).some((candidate) => SENSITIVE_QUERY_KEY_PATTERN.test(candidate));
}

function isSafeParamKey(rawKey: string): boolean {
  if (rawKey.includes('%')) return false;
  if (!SAFE_PARAM_KEY_PATTERN.test(rawKey)) return false;
  if (isSensitiveKeyName(rawKey)) return false;
  return true;
}

function isSafeParamValue(rawValue: string): boolean {
  if (rawValue.includes('%')) return false;
  if (!SAFE_PARAM_VALUE_PATTERN.test(rawValue)) return false;
  if (SENSITIVE_QUERY_KEY_PATTERN.test(rawValue)) return false;
  if (BEARER_PATTERN.test(rawValue)) return false;
  if (TOKEN_LIKE_PATTERN.test(rawValue)) return false;
  return true;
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
  for (const variant of checkVariants(reference)) {
    if (BEARER_PATTERN.test(variant)) return true;
    if (DANGEROUS_SCHEME_PATTERN.test(variant)) return true;
    if (TOKEN_LIKE_PATTERN.test(variant)) return true;
    if (SUSPICIOUS_WWW_PATTERN.test(variant)) return true;
    ASSIGNMENT_PATTERN.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = ASSIGNMENT_PATTERN.exec(variant)) !== null) {
      const key = match[1] as string;
      if (isSensitiveKeyName(key)) return true;
    }
  }
  return false;
}

function containsSchemeWithSlashes(text: string): boolean {
  return checkVariants(text).some((variant) => SCHEME_WITH_SLASHES_PATTERN.test(variant));
}

function assertAllowedHttpUrl(url: URL, field: string): void {
  if (!ALLOWED_URL_PROTOCOLS.has(url.protocol)) {
    invalidField(field, 'URL scheme must be http or https', 'invalid_url');
  }
}

/**
 * Positive-allowlist query sanitizer (silver-wolf N2 conservative strategy):
 * only raw `name=value` pairs where raw name matches
 * /^[A-Za-z][A-Za-z0-9_-]{0,31}$/ and raw value matches
 * /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/ and neither is credential/token-like are
 * kept. Any encoded (`%`), semicolon, equals/colon/slash/backslash/whitespace/
 * quote/control, over-length, unknown weird or token-like param is dropped whole
 * (never partially retained). Safe params such as ok=1, x=1, safe_ok=1 survive.
 */
function sanitizeQueryParams(parsed: URL): void {
  const rawSearch = parsed.search.startsWith('?') ? parsed.search.slice(1) : parsed.search;
  const kept: string[] = [];
  if (rawSearch.length > 0) {
    for (const pair of rawSearch.split('&')) {
      if (pair.length === 0) continue;
      const equalsIndex = pair.indexOf('=');
      if (equalsIndex <= 0) continue; // require explicit name=value
      const rawKey = pair.slice(0, equalsIndex);
      const rawValue = pair.slice(equalsIndex + 1);
      if (!isSafeParamKey(rawKey)) continue;
      if (!isSafeParamValue(rawValue)) continue;
      if (valueHasSensitiveFragment(rawValue)) continue;
      kept.push(pair);
    }
  }
  parsed.search = kept.length > 0 ? `?${kept.join('&')}` : '';
}

/**
 * Sanitize an http(s) URL before persistence/response:
 * - only http:/https: are accepted (javascript:, data:, file:, ftp:, foo: etc -> 400 invalid_url)
 * - drop userinfo (username/password)
 * - drop query parameters unless both raw name and value pass the conservative
 *   positive allowlist and are not credential/token-like (encoded names/values,
 *   semicolon/equals/%/slash/backslash/whitespace fragments, duplicates of
 *   sensitive names and sensitive values are dropped whole)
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
  sanitizeQueryParams(parsed);
  return parsed.toString();
}

/**
 * source_reference is usually a human reference string (not necessarily a URL).
 * Conservative positive retention:
 * - Whole URI-like values only accept http/https (via sanitizeUrl); other
 *   schemes (javascript:/data:/file:/ftp:/foo:/mailto:) -> 400 invalid_url.
 * - Embedded http(s) URLs are sanitized with source_url rules; embedded
 *   unparseable/non-http(s) URLs or credential residue -> 400 invalid_url.
 * - Plain non-URL references are retained only if they pass a conservative
 *   positive character allowlist (Unicode letters/numbers/marks, whitespace,
 *   . _ - § : / # ( ) [ ] plus common fullwidth punctuation
 *   ，。、：；「」『』《》〈〉（）！—…・; fullwidth query/meta ＝？＆％＜＞ and ASCII
 *   = ? & % < > ; control, quotes... are rejected) and contain no
 *   Bearer/token/sk-like credential pattern, sensitive assignment
 *   (token=, www.h.com/?token=x), or dangerous scheme; otherwise 400 invalid_url.
 *   Scheme-like prefixes are rejected after NFKC/decoding (fullwidth colon or
 *   fullwidth ASCII letters such as javascript：/ｊａｖａｓｃｒｉｐｔ:/https：//...)
 *   except genuine raw ASCII http(s) URLs handled by sanitizeUrl. The original
 *   raw string is returned unchanged for accepted references.
 */
export function sanitizeSourceReference(raw: string, field = 'source_reference'): string {
  const trimmed = raw.trim();
  // Genuine ASCII whole http(s) URL (protocol enforced by sanitizeUrl).
  if (WHOLE_URI_PATTERN.test(trimmed)) {
    return sanitizeUrl(trimmed, field);
  }
  // R1-B1: any other scheme-like plain prefix (ASCII/fullwidth colon, or
  // fullwidth ASCII letters normalized by NFKC) is rejected fail-closed.
  for (const variant of checkVariants(trimmed)) {
    if (SCHEME_PREFIX_PATTERN.test(variant.trim())) {
      invalidField(
        field,
        'Reference must not start with a URL scheme (use a genuine ASCII http/https URL)',
        'invalid_url'
      );
    }
  }
  if (EMBEDDED_URL_TEST.test(raw)) {
    const segments: string[] = [];
    let cursor = 0;
    const sanitized = raw.replace(EMBEDDED_URL_GLOBAL, (match, offset: number) => {
      segments.push(raw.slice(cursor, offset));
      cursor = offset + match.length;
      return sanitizeUrl(match, field);
    });
    segments.push(raw.slice(cursor));
    if (containsCredentialInReference(sanitized)) {
      invalidField(field, 'Reference contains credential material or invalid URL', 'invalid_url');
    }
    for (const segment of segments) {
      const segmentTrimmed = segment.trim();
      if (segmentTrimmed.length === 0) continue;
      if (
        containsCredentialInReference(segment) ||
        containsSchemeWithSlashes(segment) ||
        !SAFE_PLAIN_REFERENCE_PATTERN.test(segmentTrimmed)
      ) {
        invalidField(
          field,
          'Reference around an embedded URL contains unsafe or unsupported characters',
          'invalid_url'
        );
      }
    }
    return sanitized;
  }
  if (containsSchemeWithSlashes(trimmed)) {
    invalidField(field, 'Reference contains an unsupported URL scheme', 'invalid_url');
  }
  if (containsCredentialInReference(raw)) {
    invalidField(field, 'Reference contains credential material or sensitive query', 'invalid_url');
  }
  if (!SAFE_PLAIN_REFERENCE_PATTERN.test(trimmed)) {
    invalidField(
      field,
      'Reference must be a safe plain reference or an http(s) URL',
      'invalid_url'
    );
  }
  return raw;
}
