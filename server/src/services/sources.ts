import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { inTransaction } from '../db.ts';
import { invalidField, notFoundError } from '../errors.ts';
import { jsonColumn, newId, nowIso, parseJsonColumn } from '../utils.ts';
import {
  assertOnlyKeys,
  expectObject,
  optionalBoolean,
  optionalNullableString,
  optionalObject,
  parseListQuery,
  requiredString,
  type JsonObject
} from '../validation.ts';

export type SourceCategory = 'personal_prompt' | 'official_skill' | 'community_skill';

const SOURCE_CATEGORIES: readonly SourceCategory[] = [
  'personal_prompt',
  'official_skill',
  'community_skill'
];

interface SourceRow {
  id: string;
  title: string;
  category: SourceCategory;
  provider: string;
  source_url: string | null;
  source_reference: string | null;
  authorization_confirmed_by_boyi: number;
  third_party_auto_fetched: number;
  redistribution_authorization_evidence: string | null;
  metadata_json: string;
  created_at: string;
  updated_at: string;
}

interface SnapshotRow {
  id: string;
  source_id: string;
  snapshot_number: number;
  raw_text: string;
  content_sha256: string;
  byte_length: number;
  captured_source_json: string;
  created_at: string;
}

export interface CapturedSource {
  source_id: string;
  title: string;
  category: SourceCategory;
  provider: string;
  source_url: string | null;
  source_reference: string | null;
  authorization_confirmed_by_boyi: boolean;
  third_party_auto_fetched: boolean;
  boyi_authorization_effective: boolean;
  redistribution_authorization_evidence: string | null;
  redistribution_allowed: boolean;
  metadata: JsonObject;
}

export interface SourceResponse {
  id: string;
  title: string;
  category: SourceCategory;
  provider: string;
  source_url: string | null;
  source_reference: string | null;
  authorization_confirmed_by_boyi: boolean;
  third_party_auto_fetched: boolean;
  boyi_authorization_effective: boolean;
  redistribution_authorization_evidence: string | null;
  redistribution_allowed: boolean;
  metadata: JsonObject;
  snapshot_count: number;
  created_at: string;
  updated_at: string;
}

export interface SourceSnapshotResponse {
  id: string;
  source_id: string;
  snapshot_number: number;
  raw_text: string;
  content_sha256: string;
  byte_length: number;
  captured_source: CapturedSource;
  created_at: string;
}

export interface SourceListResponse {
  items: SourceResponse[];
  total: number;
  limit: number;
  offset: number;
}

export interface SourceSnapshotListResponse {
  items: SourceSnapshotResponse[];
  total: number;
  limit: number;
  offset: number;
}

function isSourceCategory(value: string): value is SourceCategory {
  return (SOURCE_CATEGORIES as readonly string[]).includes(value);
}

function requireCategory(obj: JsonObject, field: string): SourceCategory {
  const value = requiredString(obj, field, { maxLength: 64 });
  if (!isSourceCategory(value)) {
    invalidField(field, `Must be one of: ${SOURCE_CATEGORIES.join(', ')}`, 'invalid_enum');
  }
  return value;
}

function capturedSourceFromRow(row: SourceRow): CapturedSource {
  const thirdParty = row.third_party_auto_fetched === 1;
  const confirmedByBoyi = row.authorization_confirmed_by_boyi === 1;
  const evidence = row.redistribution_authorization_evidence;
  return {
    source_id: row.id,
    title: row.title,
    category: row.category,
    provider: row.provider,
    source_url: row.source_url,
    source_reference: row.source_reference,
    authorization_confirmed_by_boyi: confirmedByBoyi,
    third_party_auto_fetched: thirdParty,
    boyi_authorization_effective: confirmedByBoyi && !thirdParty,
    redistribution_authorization_evidence: evidence,
    redistribution_allowed: typeof evidence === 'string' && evidence.trim().length > 0,
    metadata: parseJsonColumn<JsonObject>(row.metadata_json)
  };
}

