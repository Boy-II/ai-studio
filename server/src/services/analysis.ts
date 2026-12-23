import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { toIsoTimestamp } from '../db.ts';
import { ApiError, validationDetail, validationError } from '../errors.ts';
import { isPlainObject } from '../mapping.ts';
import {
  assertOnlyKeys,
  validateUuidPathParam
} from '../validation.ts';
import { isUuid } from '../utils.ts';

const CANDIDATE_KINDS = ['vocabulary', 'model_rule', 'layout_template'] as const;
const CANDIDATE_STATUSES = [
  'returned_pending',
  'routed_vocabulary',
  'pending_approval',
  'approved',
  'rejected'
] as const;
const BATCH_MODES = ['manual', 'immediate', 'background'] as const;
const MODEL_VALUES = ['generic', 'anima', 'moss', 'krea2', 'h3_image'] as const;
const SEARCH_ENTITY_TYPES = [
  'source',
  'source_snapshot',
  'asset_version',
  'character',
  'character_version',
  'appearance_variant',
  'costume',
  'costume_version',
  'vocabulary_entry',
  'model_rule_version',
  'layout_template_version',
  'recipe_snapshot'
] as const;

type JsonObject = Record<string, unknown>;

interface CitationLocator {
  start: number;
  end: number;
}

interface CitationRecord {
  quote: string | null;
  locator: CitationLocator | null;
}

interface RejectionDetail {
  code: string;
  message: string;
  [key: string]: unknown;
}

interface ProvenanceRecord {
  mode: 'manual' | 'llm';
  endpoint_label: string | null;
  model: string | null;
  config_version: string | null;
  called_at: string | null;
}

export interface AnalysisBatchRecord {
  id: string;
  batch_code: string;
  mode: (typeof BATCH_MODES)[number];
  status: 'open' | 'running' | 'completed' | 'failed';
  label: string | null;
  rollback: {
    rolled_back_at: string | null;
    rolled_back_by: string | null;
    reason: string | null;
    vocabulary_entry_ids: string[];
  } | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface AnalysisCandidateRecord {
  id: string;
  snapshot_id: string;
  batch_id: string;
  kind: (typeof CANDIDATE_KINDS)[number];
  name: string;
  content: string;
  model_applicability: string[];
  citation: CitationRecord;
  provenance: ProvenanceRecord;
  status: (typeof CANDIDATE_STATUSES)[number];
  rejection: RejectionDetail | null;
  attempts: number;
  routing: JsonObject;
  history: Array<{ at: string; type: string }>;
  created_at: string;
  updated_at: string;
}

export interface RuleRecord {
  id: string;
  candidate_id: string | null;
  snapshot_id: string | null;
  batch_id: string | null;
  kind: 'model_rule' | 'layout_template';
  name: string;
  content: string;
  model_applicability: string[] | null;
  model_scope: string | null;
  status: 'pending_approval' | 'approved' | 'rejected';
  enabled: boolean;
  approved_by: string | null;
  approved_at: string | null;
  rejected_by: string | null;
  rejected_at: string | null;
  rejection_reason: string | null;
  created_at: string;
  updated_at: string;
}

function validationFailure(field: string, code: string, message: string): ApiError {
  return validationError([validationDetail(field, code, message)]);
}

function invalid(field: string, message: string, code = 'invalid_value'): never {
  throw validationFailure(field, code, message);
}

function analysisError(status: number, code: string, field: string, message: string): ApiError {
  return new ApiError(status, code, message, [validationDetail(field, code, message)]);
}

function mapAnalysisPgError(error: unknown, field: string): never {
  if (error instanceof ApiError) throw error;
  const code = (error as { code?: string } | null)?.code;
  const message =
    error instanceof Error ? error.message : typeof error === 'string' ? error : 'Database error';
  if (code === 'P0002') throw analysisError(404, 'not_found', field, message);
  if (code === '22023') throw analysisError(400, 'validation_error', field, message);
  if (code === '23505' || code === '55000') {
    throw analysisError(409, 'conflict', field, message);
  }
  if (code === '42501') throw analysisError(403, 'forbidden', field, message);
  throw error;
}

function expectBody(rawBody: unknown): JsonObject {
  if (!isPlainObject(rawBody)) {
    throw validationFailure('body', 'invalid_type', 'Request body must be a JSON object');
  }
  return rawBody;
}

function canonicalizeValue(value: unknown): unknown {
  if (value === null) return null;
  if (typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError('canonical JSON does not support non-finite numbers');
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => {
      const normalized = canonicalizeValue(item);
      return normalized === undefined ? null : normalized;
    });
  }
  if (typeof value === 'object') {
    const record = value as JsonObject;
    const result: JsonObject = {};
    for (const key of Object.keys(record).sort()) {
      const normalized = canonicalizeValue(record[key]);
      if (normalized !== undefined) result[key] = normalized;
    }
    return result;
  }
  return undefined;
}

/** C canonical JSON: keys recursively sorted, no whitespace, UTF-8 string. */
export function canonicalJsonStringify(value: unknown): string {
  const normalized = canonicalizeValue(value);
  if (normalized === undefined) {
    throw new TypeError('canonical JSON requires a JSON-compatible value');
  }
  return JSON.stringify(normalized);
}

