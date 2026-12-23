import type { Pool } from 'pg';
import {
  countFromRow,
  queryOne,
  queryRows,
  toIsoTimestamp,
  withTransaction,
  type Queryable
} from '../db.ts';
import {
  authorizationInheritanceForbiddenError,
  invalidField,
  notFoundError,
  unmappableValueError
} from '../errors.ts';
import {
  isPlainObject,
  packRedistributionEvidence,
  packSourceMetadata,
  unpackRedistributionEvidence,
  unpackSourceMetadata,
  type RedistributionEvidence,
  type RedistributionStatus
} from '../mapping.ts';
import { sanitizeSourceReference, sanitizeUrl } from '../sanitize.ts';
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

// Base keys present in both inherited captured_source shapes. New snapshots
// also freeze redistribution_evidence/redistribution_status, while legacy
// 30075d9 snapshots only have the legacy display/allowed fields and are
// normalized fail-closed on read without rewriting the stored JSON.
const CAPTURED_SOURCE_BASE_KEYS = [
  'source_id',
  'title',
  'category',
  'provider',
  'source_url',
  'source_reference',
  'authorization_confirmed_by_boyi',
  'third_party_auto_fetched',
  'boyi_authorization_effective',
  'redistribution_authorization_evidence',
  'redistribution_allowed',
  'metadata'
] as const;

interface SourceRow {
  id: string;
  category: SourceCategory;
  title: string;
  provider: string;
  source_url: string | null;
  source_reference: string | null;
  description: string;
  provenance_type: string;
  personal_authorized: boolean;
  authorization_note: string;
  redistribution_evidence: unknown;
  metadata: unknown;
  created_at: Date | string;
  updated_at: Date | string;
  snapshot_count?: number | string;
}

interface SnapshotRow {
  id: string;
  source_id: string;
  version_no: number;
  raw_title: string;
  raw_content: string;
  content_sha256: string;
  byte_length: number;
  captured_source: unknown;
  created_at: Date | string;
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
  redistribution_evidence: RedistributionEvidence | null;
  redistribution_status: RedistributionStatus;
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
  redistribution_evidence: RedistributionEvidence | null;
  redistribution_status: RedistributionStatus;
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

const SOURCE_SELECT = `
  SELECT s.*, (SELECT COUNT(*)::int FROM source_snapshots ss WHERE ss.source_id = s.id) AS snapshot_count
  FROM sources s
`;

const SNAPSHOT_SELECT = `
  SELECT ss.id, ss.source_id, ss.version_no, ss.raw_title, ss.raw_content,
         ss.content_sha256, octet_length(ss.raw_content) AS byte_length,
         ss.captured_source, ss.created_at
  FROM source_snapshots ss
`;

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

function capturedSourceFromStored(value: unknown): CapturedSource | null {
  if (!isPlainObject(value)) return null;
  if (!CAPTURED_SOURCE_BASE_KEYS.every((key) => Object.prototype.hasOwnProperty.call(value, key))) {
    return null;
  }
  const hasCanonicalEvidenceField = Object.prototype.hasOwnProperty.call(
    value,
    'redistribution_evidence'
  );
  const frozenEvidence = hasCanonicalEvidenceField
    ? value.redistribution_evidence
    : value.redistribution_authorization_evidence;
  const redistribution = unpackRedistributionEvidence(frozenEvidence);
  const legacyDisplay =
    typeof value.redistribution_authorization_evidence === 'string'
      ? value.redistribution_authorization_evidence
      : redistribution.legacy_reference;
  return {
    source_id: value.source_id as string,
    title: value.title as string,
    category: value.category as SourceCategory,
    provider: value.provider as string,
    source_url: (value.source_url ?? null) as string | null,
    source_reference: (value.source_reference ?? null) as string | null,
    authorization_confirmed_by_boyi: value.authorization_confirmed_by_boyi === true,
    third_party_auto_fetched: value.third_party_auto_fetched === true,
    boyi_authorization_effective: value.boyi_authorization_effective === true,
    redistribution_authorization_evidence: legacyDisplay,
    redistribution_allowed: redistribution.status === 'allowed',
    redistribution_evidence: redistribution.evidence,
    redistribution_status: redistribution.status,
    metadata: isPlainObject(value.metadata) ? value.metadata : {}
  };
}

function capturedSourceFromRow(row: SourceRow): CapturedSource {
  const thirdParty = row.provenance_type === 'third_party_auto_crawl';
  const storedAuth = unpackSourceMetadata(row.metadata);
  const confirmedByBoyi =
    storedAuth.authorization_confirmed_by_boyi ?? (row.personal_authorized === true);
  const redistribution = unpackRedistributionEvidence(row.redistribution_evidence);
  return {
    source_id: row.id,
    title: row.title,
    category: row.category,
    provider: row.provider,
    source_url: row.source_url,
    source_reference: row.source_reference ?? null,
    authorization_confirmed_by_boyi: confirmedByBoyi,
    third_party_auto_fetched: thirdParty,
    boyi_authorization_effective: confirmedByBoyi && !thirdParty,
    redistribution_authorization_evidence: redistribution.legacy_reference,
    redistribution_allowed: redistribution.status === 'allowed',
    redistribution_evidence: redistribution.evidence,
    redistribution_status: redistribution.status,
    metadata: storedAuth.metadata
  };
}

function sourceFromRow(row: SourceRow): SourceResponse {
  const captured = capturedSourceFromRow(row);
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
    redistribution_evidence: captured.redistribution_evidence,
    redistribution_status: captured.redistribution_status,
    metadata: captured.metadata,
    snapshot_count: Number(row.snapshot_count ?? 0),
    created_at: toIsoTimestamp(row.created_at),
    updated_at: toIsoTimestamp(row.updated_at)
  };
}