function sourceFromRow(db: DatabaseSync, row: SourceRow): SourceResponse {
  const captured = capturedSourceFromRow(row);
  const countRow = db
    .prepare('SELECT COUNT(*) AS count FROM source_snapshots WHERE source_id = ?')
    .get(row.id) as unknown as { count: number };
  return {
    id: row.id,
    title: captured.title,
    category: captured.category,
    provider: captured.provider,
    source_url: captured.source_url,
    source_reference: captured.source_reference,
    authorization_confirmed_by_boyi: captured.authorization_confirmed_by_boyi,
    third_party_auto_fetched: captured.third_party_auto_fetched,
    boyi_authorization_effective: captured.boyi_authorization_effective,
    redistribution_authorization_evidence: captured.redistribution_authorization_evidence,
    redistribution_allowed: captured.redistribution_allowed,
    metadata: captured.metadata,
    snapshot_count: countRow.count,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

function snapshotFromRow(row: SnapshotRow): SourceSnapshotResponse {
  return {
    id: row.id,
    source_id: row.source_id,
    snapshot_number: row.snapshot_number,
    raw_text: row.raw_text,
    content_sha256: row.content_sha256,
    byte_length: row.byte_length,
    captured_source: parseJsonColumn<CapturedSource>(row.captured_source_json),
    created_at: row.created_at
  };
}

function getSourceRow(db: DatabaseSync, sourceId: string): SourceRow {
  const row = db.prepare('SELECT * FROM sources WHERE id = ?').get(sourceId) as unknown as
    | SourceRow
    | undefined;
  if (!row) throw notFoundError('source', sourceId);
  return row;
}

function insertSnapshot(db: DatabaseSync, source: SourceRow, rawText: string): SourceSnapshotResponse {
  const numberRow = db
    .prepare('SELECT COALESCE(MAX(snapshot_number), 0) + 1 AS next_number FROM source_snapshots WHERE source_id = ?')
    .get(source.id) as unknown as { next_number: number };
  const snapshotId = newId();
  const createdAt = nowIso();
  const bytes = Buffer.from(rawText, 'utf8');
  const contentSha256 = createHash('sha256').update(bytes).digest('hex');
  const capturedSource = capturedSourceFromRow(source);
  db.prepare(
    `INSERT INTO source_snapshots (
      id, source_id, snapshot_number, raw_text, content_sha256, byte_length,
      captured_source_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    snapshotId,
    source.id,
    numberRow.next_number,
    rawText,
    contentSha256,
    bytes.byteLength,
    jsonColumn(capturedSource),
    createdAt
  );
  return {
    id: snapshotId,
    source_id: source.id,
    snapshot_number: numberRow.next_number,
    raw_text: rawText,
    content_sha256: contentSha256,
    byte_length: bytes.byteLength,
    captured_source: capturedSource,
    created_at: createdAt
  };
}

export function createSource(db: DatabaseSync, rawBody: unknown): {
  source: SourceResponse;
  snapshot: SourceSnapshotResponse;
} {
  const body = expectObject(rawBody);
  assertOnlyKeys(body, [
    'title',
    'category',
    'provider',
    'source_url',
    'source_reference',
    'authorization_confirmed_by_boyi',
    'third_party_auto_fetched',
    'redistribution_authorization_evidence',
    'metadata',
    'raw_text'
  ]);
  const title = requiredString(body, 'title', { maxLength: 500 });
  const category = requireCategory(body, 'category');
  const provider = requiredString(body, 'provider', { maxLength: 500 });
  const rawText = requiredString(body, 'raw_text', { maxLength: 5_000_000 });
  const sourceUrl = optionalNullableString(body, 'source_url', { maxLength: 2000 }) ?? null;
  const sourceReference =
    optionalNullableString(body, 'source_reference', { maxLength: 2000 }) ?? null;
  const authorizationConfirmed = optionalBoolean(body, 'authorization_confirmed_by_boyi', false);
  const thirdParty = optionalBoolean(body, 'third_party_auto_fetched', false);
  const redistributionEvidence =
    optionalNullableString(body, 'redistribution_authorization_evidence', { maxLength: 4000 }) ?? null;
  const metadata = optionalObject(body, 'metadata');

  return inTransaction(db, () => {
    const sourceId = newId();
    const createdAt = nowIso();
    db.prepare(
      `INSERT INTO sources (
        id, title, category, provider, source_url, source_reference,
        authorization_confirmed_by_boyi, third_party_auto_fetched,
        redistribution_authorization_evidence, metadata_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      sourceId,
      title,
      category,
      provider,
      sourceUrl,
      sourceReference,
      authorizationConfirmed ? 1 : 0,
      thirdParty ? 1 : 0,
      redistributionEvidence,
      jsonColumn(metadata),
      createdAt,
      createdAt
    );
    const sourceRow = getSourceRow(db, sourceId);
    const snapshot = insertSnapshot(db, sourceRow, rawText);
    return { source: sourceFromRow(db, sourceRow), snapshot };
  });
}

export function appendSnapshot(db: DatabaseSync, sourceId: string, rawBody: unknown): SourceSnapshotResponse {
  const body = expectObject(rawBody);
  assertOnlyKeys(body, ['raw_text']);
  const rawText = requiredString(body, 'raw_text', { maxLength: 5_000_000 });
  return inTransaction(db, () => {
    const sourceRow = getSourceRow(db, sourceId);
    return insertSnapshot(db, sourceRow, rawText);
  });
}

export function getSource(db: DatabaseSync, sourceId: string): SourceResponse {
  return sourceFromRow(db, getSourceRow(db, sourceId));
}

export function listSources(db: DatabaseSync, params: URLSearchParams): SourceListResponse {
  const { limit, offset } = parseListQuery(params);
  const categoryParam = params.get('category');
  let whereClause = '';
  const filterParams: string[] = [];
  if (categoryParam !== null) {
    if (!isSourceCategory(categoryParam)) {
      invalidField('query.category', `Must be one of: ${SOURCE_CATEGORIES.join(', ')}`, 'invalid_enum');
    }
    whereClause = ' WHERE category = ?';
    filterParams.push(categoryParam);
  }
  const totalRow = db
    .prepare(`SELECT COUNT(*) AS count FROM sources${whereClause}`)
    .get(...filterParams) as unknown as { count: number };
  const rows = db
    .prepare(`SELECT * FROM sources${whereClause} ORDER BY created_at, rowid LIMIT ? OFFSET ?`)
    .all(...filterParams, limit, offset) as unknown as SourceRow[];
  return {
    items: rows.map((row) => sourceFromRow(db, row)),
    total: totalRow.count,
    limit,
    offset
  };
}

export function getSourceSnapshot(db: DatabaseSync, snapshotId: string): SourceSnapshotResponse {
  const row = db.prepare('SELECT * FROM source_snapshots WHERE id = ?').get(snapshotId) as unknown as
    | SnapshotRow
    | undefined;
  if (!row) throw notFoundError('source_snapshot', snapshotId);
  return snapshotFromRow(row);
}

export function listSourceSnapshots(
  db: DatabaseSync,
  sourceId: string,
  params: URLSearchParams
): SourceSnapshotListResponse {
  const sourceRow = getSourceRow(db, sourceId);
  const { limit, offset } = parseListQuery(params);
  const totalRow = db
    .prepare('SELECT COUNT(*) AS count FROM source_snapshots WHERE source_id = ?')
    .get(sourceRow.id) as unknown as { count: number };
  const rows = db
    .prepare(
      'SELECT * FROM source_snapshots WHERE source_id = ? ORDER BY snapshot_number, rowid LIMIT ? OFFSET ?'
    )
    .all(sourceRow.id, limit, offset) as unknown as SnapshotRow[];
  return {
    items: rows.map(snapshotFromRow),
    total: totalRow.count,
    limit,
    offset
  };
}