export function computeRequestHash(payload: unknown): string {
  return createHash('sha256')
    .update(canonicalJsonStringify(payload), 'utf8')
    .digest('hex');
}

function requestHash(payload: unknown): string {
  return computeRequestHash(payload);
}

function optionalIdempotencyKey(obj: JsonObject): string | null {
  const raw = obj.idempotency_key;
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') {
    invalid('idempotency_key', 'Must be a string', 'invalid_type');
  }
  const length = Array.from(raw).length;
  if (length < 1 || length > 128) {
    invalid('idempotency_key', 'Must be 1..128 characters', 'invalid_length');
  }
  return raw;
}

function oneOf<T extends string>(
  value: unknown,
  allowed: readonly T[],
  field: string
): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    invalid(field, `Must be one of: ${allowed.join(', ')}`);
  }
  return value as T;
}

function requireNonEmptyString(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    invalid(field, 'Must be a non-empty string', 'required');
  }
  if (value.length > maxLength) {
    invalid(field, `Must be at most ${maxLength} characters`, 'too_long');
  }
  return value;
}

function optionalLabel(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.trim().length === 0) {
    invalid('label', 'Must be a non-empty string', 'required');
  }
  if (value.length > 200) {
    invalid('label', 'Must be at most 200 characters', 'too_long');
  }
  return value.trim();
}

function normalizeCitation(raw: unknown): CitationRecord {
  if (!isPlainObject(raw)) return { quote: null, locator: null };
  const quote = typeof raw.quote === 'string' ? raw.quote : null;
  let locator: CitationLocator | null = null;
  if (isPlainObject(raw.locator)) {
    const start = raw.locator.start;
    const end = raw.locator.end;
    if (typeof start === 'number' && typeof end === 'number') {
      locator = { start, end };
    }
  }
  return { quote, locator };
}

function mismatchPosition(
  content: string,
  offset: number
): { line: number; column: number } {
  const safeOffset = Math.max(0, Math.min(offset, content.length));
  let line = 1;
  let lastNewline = -1;
  for (let index = 0; index < safeOffset; index += 1) {
    if (content.charCodeAt(index) === 10) {
      line += 1;
      lastNewline = index;
    }
  }
  return { line, column: safeOffset - lastNewline };
}

/**
 * C canonical citation verification: UTF-16 code units (String#slice), exact
 * comparison without trimming or Unicode normalization. Malformed values are
 * normalized to nulls and become returned_pending, not HTTP errors.
 */
function verifyCitation(
  snapshotContent: string,
  citation: CitationRecord
): { verified: boolean; rejection: RejectionDetail | null } {
  if (citation.quote === null || citation.quote.trim().length === 0) {
    return {
      verified: false,
      rejection: {
        code: 'citation_missing',
        message: '來源引用缺漏，候選已退回待處理',
        locator: citation.locator
      }
    };
  }
  const locator = citation.locator;
  if (
    locator === null ||
    !Number.isInteger(locator.start) ||
    !Number.isInteger(locator.end) ||
    locator.start < 0 ||
    locator.end <= locator.start
  ) {
    return {
      verified: false,
      rejection: {
        code: 'locator_invalid',
        message: '原文定位無效，候選已退回待處理',
        locator,
        expected_quote: citation.quote
      }
    };
  }
  if (locator.end > snapshotContent.length) {
    return {
      verified: false,
      rejection: {
        code: 'locator_out_of_range',
        message: '原文定位超出快照長度，候選已退回待處理',
        locator,
        expected_quote: citation.quote,
        source_length: snapshotContent.length
      }
    };
  }
  const actual = snapshotContent.slice(locator.start, locator.end);
  if (actual === citation.quote) return { verified: true, rejection: null };

  const maxCompare = Math.min(actual.length, citation.quote.length);
  let firstMismatch = 0;
  while (
    firstMismatch < maxCompare &&
    actual.charCodeAt(firstMismatch) === citation.quote.charCodeAt(firstMismatch)
  ) {
    firstMismatch += 1;
  }
  const sourceOffset = locator.start + firstMismatch;
  const { line, column } = mismatchPosition(snapshotContent, sourceOffset);
  return {
    verified: false,
    rejection: {
      code: 'quote_mismatch',
      message: '來源引用與原文定位字串不符，候選已退回待處理',
      locator,
      expected_quote: citation.quote,
      actual_excerpt: actual,
      first_mismatch_offset: firstMismatch,
      source_offset: sourceOffset,
      line,
      column
    }
  };
}