function snapshotFromRow(row: SnapshotRow): SourceSnapshotResponse {
  const capturedSource = capturedSourceFromStored(row.captured_source);
  if (!capturedSource) {
    throw unmappableValueError(
      'captured_source',
      `source_snapshot ${row.id} has no complete frozen captured_source object in source_snapshots.captured_source; ` +
        'refusing to reconstruct it from the mutable sources row'
    );
  }
  return {
    id: row.id,
    source_id: row.source_id,
    snapshot_number: row.version_no,
    raw_text: row.raw_content,
    content_sha256: row.content_sha256,
    byte_length: Number(row.byte_length),
    captured_source: capturedSource,
    created_at: toIsoTimestamp(row.created_at)
  };
}

async function getSourceRow(db: Queryable, sourceId: string): Promise<SourceRow> {
  const row = await queryOne<SourceRow>(db, `${SOURCE_SELECT} WHERE s.id = $1::uuid`, [sourceId]);
  if (!row) throw notFoundError('source', sourceId);
  return row;
}

async function insertSnapshot(
  db: Queryable,
  source: SourceRow,
  rawText: string
): Promise<SourceSnapshotResponse> {
  const next = await queryOne<{ next_number: number }>(
    db,
    'SELECT COALESCE(MAX(version_no), 0) + 1 AS next_number FROM source_snapshots WHERE source_id = $1::uuid',
    [source.id]
  );
  const snapshotNumber = Number(next?.next_number ?? 1);
  const capturedSource = capturedSourceFromRow(source);
  const row = await queryOne<SnapshotRow>(
    db,
    `INSERT INTO source_snapshots (
       source_id, version_no, raw_title, raw_content, captured_by, metadata, captured_source
     ) VALUES ($1::uuid, $2, $3, $4, 'api', '{}'::jsonb, $5::jsonb)
     RETURNING id, source_id, version_no, raw_title, raw_content,
               content_sha256, octet_length(raw_content) AS byte_length, captured_source, created_at`,
    [source.id, snapshotNumber, source.title, rawText, JSON.stringify(capturedSource)]
  );
  if (!row) throw new Error('Failed to insert source snapshot');
  return snapshotFromRow(row);
}

