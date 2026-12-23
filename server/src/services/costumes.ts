import type { DatabaseSync } from 'node:sqlite';
import { inTransaction } from '../db.ts';
import { invalidField, notFoundError } from '../errors.ts';
import { newId, nowIso } from '../utils.ts';
import {
  assertOnlyKeys,
  expectObject,
  optionalNullableString,
  optionalNullableUuid,
  parseListQuery,
  requiredString
} from '../validation.ts';

export interface CostumeRow {
  id: string;
  name: string;
  character_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface CostumeVersionRecord {
  id: string;
  costume_id: string;
  costume_name: string;
  costume_character_id: string | null;
  version_number: number;
  label: string | null;
  description: string;
  created_at: string;
}

export interface CostumeVersionResponse {
  id: string;
  costume_id: string;
  costume_name: string;
  version_number: number;
  label: string | null;
  description: string;
  created_at: string;
}

export interface CostumeResponse {
  id: string;
  name: string;
  character_id: string | null;
  latest_version: CostumeVersionResponse;
  versions: CostumeVersionResponse[];
  created_at: string;
  updated_at: string;
}

export interface CostumeListResponse {
  items: CostumeResponse[];
  total: number;
  limit: number;
  offset: number;
}

export interface CostumeVersionListResponse {
  items: CostumeVersionResponse[];
  total: number;
  limit: number;
  offset: number;
}

export function costumeVersionFromRecord(record: CostumeVersionRecord): CostumeVersionResponse {
  return {
    id: record.id,
    costume_id: record.costume_id,
    costume_name: record.costume_name,
    version_number: record.version_number,
    label: record.label,
    description: record.description,
    created_at: record.created_at
  };
}

export function findCostumeVersion(
  db: DatabaseSync,
  versionId: string
): CostumeVersionRecord | undefined {
  return db
    .prepare(
      `SELECT cv.id, cv.costume_id, c.name AS costume_name, c.character_id AS costume_character_id,
              cv.version_number, cv.label, cv.description, cv.created_at
       FROM costume_versions cv JOIN costumes c ON c.id = cv.costume_id
       WHERE cv.id = ?`
    )
    .get(versionId) as unknown as CostumeVersionRecord | undefined;
}

function getCostumeRow(db: DatabaseSync, costumeId: string): CostumeRow {
  const row = db.prepare('SELECT * FROM costumes WHERE id = ?').get(costumeId) as unknown as
    | CostumeRow
    | undefined;
  if (!row) throw notFoundError('costume', costumeId);
  return row;
}

function listVersionsForCostume(db: DatabaseSync, costumeId: string): CostumeVersionResponse[] {
  const rows = db
    .prepare(
      `SELECT cv.id, cv.costume_id, c.name AS costume_name, c.character_id AS costume_character_id,
              cv.version_number, cv.label, cv.description, cv.created_at
       FROM costume_versions cv JOIN costumes c ON c.id = cv.costume_id
       WHERE cv.costume_id = ? ORDER BY cv.version_number, cv.rowid`
    )
    .all(costumeId) as unknown as CostumeVersionRecord[];
  return rows.map(costumeVersionFromRecord);
}

function costumeFromRow(db: DatabaseSync, row: CostumeRow): CostumeResponse {
  const versions = listVersionsForCostume(db, row.id);
  const latest = versions[versions.length - 1];
  if (!latest) throw new Error('Costume must have at least one version');
  return {
    id: row.id,
    name: row.name,
    character_id: row.character_id,
    latest_version: latest,
    versions,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

function validateCharacterAssociation(
  db: DatabaseSync,
  characterId: string | null | undefined,
  field: string
): void {
  if (characterId === null || characterId === undefined) return;
  const exists = db.prepare('SELECT 1 AS ok FROM characters WHERE id = ?').get(characterId);
  if (!exists) {
    invalidField(field, 'Referenced character does not exist', 'invalid_reference');
  }
}

function insertCostumeVersion(
  db: DatabaseSync,
  costumeId: string,
  versionNumber: number,
  label: string | null,
  description: string,
  createdAt: string
): CostumeVersionResponse {
  const versionId = newId();
  db.prepare(
    `INSERT INTO costume_versions (id, costume_id, version_number, label, description, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(versionId, costumeId, versionNumber, label, description, createdAt);
  const record = findCostumeVersion(db, versionId);
  if (!record) throw new Error('Failed to load created costume version');
  return costumeVersionFromRecord(record);
}

export function createCostume(db: DatabaseSync, rawBody: unknown): CostumeResponse {
  const body = expectObject(rawBody);
  assertOnlyKeys(body, ['name', 'character_id', 'label', 'description']);
  const name = requiredString(body, 'name', { maxLength: 500 });
  const characterId = optionalNullableUuid(body, 'character_id') ?? null;
  validateCharacterAssociation(db, characterId, 'character_id');
  const label = optionalNullableString(body, 'label', { maxLength: 500 }) ?? null;
  const description = requiredString(body, 'description', { maxLength: 20000 });

  return inTransaction(db, () => {
    const costumeId = newId();
    const createdAt = nowIso();
    db.prepare(
      'INSERT INTO costumes (id, name, character_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'
    ).run(costumeId, name, characterId, createdAt, createdAt);
    insertCostumeVersion(db, costumeId, 1, label, description, createdAt);
    return costumeFromRow(db, getCostumeRow(db, costumeId));
  });
}

export function getCostume(db: DatabaseSync, costumeId: string): CostumeResponse {
  return costumeFromRow(db, getCostumeRow(db, costumeId));
}

export function listCostumes(db: DatabaseSync, params: URLSearchParams): CostumeListResponse {
  const { limit, offset } = parseListQuery(params);
  const characterId = params.get('character_id');
  let whereClause = '';
  const filterParams: string[] = [];
  if (characterId !== null) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(characterId)) {
      invalidField('query.character_id', 'Must be a UUID string', 'invalid_uuid');
    }
    whereClause = ' WHERE character_id = ?';
    filterParams.push(characterId);
  }
  const totalRow = db
    .prepare(`SELECT COUNT(*) AS count FROM costumes${whereClause}`)
    .get(...filterParams) as unknown as { count: number };
  const rows = db
    .prepare(`SELECT * FROM costumes${whereClause} ORDER BY created_at, rowid LIMIT ? OFFSET ?`)
    .all(...filterParams, limit, offset) as unknown as CostumeRow[];
  return {
    items: rows.map((row) => costumeFromRow(db, row)),
    total: totalRow.count,
    limit,
    offset
  };
}

export function createCostumeVersion(
  db: DatabaseSync,
  costumeId: string,
  rawBody: unknown
): CostumeVersionResponse {
  getCostumeRow(db, costumeId);
  const body = expectObject(rawBody);
  assertOnlyKeys(body, ['label', 'description']);
  const label = optionalNullableString(body, 'label', { maxLength: 500 }) ?? null;
  const description = requiredString(body, 'description', { maxLength: 20000 });

  return inTransaction(db, () => {
    const nextRow = db
      .prepare(
        'SELECT COALESCE(MAX(version_number), 0) + 1 AS next_version FROM costume_versions WHERE costume_id = ?'
      )
      .get(costumeId) as unknown as { next_version: number };
    const createdAt = nowIso();
    const version = insertCostumeVersion(
      db,
      costumeId,
      nextRow.next_version,
      label,
      description,
      createdAt
    );
    db.prepare('UPDATE costumes SET updated_at = ? WHERE id = ?').run(createdAt, costumeId);
    return version;
  });
}

export function getCostumeVersion(db: DatabaseSync, versionId: string): CostumeVersionResponse {
  const record = findCostumeVersion(db, versionId);
  if (!record) throw notFoundError('costume_version', versionId);
  return costumeVersionFromRecord(record);
}

export function listCostumeVersions(
  db: DatabaseSync,
  costumeId: string,
  params: URLSearchParams
): CostumeVersionListResponse {
  getCostumeRow(db, costumeId);
  const { limit, offset } = parseListQuery(params);
  const totalRow = db
    .prepare('SELECT COUNT(*) AS count FROM costume_versions WHERE costume_id = ?')
    .get(costumeId) as unknown as { count: number };
  const rows = db
    .prepare(
      `SELECT cv.id, cv.costume_id, c.name AS costume_name, c.character_id AS costume_character_id,
              cv.version_number, cv.label, cv.description, cv.created_at
       FROM costume_versions cv JOIN costumes c ON c.id = cv.costume_id
       WHERE cv.costume_id = ? ORDER BY cv.version_number, cv.rowid LIMIT ? OFFSET ?`
    )
    .all(costumeId, limit, offset) as unknown as CostumeVersionRecord[];
  return {
    items: rows.map(costumeVersionFromRecord),
    total: totalRow.count,
    limit,
    offset
  };
}