function findCredentialValuePattern(
  value: string
): { code: string; message: string } | null {
  for (const match of value.matchAll(/(?<![a-z0-9])([a-z][a-z0-9+.-]*):\/\//gi)) {
    const scheme = (match[1] as string).toLowerCase();
    if (scheme !== 'http' && scheme !== 'https') {
      return { code: 'unsafe_url_scheme', message: '不得包含非 http(s) URL scheme' };
    }
  }
  const patterns: Array<{ code: string; pattern: RegExp; message: string }> = [
    {
      code: 'unsafe_url_scheme',
      pattern: /(?:^|[^a-z0-9])(?:javascript|data|file|ftp|mailto|vbscript|blob):/i,
      message: '不得包含非 http(s) URL scheme'
    },
    {
      code: 'url_userinfo_credential',
      pattern: /[a-z][a-z0-9+.-]*:\/\/[^/\s@]*@/i,
      message: '不得包含 URL userinfo 憑證'
    },
    {
      code: 'sensitive_query_credential',
      pattern:
        /[?&][^=&\s]*(?:key|token|sig|signature|secret|password|auth|session|cookie|code)[^=&\s]*=/i,
      message: '不得包含敏感 query 參數'
    },
    {
      code: 'secret_token_prefix',
      pattern: /(?:^|[^a-z0-9])sk-[a-z0-9_-]+/i,
      message: '不得包含 sk- 憑證樣式'
    },
    {
      code: 'bearer_credential',
      pattern: /\bbearer\s+[a-z0-9._~+/=-]+/i,
      message: '不得包含 Bearer 憑證樣式'
    },
    {
      code: 'credential_keyword',
      pattern:
        /(?<![a-z0-9])(?:api[_-]?key|token|password|passwd|secret|credential|authorization)(?![a-z0-9])/i,
      message: '不得包含憑證關鍵字樣式'
    },
    {
      code: 'credential_assignment',
      pattern:
        /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|secret|credential|authorization)\s*[:=]\s*\S+/i,
      message: '不得包含憑證指派樣式'
    }
  ];
  for (const candidate of patterns) {
    if (candidate.pattern.test(value)) {
      return { code: candidate.code, message: candidate.message };
    }
  }
  return null;
}

function assertNoCredentialKeys(value: JsonObject, label: string): void {
  const forbidden =
    /(secret|token|password|passwd|api[_-]?key|credential|authorization|auth[_-]?header)/i;
  for (const key of Object.keys(value)) {
    if (forbidden.test(key)) {
      throw validationFailure(
        `${label}.${key}`,
        'invalid_key',
        `Analysis provenance must not contain credential fields (${key})`
      );
    }
  }
}

function assertNoCredentialValues(value: JsonObject, label: string): void {
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw !== 'string') continue;
    const hit = findCredentialValuePattern(raw);
    if (hit) {
      throw validationFailure(
        `${label}.${key}`,
        'invalid_value',
        `${label}.${key} ${hit.message}`
      );
    }
  }
}

function parseProvenance(raw: unknown): ProvenanceRecord {
  if (raw === undefined || raw === null) {
    return {
      mode: 'manual',
      endpoint_label: null,
      model: null,
      config_version: null,
      called_at: null
    };
  }
  if (!isPlainObject(raw)) {
    invalid('provenance', 'Must be a JSON object or null', 'invalid_type');
  }
  const record = raw as JsonObject;
  assertNoCredentialKeys(record, 'provenance');
  const allowedKeys = new Set(['mode', 'endpoint_label', 'model', 'config_version', 'called_at']);
  for (const key of Object.keys(record)) {
    if (!allowedKeys.has(key)) {
      throw validationFailure(
        `provenance.${key}`,
        'unknown_field',
        `Unknown provenance field '${key}'`
      );
    }
  }
  assertNoCredentialValues(record, 'provenance');

  const mode =
    record.mode === undefined ? 'manual' : oneOf(record.mode, ['manual', 'llm'] as const, 'provenance.mode');
  if (mode === 'manual') {
    for (const key of ['endpoint_label', 'model', 'config_version', 'called_at'] as const) {
      if (record[key] !== undefined && record[key] !== null) {
        invalid(
          `provenance.${key}`,
          `Manual provenance must not set provenance.${key}`
        );
      }
    }
    return {
      mode: 'manual',
      endpoint_label: null,
      model: null,
      config_version: null,
      called_at: null
    };
  }

  const endpointLabel = requireNonEmptyString(
    record.endpoint_label,
    'provenance.endpoint_label',
    500
  );
  const model = requireNonEmptyString(record.model, 'provenance.model', 500);
  const configVersion = requireNonEmptyString(
    record.config_version,
    'provenance.config_version',
    200
  );
  const calledAt = requireNonEmptyString(record.called_at, 'provenance.called_at', 100);
  if (Number.isNaN(Date.parse(calledAt))) {
    invalid('provenance.called_at', 'provenance.called_at must be an ISO timestamp');
  }
  return {
    mode: 'llm',
    endpoint_label: endpointLabel,
    model,
    config_version: configVersion,
    called_at: calledAt
  };
}

function validateModelApplicability(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    invalid('model_applicability', 'Must be a non-empty array', 'invalid_type');
  }
  const values: string[] = [];
  for (const item of raw) {
    const model = oneOf(item, MODEL_VALUES, 'model_applicability');
    if (values.includes(model)) {
      invalid('model_applicability', `Duplicate model applicability: ${model}`);
    }
    values.push(model);
  }
  return values;
}

function parsePgJsonObject(value: unknown): JsonObject {
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      return isPlainObject(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return isPlainObject(value) ? value : {};
}

function parsePgJsonArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function nullableIso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return toIsoTimestamp(value as Date | string);
}