export async function createSource(pool: Pool, rawBody: unknown): Promise<{
  source: SourceResponse;
  snapshot: SourceSnapshotResponse;
}> {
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
    'redistribution_evidence',
    'metadata',
    'raw_text'
  ]);
  const title = requiredString(body, 'title', { maxLength: 500 });
  const category = requireCategory(body, 'category');
  const provider = requiredString(body, 'provider', { maxLength: 500 });
  const rawText = requiredString(body, 'raw_text', { maxLength: 5_000_000 });
  const rawSourceUrl = optionalNullableString(body, 'source_url', { maxLength: 2000 }) ?? null;
  const rawSourceReference =
    optionalNullableString(body, 'source_reference', { maxLength: 2000 }) ?? null;
  // Credentials in source_url/source_reference must never be persisted or frozen
  // into immutable captured_source; sanitize before any database write.
  const sourceUrl = rawSourceUrl === null ? null : sanitizeUrl(rawSourceUrl, 'source_url');
  const sourceReference =
    rawSourceReference === null
      ? null
      : sanitizeSourceReference(rawSourceReference, 'source_reference');
  const authorizationConfirmed = optionalBoolean(body, 'authorization_confirmed_by_boyi', false);
  const thirdParty = optionalBoolean(body, 'third_party_auto_fetched', false);
  // C 022d83d / F contract: third-party auto-fetched material must never inherit
  // or assert boyi's personal authorization confirmation. New writes with both
  // flags true are rejected with 422 before any INSERT (no silent downgrade).
  if (thirdParty && authorizationConfirmed) {
    throw authorizationInheritanceForbiddenError(
      'authorization_confirmed_by_boyi',
      'Third-party auto-fetched material cannot inherit personal authorization confirmation'
    );
  }
  const hasCanonicalEvidence = Object.prototype.hasOwnProperty.call(body, 'redistribution_evidence');
  const hasLegacyEvidence = Object.prototype.hasOwnProperty.call(
    body,
    'redistribution_authorization_evidence'
  );
  if (hasCanonicalEvidence && hasLegacyEvidence) {
    invalidField(
      'redistribution_evidence',
      'Provide only one of redistribution_evidence or redistribution_authorization_evidence',
      'conflict'
    );
  }
  let redistributionEvidence: RedistributionEvidence | null = null;
  if (hasCanonicalEvidence) {
    const rawEvidence = body.redistribution_evidence;
    if (rawEvidence !== null && rawEvidence !== undefined) {
      const evidenceObject = expectObject(rawEvidence, 'redistribution_evidence');
      assertOnlyKeys(evidenceObject, ['reference', 'allows_redistribution']);
      const reference = requiredString(evidenceObject, 'reference', { maxLength: 2000 });
      if (typeof evidenceObject.allows_redistribution !== 'boolean') {
        invalidField(
          'redistribution_evidence.allows_redistribution',
          'Must be a boolean',
          'invalid_type'
        );
      }
      redistributionEvidence = {
        reference,
        allows_redistribution: evidenceObject.allows_redistribution
      };
    }
  } else if (hasLegacyEvidence) {
    const legacyValue = body.redistribution_authorization_evidence;
    if (legacyValue !== null && legacyValue !== undefined) {
      // DBA ruling: new writes store only canonical C object or {}; legacy
      // read-only string must never be inferred as allowed/denied on write.
      invalidField(
        'redistribution_authorization_evidence',
        'Legacy redistribution_authorization_evidence string is read-only/deprecated for new writes; use canonical redistribution_evidence {reference, allows_redistribution} or null',
        'legacy_field_not_writable'
      );
    }
  }
  const metadata = optionalObject(body, 'metadata');

  return withTransaction(pool, async (client) => {
    const inserted = await queryOne<SourceRow>(
      client,
      `INSERT INTO sources (
         category, title, provider, source_url, source_reference, description, provenance_type,
         personal_authorized, authorization_note, redistribution_evidence, metadata
       ) VALUES (
         $1, $2, $3, $4, $5, '', $6, $7, '', $8::jsonb, $9::jsonb
       )
       RETURNING *`,
      [
        category,
        title,
        provider,
        sourceUrl,
        sourceReference,
        thirdParty ? 'third_party_auto_crawl' : 'user_provided',
        // A enforces: third_party_auto_crawl must not have personal_authorized = true.
        // Preserve the raw B checkbox state in the metadata envelope and keep the A invariant.
        thirdParty ? false : authorizationConfirmed,
        packRedistributionEvidence(redistributionEvidence),
        packSourceMetadata(metadata, authorizationConfirmed)
      ]
    );
    if (!inserted) throw new Error('Failed to insert source');
    const snapshot = await insertSnapshot(client, inserted, rawText);
    const source = await getSourceRow(client, inserted.id);
    return { source: sourceFromRow(source), snapshot };
  });
}