function mapBatchRow(row: Record<string, unknown>): AnalysisBatchRecord {
  const rawRollback = row.rollback;
  let rollback: AnalysisBatchRecord['rollback'] = null;
  if (isPlainObject(rawRollback)) {
    const rolledAt = rawRollback.rolled_back_at;
    rollback = {
      rolled_back_at:
        typeof rolledAt === 'string' || rolledAt instanceof Date
          ? toIsoTimestamp(rolledAt)
          : null,
      rolled_back_by:
        typeof rawRollback.rolled_back_by === 'string'
          ? rawRollback.rolled_back_by
          : null,
      reason: typeof rawRollback.reason === 'string' ? rawRollback.reason : null,
      vocabulary_entry_ids: parsePgJsonArray(rawRollback.vocabulary_entry_ids).filter(
        (item): item is string => typeof item === 'string'
      )
    };
  }
  return {
    id: String(row.id),
    batch_code: String(row.batch_code),
    mode: row.mode as AnalysisBatchRecord['mode'],
    status: row.status as AnalysisBatchRecord['status'],
    label: row.label === null || row.label === undefined ? null : String(row.label),
    rollback,
    created_at: toIsoTimestamp(row.created_at as Date | string),
    updated_at: toIsoTimestamp(row.updated_at as Date | string),
    completed_at: nullableIso(row.completed_at)
  };
}

function mapCandidateRow(row: Record<string, unknown>): AnalysisCandidateRecord {
  const citation = parsePgJsonObject(row.citation);
  const locatorRaw = citation.locator;
  const normalizedCitation: CitationRecord = {
    quote: typeof citation.quote === 'string' ? citation.quote : null,
    locator:
      isPlainObject(locatorRaw) &&
      typeof locatorRaw.start === 'number' &&
      typeof locatorRaw.end === 'number'
        ? { start: locatorRaw.start, end: locatorRaw.end }
        : null
  };
  const provenance = parsePgJsonObject(row.provenance);
  const rejection = row.rejection === null || row.rejection === undefined
    ? null
    : (parsePgJsonObject(row.rejection) as RejectionDetail);
  const history = parsePgJsonArray(row.history).map((entry) => {
    const item = parsePgJsonObject(entry);
    return { at: String(item.at ?? ''), type: String(item.type ?? '') };
  });
  return {
    id: String(row.id),
    snapshot_id: String(row.snapshot_id),
    batch_id: String(row.batch_id),
    kind: row.kind as AnalysisCandidateRecord['kind'],
    name: String(row.name),
    content: String(row.content),
    model_applicability: Array.isArray(row.model_applicability)
      ? (row.model_applicability as unknown[]).map(String)
      : parsePgJsonArray(row.model_applicability).map(String),
    citation: normalizedCitation,
    provenance: {
      mode: provenance.mode === 'llm' ? 'llm' : 'manual',
      endpoint_label:
        typeof provenance.endpoint_label === 'string' ? provenance.endpoint_label : null,
      model: typeof provenance.model === 'string' ? provenance.model : null,
      config_version:
        typeof provenance.config_version === 'string' ? provenance.config_version : null,
      called_at: typeof provenance.called_at === 'string' ? provenance.called_at : null
    },
    status: row.status as AnalysisCandidateRecord['status'],
    rejection,
    attempts: Number(row.attempts),
    routing: parsePgJsonObject(row.routing),
    history,
    created_at: toIsoTimestamp(row.created_at as Date | string),
    updated_at: toIsoTimestamp(row.updated_at as Date | string)
  };
}

function mapRuleRow(row: Record<string, unknown>): RuleRecord {
  return {
    id: String(row.id),
    candidate_id: row.candidate_id === null ? null : String(row.candidate_id),
    snapshot_id: row.snapshot_id === null ? null : String(row.snapshot_id),
    batch_id: row.batch_id === null ? null : String(row.batch_id),
    kind: row.kind as RuleRecord['kind'],
    name: String(row.name),
    content: String(row.content),
    model_applicability: Array.isArray(row.model_applicability)
      ? (row.model_applicability as unknown[]).map(String)
      : null,
    model_scope: row.model_scope === null ? null : String(row.model_scope),
    status: row.status as RuleRecord['status'],
    enabled: row.enabled === true,
    approved_by: row.approved_by === null ? null : String(row.approved_by),
    approved_at: nullableIso(row.approved_at),
    rejected_by: row.rejected_by === null ? null : String(row.rejected_by),
    rejected_at: nullableIso(row.rejected_at),
    rejection_reason: row.rejection_reason === null ? null : String(row.rejection_reason),
    created_at: toIsoTimestamp(row.created_at as Date | string),
    updated_at: toIsoTimestamp(row.updated_at as Date | string)
  };
}

export async function createAnalysisBatch(
  pool: Pool,
  rawBody: unknown
): Promise<AnalysisBatchRecord> {
  const body = expectBody(rawBody);
  assertOnlyKeys(body, ['mode', 'label', 'idempotency_key']);
  const mode = oneOf(body.mode, BATCH_MODES, 'mode');
  const label = optionalLabel(body.label);
  const key = optionalIdempotencyKey(body);
  const hash = key === null ? null : requestHash({ mode, label });
  try {
    const result = await pool.query<Record<string, unknown>>(
      `SELECT * FROM ais_create_analysis_batch($1::text, $2::text, $3::text, $4::text)`,
      [mode, label, key, hash]
    );
    const row = result.rows[0];
    if (!row) throw analysisError(404, 'not_found', 'mode', 'Analysis batch not found');
    return mapBatchRow(row);
  } catch (error) {
    mapAnalysisPgError(error, 'mode');
  }
}

export async function listAnalysisBatches(pool: Pool): Promise<AnalysisBatchRecord[]> {
  try {
    const result = await pool.query<Record<string, unknown>>(
      `SELECT * FROM analysis_batches_api ORDER BY created_at, id`
    );
    return result.rows.map(mapBatchRow);
  } catch (error) {
    mapAnalysisPgError(error, 'batch_id');
  }
}

export async function getAnalysisBatch(
  pool: Pool,
  batchIdRaw: string
): Promise<AnalysisBatchRecord> {
  const batchId = validateUuidPathParam(batchIdRaw, 'batch_id');
  try {
    const result = await pool.query<Record<string, unknown>>(
      `SELECT * FROM analysis_batches_api WHERE id = $1::uuid`,
      [batchId]
    );
    const row = result.rows[0];
    if (!row) throw analysisError(404, 'not_found', 'batch_id', 'Analysis batch not found');
    return mapBatchRow(row);
  } catch (error) {
    mapAnalysisPgError(error, 'batch_id');
  }
}

export async function completeAnalysisBatch(
  pool: Pool,
  batchIdRaw: string
): Promise<AnalysisBatchRecord> {
  const batchId = validateUuidPathParam(batchIdRaw, 'batch_id');
  try {
    const result = await pool.query<Record<string, unknown>>(
      `SELECT * FROM ais_complete_analysis_batch($1::uuid)`,
      [batchId]
    );
    const row = result.rows[0];
    if (!row) throw analysisError(404, 'not_found', 'batch_id', 'Analysis batch not found');
    return mapBatchRow(row);
  } catch (error) {
    mapAnalysisPgError(error, 'batch_id');
  }
}

export async function failAnalysisBatch(
  pool: Pool,
  batchIdRaw: string
): Promise<AnalysisBatchRecord> {
  const batchId = validateUuidPathParam(batchIdRaw, 'batch_id');
  try {
    const result = await pool.query<Record<string, unknown>>(
      `SELECT * FROM ais_fail_analysis_batch($1::uuid)`,
      [batchId]
    );
    const row = result.rows[0];
    if (!row) throw analysisError(404, 'not_found', 'batch_id', 'Analysis batch not found');
    return mapBatchRow(row);
  } catch (error) {
    mapAnalysisPgError(error, 'batch_id');
  }
}

export async function createAnalysisCandidate(
  pool: Pool,
  rawBody: unknown
): Promise<AnalysisCandidateRecord> {
  const body = expectBody(rawBody);
  assertOnlyKeys(body, [
    'snapshot_id',
    'batch_id',
    'kind',
    'name',
    'content',
    'model_applicability',
    'citation',
    'provenance',
    'idempotency_key'
  ]);
  const snapshotId = body.snapshot_id;
  if (!isUuid(snapshotId)) {
    invalid('snapshot_id', 'Must be a valid UUID', 'invalid_uuid');
  }
  let batchId: string | null = null;
  if (body.batch_id !== undefined && body.batch_id !== null) {
    if (!isUuid(body.batch_id)) {
      invalid('batch_id', 'Must be a valid UUID or null', 'invalid_uuid');
    }
    batchId = body.batch_id;
  }
  const kind = oneOf(body.kind, CANDIDATE_KINDS, 'kind');
  const name = requireNonEmptyString(body.name, 'name', 500);
  const content = requireNonEmptyString(body.content, 'content', 100_000);
  const modelApplicability = validateModelApplicability(body.model_applicability);
  const citation = normalizeCitation(body.citation);
  const provenance = parseProvenance(body.provenance);
  const key = optionalIdempotencyKey(body);

  const hash =
    key === null
      ? null
      : requestHash({
          snapshot_id: snapshotId,
          batch_id: batchId,
          kind,
          name,
          content,
          model_applicability: modelApplicability,
          citation,
          provenance
        });

  let snapshotContent: string;
  try {
    const snapshot = await pool.query<{ raw_content: string }>(
      `SELECT raw_content FROM source_snapshots WHERE id = $1::uuid`,
      [snapshotId]
    );
    if (!snapshot.rows[0]) {
      throw analysisError(404, 'not_found', 'snapshot_id', 'Source snapshot not found');
    }
    snapshotContent = snapshot.rows[0].raw_content;
  } catch (error) {
    mapAnalysisPgError(error, 'snapshot_id');
  }

  const verification = verifyCitation(snapshotContent, citation);
  const rejection = verification.rejection;
  try {
    const result = await pool.query<Record<string, unknown>>(
      `SELECT * FROM ais_create_analysis_candidate(
         p_snapshot_id => $1::uuid,
         p_kind => $2::text,
         p_name => $3::text,
         p_content => $4::text,
         p_model_applicability => $5::text[],
         p_citation => $6::jsonb,
         p_verified => $7::boolean,
         p_batch_id => $8::uuid,
         p_rejection => $9::jsonb,
         p_provenance => $10::jsonb,
         p_idempotency_key => $11::text,
         p_request_hash => $12::text
       )`,
      [
        snapshotId,
        kind,
        name,
        content,
        modelApplicability,
        JSON.stringify(citation),
        verification.verified,
        batchId,
        rejection === null ? null : JSON.stringify(rejection),
        JSON.stringify(provenance),
        key,
        hash
      ]
    );
    const row = result.rows[0];
    if (!row) {
      throw analysisError(404, 'not_found', 'snapshot_id', 'Analysis candidate not found');
    }
    return mapCandidateRow(row);
  } catch (error) {
    mapAnalysisPgError(error, 'candidate_id');
  }
}