export async function appendSnapshot(
  pool: Pool,
  sourceId: string,
  rawBody: unknown
): Promise<SourceSnapshotResponse> {
  const body = expectObject(rawBody);
  assertOnlyKeys(body, ['raw_text']);
  const rawText = requiredString(body, 'raw_text', { maxLength: 5_000_000 });
  return withTransaction(pool, async (client) => {
    // Serialize snapshot numbering per source using a transaction advisory lock
    // instead of SELECT ... FOR UPDATE, because DBA least-privilege grants give
    // ai_studio_app only SELECT/INSERT on sources (no UPDATE privilege).
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))', [sourceId]);
    const sourceRow = await queryOne<SourceRow>(
      client,
      'SELECT * FROM sources WHERE id = $1::uuid',
      [sourceId]
    );
    if (!sourceRow) throw notFoundError('source', sourceId);
    return insertSnapshot(client, sourceRow, rawText);
  });
}

export async function getSource(pool: Pool, sourceId: string): Promise<SourceResponse> {
  return sourceFromRow(await getSourceRow(pool, sourceId));
}

export async function listSources(pool: Pool, params: URLSearchParams): Promise<SourceListResponse> {
  const { limit, offset } = parseListQuery(params);
  const categoryParam = params.get('category');
  let whereClause = '';
  const filterParams: string[] = [];
  if (categoryParam !== null) {
    if (!isSourceCategory(categoryParam)) {
      invalidField('query.category', `Must be one of: ${SOURCE_CATEGORIES.join(', ')}`, 'invalid_enum');
    }
    whereClause = ' WHERE s.category = $1';
    filterParams.push(categoryParam);
  }
  const countSql = `SELECT COUNT(*)::int AS count FROM sources s${whereClause}`;
  const totalRow = await queryOne<{ count: number }>(pool, countSql, filterParams);
  const limitParam = filterParams.length + 1;
  const offsetParam = filterParams.length + 2;
  const rows = await queryRows<SourceRow>(
    pool,
    `${SOURCE_SELECT}${whereClause} ORDER BY s.created_at, s.id LIMIT $${limitParam} OFFSET $${offsetParam}`,
    [...filterParams, limit, offset]
  );
  return {
    items: rows.map(sourceFromRow),
    total: countFromRow(totalRow),
    limit,
    offset
  };
}

export async function getSourceSnapshot(
  pool: Pool,
  snapshotId: string
): Promise<SourceSnapshotResponse> {
  const row = await queryOne<SnapshotRow>(
    pool,
    `${SNAPSHOT_SELECT} WHERE ss.id = $1::uuid`,
    [snapshotId]
  );
  if (!row) throw notFoundError('source_snapshot', snapshotId);
  return snapshotFromRow(row);
}

export async function listSourceSnapshots(
  pool: Pool,
  sourceId: string,
  params: URLSearchParams
): Promise<SourceSnapshotListResponse> {
  const sourceRow = await getSourceRow(pool, sourceId);
  const { limit, offset } = parseListQuery(params);
  const totalRow = await queryOne<{ count: number }>(
    pool,
    'SELECT COUNT(*)::int AS count FROM source_snapshots WHERE source_id = $1::uuid',
    [sourceRow.id]
  );
  const rows = await queryRows<SnapshotRow>(
    pool,
    `${SNAPSHOT_SELECT} WHERE ss.source_id = $1::uuid ORDER BY ss.version_no, ss.id LIMIT $2 OFFSET $3`,
    [sourceRow.id, limit, offset]
  );
  return {
    items: rows.map(snapshotFromRow),
    total: countFromRow(totalRow),
    limit,
    offset
  };
}