function parseCandidateFilterQuery(
  query: URLSearchParams,
  allowStatus: boolean
): { status: string | null; snapshotId: string | null; batchId: string | null } {
  let status: string | null = null;
  if (allowStatus && query.has('status')) {
    const raw = query.get('status') ?? '';
    status = oneOf(raw, CANDIDATE_STATUSES, 'status');
  }
  let snapshotId: string | null = null;
  if (query.has('snapshot_id')) {
    const raw = query.get('snapshot_id') ?? '';
    if (!isUuid(raw)) invalid('snapshot_id', 'Must be a valid UUID', 'invalid_uuid');
    snapshotId = raw;
  }
  let batchId: string | null = null;
  if (query.has('batch_id')) {
    const raw = query.get('batch_id') ?? '';
    if (!isUuid(raw)) invalid('batch_id', 'Must be a valid UUID', 'invalid_uuid');
    batchId = raw;
  }
  return { status, snapshotId, batchId };
}

async function listCandidatesWithFilters(
  pool: Pool,
  status: string | null,
  snapshotId: string | null,
  batchId: string | null
): Promise<AnalysisCandidateRecord[]> {
  try {
    const result = await pool.query<Record<string, unknown>>(
      `SELECT * FROM analysis_candidates_api
        WHERE ($1::text IS NULL OR status = $1::text)
          AND ($2::uuid IS NULL OR snapshot_id = $2::uuid)
          AND ($3::uuid IS NULL OR batch_id = $3::uuid)
        ORDER BY created_at, id`,
      [status, snapshotId, batchId]
    );
    return result.rows.map(mapCandidateRow);
  } catch (error) {
    mapAnalysisPgError(error, 'candidate_id');
  }
}

export async function listAnalysisCandidates(
  pool: Pool,
  query: URLSearchParams
): Promise<AnalysisCandidateRecord[]> {
  const filters = parseCandidateFilterQuery(query, true);
  return listCandidatesWithFilters(pool, filters.status, filters.snapshotId, filters.batchId);
}

export async function listPendingCandidates(
  pool: Pool,
  query: URLSearchParams
): Promise<AnalysisCandidateRecord[]> {
  const filters = parseCandidateFilterQuery(query, false);
  return listCandidatesWithFilters(
    pool,
    'returned_pending',
    filters.snapshotId,
    filters.batchId
  );
}

export async function getAnalysisCandidate(
  pool: Pool,
  candidateIdRaw: string
): Promise<AnalysisCandidateRecord> {
  const candidateId = validateUuidPathParam(candidateIdRaw, 'candidate_id');
  try {
    const result = await pool.query<Record<string, unknown>>(
      `SELECT * FROM analysis_candidates_api WHERE id = $1::uuid`,
      [candidateId]
    );
    const row = result.rows[0];
    if (!row) {
      throw analysisError(404, 'not_found', 'candidate_id', 'Analysis candidate not found');
    }
    return mapCandidateRow(row);
  } catch (error) {
    mapAnalysisPgError(error, 'candidate_id');
  }
}

export async function resubmitAnalysisCandidate(
  pool: Pool,
  candidateIdRaw: string,
  rawBody: unknown
): Promise<AnalysisCandidateRecord> {
  const candidateId = validateUuidPathParam(candidateIdRaw, 'candidate_id');
  const body = expectBody(rawBody ?? {});
  assertOnlyKeys(body, ['citation', 'expected_attempts']);

  let expectedAttempts: number | null = null;
  if (body.expected_attempts !== undefined && body.expected_attempts !== null) {
    if (
      typeof body.expected_attempts !== 'number' ||
      !Number.isInteger(body.expected_attempts) ||
      body.expected_attempts < 0 ||
      body.expected_attempts > 2_147_483_647
    ) {
      invalid('expected_attempts', 'Must be a non-negative integer', 'invalid_type');
    }
    expectedAttempts = body.expected_attempts;
  }

  let existing: Record<string, unknown> | undefined;
  try {
    const result = await pool.query<Record<string, unknown>>(
      `SELECT * FROM analysis_candidates_api WHERE id = $1::uuid`,
      [candidateId]
    );
    existing = result.rows[0];
  } catch (error) {
    mapAnalysisPgError(error, 'candidate_id');
  }
  if (!existing) {
    throw analysisError(404, 'not_found', 'candidate_id', 'Analysis candidate not found');
  }

  const snapshotId = String(existing.snapshot_id);
  let snapshotContent: string;
  try {
    const snapshot = await pool.query<{ raw_content: string }>(
      `SELECT raw_content FROM source_snapshots WHERE id = $1::uuid`,
      [snapshotId]
    );
    if (!snapshot.rows[0]) {
      throw analysisError(404, 'not_found', 'snapshot_id', 'Source snapshot not found');
    }
    snapshotContent = snapshot.rows[0].raw_content;
  } catch (error) {
    mapAnalysisPgError(error, 'snapshot_id');
  }

  const currentCitation = mapCandidateRow(existing).citation;
  const hasCitation = Object.prototype.hasOwnProperty.call(body, 'citation');
  const citation = hasCitation ? normalizeCitation(body.citation) : currentCitation;
  const verification = verifyCitation(snapshotContent, citation);
  const rejection = verification.rejection;

  try {
    const result = await pool.query<Record<string, unknown>>(
      `SELECT * FROM ais_resubmit_analysis_candidate(
         p_candidate_id => $1::uuid,
         p_verified => $2::boolean,
         p_citation => $3::jsonb,
         p_expected_attempts => $4::integer,
         p_rejection => $5::jsonb
       )`,
      [
        candidateId,
        verification.verified,
        JSON.stringify(citation),
        expectedAttempts,
        rejection === null ? null : JSON.stringify(rejection)
      ]
    );
    const row = result.rows[0];
    if (!row) {
      throw analysisError(404, 'not_found', 'candidate_id', 'Analysis candidate not found');
    }
    return mapCandidateRow(row);
  } catch (error) {
    mapAnalysisPgError(error, 'candidate_id');
  }
}

function parseQueryBoolean(query: URLSearchParams, name: string, defaultValue: boolean): boolean {
  if (!query.has(name)) return defaultValue;
  const raw = query.get(name);
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  invalid(`query.${name}`, 'Must be true or false', 'invalid_type');
}

function parseNonNegativeIntegerQuery(
  query: URLSearchParams,
  name: string,
  defaultValue: number
): number {
  if (!query.has(name)) return defaultValue;
  const raw = query.get(name) ?? '';
  if (!/^\d+$/.test(raw)) {
    invalid(`query.${name}`, 'Must be an integer', 'invalid_value');
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value > 2_147_483_647) {
    invalid(`query.${name}`, 'Value out of range', 'out_of_range');
  }
  return value;
}

export async function searchPage(
  pool: Pool,
  query: URLSearchParams
): Promise<JsonObject> {
  const qRaw = query.get('q');
  if (qRaw === null || qRaw.trim().length === 0) {
    invalid('query.q', 'Query parameter q must be a non-empty string', qRaw === null ? 'required' : 'invalid_value');
  }
  const q = qRaw as string;

  let entityTypes: string[] | null = null;
  const entityRawValues = query.getAll('entity_types');
  if (entityRawValues.length > 0) {
    const values: string[] = [];
    for (const raw of entityRawValues) {
      if (raw === '') {
        entityTypes = [];
        continue;
      }
      for (const token of raw.split(',')) {
        if (!(SEARCH_ENTITY_TYPES as readonly string[]).includes(token)) {
          invalid(
            'query.entity_types',
            `Unsupported entity_type '${token}'. Allowed: ${SEARCH_ENTITY_TYPES.join(', ')}`
          );
        }
        values.push(token);
      }
    }
    if (entityTypes === null) entityTypes = values;
  }

  const limit = parseNonNegativeIntegerQuery(query, 'limit', 20);
  if (limit < 1 || limit > 100) {
    invalid('query.limit', 'Must be between 1 and 100', 'out_of_range');
  }
  const offset = parseNonNegativeIntegerQuery(query, 'offset', 0);
  const includeInactive = parseQueryBoolean(query, 'include_inactive', false);

  try {
    const result = await pool.query<{ result: unknown }>(
      `SELECT ais_search_page($1::text, $2::text[], $3::integer, $4::integer, $5::boolean) AS result`,
      [q, entityTypes, limit, offset, includeInactive]
    );
    const row = result.rows[0];
    if (!row) throw analysisError(404, 'not_found', 'q', 'Search result not found');
    const page = row.result;
    return typeof page === 'string' ? (JSON.parse(page) as JsonObject) : (page as JsonObject);
  } catch (error) {
    mapAnalysisPgError(error, 'q');
  }
}

export async function getOutputInputs(
  pool: Pool,
  query: URLSearchParams
): Promise<JsonObject> {
  let model: string | null = null;
  if (query.has('model')) {
    const raw = query.get('model') ?? '';
    if (!(MODEL_VALUES as readonly string[]).includes(raw)) {
      invalid('query.model', `Must be one of: ${MODEL_VALUES.join(', ')}`);
    }
    model = raw;
  }
  try {
    const result = await pool.query<{ result: unknown }>(
      `SELECT ais_output_inputs($1::text) AS result`,
      [model]
    );
    const row = result.rows[0];
    if (!row) throw analysisError(404, 'not_found', 'model', 'Output inputs not found');
    const parsed = row.result;
    const data = (
      typeof parsed === 'string' ? (JSON.parse(parsed) as JsonObject) : (parsed as JsonObject)
    );
    if (!isPlainObject(data)) {
      throw new Error('ais_output_inputs returned a non-object result');
    }
    // A 0009 ais_output_inputs(p_model) intentionally returns the rules[] jsonb
    // without model_scope, while B's canonical RuleRecord requires nullable
    // model_scope (the value is present in analysis_rules_api). Enrich from the
    // view via app SELECT, preserving A's rule order, every other field and
    // legacy nulls; fail closed if any returned rule id is missing from the view.
    // The enrichment is idempotent: if A later includes model_scope, preserve it
    // only after verifying it matches analysis_rules_api (mismatch fails closed).
    if (data.rules !== undefined) {
      if (!Array.isArray(data.rules)) {
        throw new Error('ais_output_inputs returned a non-array rules field');
      }
      const rawRules = data.rules;
      if (rawRules.length > 0) {
        const ids: string[] = [];
        for (const rule of rawRules) {
          if (!isPlainObject(rule) || typeof rule.id !== 'string') {
            throw new Error('ais_output_inputs returned a rule without a string id');
          }
          ids.push(rule.id);
        }
        const scopeResult = await pool.query<{ id: string; model_scope: string | null }>(
          `SELECT id, model_scope FROM analysis_rules_api WHERE id = ANY($1::uuid[])`,
          [ids]
        );
        const scopeById = new Map<string, string | null>();
        for (const scopeRow of scopeResult.rows) {
          if (!('model_scope' in scopeRow) || scopeRow.model_scope === undefined) {
            throw new Error('analysis_rules_api did not return model_scope');
          }
          scopeById.set(
            String(scopeRow.id),
            scopeRow.model_scope === null ? null : String(scopeRow.model_scope)
          );
        }
        const enrichedRules = rawRules.map((rule) => {
          const rawRule = rule as JsonObject;
          const ruleId = String(rawRule.id);
          if (!scopeById.has(ruleId)) {
            throw new Error(
              `output inputs rule ${ruleId} is missing from analysis_rules_api`
            );
          }
          const modelScope = scopeById.get(ruleId) ?? null;
          const rawHasScope = Object.prototype.hasOwnProperty.call(rawRule, 'model_scope');
          if (rawHasScope) {
            const rawScope = rawRule.model_scope;
            if (rawScope !== null && typeof rawScope !== 'string') {
              throw new Error(
                `output inputs rule ${ruleId} has non-string/non-null model_scope`
              );
            }
            if (rawScope !== modelScope) {
              throw new Error(
                `output inputs rule ${ruleId} model_scope mismatch between ais_output_inputs and analysis_rules_api`
              );
            }
          }
          const enriched: JsonObject = {};
          let inserted = rawHasScope;
          for (const [key, value] of Object.entries(rawRule)) {
            enriched[key] = value;
            if (!rawHasScope && key === 'model_applicability') {
              enriched.model_scope = modelScope;
              inserted = true;
            }
          }
          if (!inserted) enriched.model_scope = modelScope;
          return enriched;
        });
        data.rules = enrichedRules;
      }
    }
    return data;
  } catch (error) {
    mapAnalysisPgError(error, 'model');
  }
}

export async function listRules(
  pool: Pool,
  query: URLSearchParams
): Promise<RuleRecord[]> {
  let model: string | null = null;
  if (query.has('model')) {
    const raw = query.get('model') ?? '';
    if (!(MODEL_VALUES as readonly string[]).includes(raw)) {
      invalid('query.model', `Must be one of: ${MODEL_VALUES.join(', ')}`);
    }
    model = raw;
  }
  const enabledOnly = parseQueryBoolean(query, 'enabled_only', false);
  const params: unknown[] = [];
  const conditions: string[] = [];
  if (enabledOnly) {
    conditions.push('enabled = true');
  }
  if (model !== null) {
    params.push(model);
    conditions.push(`(
      (model_applicability IS NOT NULL
        AND ('generic' = ANY(model_applicability) OR $${params.length}::text = ANY(model_applicability)))
      OR (model_applicability IS NULL AND model_scope IN ('all', $${params.length}::text))
    )`);
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  try {
    const result = await pool.query<Record<string, unknown>>(
      `SELECT id, candidate_id, snapshot_id, batch_id, kind, name, content,
              model_applicability, model_scope, status, enabled,
              approved_by, approved_at, rejected_by, rejected_at, rejection_reason,
              created_at, updated_at
         FROM analysis_rules_api
         ${where}
        ORDER BY created_at, id`,
      params
    );
    return result.rows.map(mapRuleRow);
  } catch (error) {
    mapAnalysisPgError(error, 'model');
  }
}

export async function getRule(pool: Pool, ruleIdRaw: string): Promise<RuleRecord> {
  const ruleId = validateUuidPathParam(ruleIdRaw, 'rule_id');
  try {
    const result = await pool.query<Record<string, unknown>>(
      `SELECT id, candidate_id, snapshot_id, batch_id, kind, name, content,
              model_applicability, model_scope, status, enabled,
              approved_by, approved_at, rejected_by, rejected_at, rejection_reason,
              created_at, updated_at
         FROM analysis_rules_api
        WHERE id = $1::uuid`,
      [ruleId]
    );
    const row = result.rows[0];
    if (!row) throw analysisError(404, 'not_found', 'rule_id', 'Rule not found');
    return mapRuleRow(row);
  } catch (error) {
    mapAnalysisPgError(error, 'rule_id');
  }
}
