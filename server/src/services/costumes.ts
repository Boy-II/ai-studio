import type { Pool } from 'pg';
import {
  countFromRow,
  queryOne,
  queryRows,
  toIsoTimestamp,
  withTransaction,
  type Queryable
} from '../db.ts';
import { invalidField, notFoundError, unmappableValueError } from '../errors.ts';
import { unpackCostumeVersionLabel } from '../mapping.ts';
import {
  assertOnlyKeys,
  expectObject,
  optionalNullableString,
  optionalNullableUuid,
  parseListQuery,
  requiredString
} from '../validation.ts';

interface CostumeRow {
  id: string;
  name: string;
  description: string;
  metadata: unknown;
  created_at: Date | string;
  updated_at: Date | string;
}

interface CostumeVersionRow {
  id: string;
  costume_id: string;
  costume_name: string;
  version_no: number;
  description: string;
  asset_payload: unknown;
  created_at: Date | string;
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

const COSTUME_VERSION_SELECT = `
  SELECT cv.id, cv.costume_id, c.name AS costume_name, cv.version_no,
         cv.description, av.payload AS asset_payload, cv.created_at
  FROM costume_versions cv
  JOIN costumes c ON c.id = cv.costume_id
  LEFT JOIN asset_versions av ON av.id = cv.asset_version_id
`;

function costumeVersionFromRow(row: CostumeVersionRow): CostumeVersionResponse {
  return {
    id: row.id,
    costume_id: row.costume_id,
    costume_name: row.costume_name,
    version_number: row.version_no,
    label: unpackCostumeVersionLabel(row.asset_payload),
    description: row.description,
    created_at: toIsoTimestamp(row.created_at)
  };
}

async function getCostumeRow(db: Queryable, costumeId: string): Promise<CostumeRow> {
  const row = await queryOne<CostumeRow>(db, 'SELECT * FROM costumes WHERE id = $1::uuid', [
    costumeId
  ]);
  if (!row) throw notFoundError('costume', costumeId);
  return row;
}

async function getCostumeVersionRow(
  db: Queryable,
  versionId: string
): Promise<CostumeVersionRow | undefined> {
  return queryOne<CostumeVersionRow>(db, `${COSTUME_VERSION_SELECT} WHERE cv.id = $1::uuid`, [
    versionId
  ]);
}

async function listVersionsForCostume(
  db: Queryable,
  costumeId: string
): Promise<CostumeVersionResponse[]> {
  const rows = await queryRows<CostumeVersionRow>(
    db,
    `${COSTUME_VERSION_SELECT} WHERE cv.costume_id = $1::uuid ORDER BY cv.version_no, cv.id`,
    [costumeId]
  );
  return rows.map(costumeVersionFromRow);
}

async function linkedCharacterIds(db: Queryable, costumeId: string): Promise<string[]> {
  const rows = await queryRows<{ character_id: string }>(
    db,
    'SELECT character_id FROM character_costumes WHERE costume_id = $1::uuid ORDER BY created_at, character_id',
    [costumeId]
  );
  return rows.map((row) => row.character_id);
}

async function costumeFromRow(db: Queryable, row: CostumeRow): Promise<CostumeResponse> {
  const versions = await listVersionsForCostume(db, row.id);
  const latest = versions[versions.length - 1];
  if (!latest) throw new Error('Costume must have at least one version');
  const characterIds = await linkedCharacterIds(db, row.id);
  if (characterIds.length > 1) {
    throw unmappableValueError(
      'character_id',
      `costume ${row.id} has ${characterIds.length} character_costumes links; the B API exposes one nullable character_id and cannot losslessly represent a multi-character association`
    );
  }
  return {
    id: row.id,
    name: row.name,
    character_id: characterIds[0] ?? null,
    latest_version: latest,
    versions,
    created_at: toIsoTimestamp(row.created_at),
    updated_at: toIsoTimestamp(row.updated_at)
  };
}

async function validateCharacterAssociation(
  db: Queryable,
  characterId: string | null | undefined,
  field: string
): Promise<void> {
  if (characterId === null || characterId === undefined) return;
  const exists = await queryOne<{ ok: number }>(
    db,
    'SELECT 1 AS ok FROM characters WHERE id = $1::uuid',
    [characterId]
  );
  if (!exists) {
    invalidField(field, 'Referenced character does not exist', 'invalid_reference');
  }
}

async function insertCostumeVersion(
  db: Queryable,
  costumeId: string,
  costumeName: string,
  versionNumber: number,
  label: string | null,
  description: string
): Promise<CostumeVersionResponse> {
  const versionName = label ?? costumeName;
  const payload = {
    costume_id: costumeId,
    name: versionName,
    description,
    items: [],
    prompt_fragment: '',
    b_label: label
  };
  const assetVersion = await queryOne<{ id: string }>(
    db,
    `INSERT INTO asset_versions (asset_type, asset_id, version_no, label, payload)
     VALUES ('costume', $1::uuid, $2, $3, $4::jsonb)
     RETURNING id`,
    [costumeId, versionNumber, `${versionName} v${versionNumber}`, JSON.stringify(payload)]
  );
  if (!assetVersion) throw new Error('Failed to create costume asset version');
  const inserted = await queryOne<{ id: string }>(
    db,
    `INSERT INTO costume_versions (
       costume_id, version_no, asset_version_id, name, description,
       items, prompt_fragment, source_snapshot_id
     ) VALUES ($1::uuid, $2, $3::uuid, $4, $5, '[]'::jsonb, '', NULL)
     RETURNING id`,
    [costumeId, versionNumber, assetVersion.id, versionName, description]
  );
  if (!inserted) throw new Error('Failed to insert costume version');
  const version = await getCostumeVersionRow(db, inserted.id);
  if (!version) throw new Error('Failed to load created costume version');
  return costumeVersionFromRow(version);
}

export async function createCostume(pool: Pool, rawBody: unknown): Promise<CostumeResponse> {
  const body = expectObject(rawBody);
  assertOnlyKeys(body, ['name', 'character_id', 'label', 'description']);
  const name = requiredString(body, 'name', { maxLength: 500 });
  const characterId = optionalNullableUuid(body, 'character_id') ?? null;
  await validateCharacterAssociation(pool, characterId, 'character_id');
  const label = optionalNullableString(body, 'label', { maxLength: 500 }) ?? null;
  const description = requiredString(body, 'description', { maxLength: 20000 });

  return withTransaction(pool, async (client) => {
    const costume = await queryOne<CostumeRow>(
      client,
      'INSERT INTO costumes (name, description) VALUES ($1, $2) RETURNING *',
      [name, description]
    );
    if (!costume) throw new Error('Failed to insert costume');
    await insertCostumeVersion(client, costume.id, costume.name, 1, label, description);
    if (characterId !== null) {
      await client.query(
        `INSERT INTO character_costumes (character_id, costume_id)
         VALUES ($1::uuid, $2::uuid)
         ON CONFLICT (character_id, costume_id) DO NOTHING`,
        [characterId, costume.id]
      );
    }
    return costumeFromRow(client, await getCostumeRow(client, costume.id));
  });
}

export async function getCostume(pool: Pool, costumeId: string): Promise<CostumeResponse> {
  return costumeFromRow(pool, await getCostumeRow(pool, costumeId));
}

export async function listCostumes(
  pool: Pool,
  params: URLSearchParams
): Promise<CostumeListResponse> {
  const { limit, offset } = parseListQuery(params);
  const characterId = params.get('character_id');
  let joinClause = '';
  let whereClause = '';
  const filterParams: string[] = [];
  if (characterId !== null) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(characterId)) {
      invalidField('query.character_id', 'Must be a UUID string', 'invalid_uuid');
    }
    joinClause = ' JOIN character_costumes cc ON cc.costume_id = c.id';
    whereClause = ' WHERE cc.character_id = $1::uuid';
    filterParams.push(characterId);
  }
  const totalRow = await queryOne<{ count: number }>(
    pool,
    `SELECT COUNT(*)::int AS count FROM costumes c${joinClause}${whereClause}`,
    filterParams
  );
  const limitParam = filterParams.length + 1;
  const offsetParam = filterParams.length + 2;
  const rows = await queryRows<CostumeRow>(
    pool,
    `SELECT c.* FROM costumes c${joinClause}${whereClause}
     ORDER BY c.created_at, c.id LIMIT $${limitParam} OFFSET $${offsetParam}`,
    [...filterParams, limit, offset]
  );
  const items: CostumeResponse[] = [];
  for (const row of rows) {
    items.push(await costumeFromRow(pool, row));
  }
  return {
    items,
    total: countFromRow(totalRow),
    limit,
    offset
  };
}

export async function createCostumeVersion(
  pool: Pool,
  costumeId: string,
  rawBody: unknown
): Promise<CostumeVersionResponse> {
  const body = expectObject(rawBody);
  assertOnlyKeys(body, ['label', 'description']);
  const label = optionalNullableString(body, 'label', { maxLength: 500 }) ?? null;
  const description = requiredString(body, 'description', { maxLength: 20000 });

  return withTransaction(pool, async (client) => {
    const costume = await queryOne<CostumeRow>(
      client,
      'SELECT * FROM costumes WHERE id = $1::uuid FOR UPDATE',
      [costumeId]
    );
    if (!costume) throw notFoundError('costume', costumeId);
    const next = await queryOne<{ next_version: number }>(
      client,
      'SELECT COALESCE(MAX(version_no), 0) + 1 AS next_version FROM costume_versions WHERE costume_id = $1::uuid',
      [costumeId]
    );
    const version = await insertCostumeVersion(
      client,
      costume.id,
      costume.name,
      Number(next?.next_version ?? 1),
      label,
      description
    );
    await client.query('UPDATE costumes SET updated_at = now() WHERE id = $1::uuid', [costume.id]);
    return version;
  });
}

export async function getCostumeVersion(
  pool: Pool,
  versionId: string
): Promise<CostumeVersionResponse> {
  const row = await getCostumeVersionRow(pool, versionId);
  if (!row) throw notFoundError('costume_version', versionId);
  return costumeVersionFromRow(row);
}

export async function listCostumeVersions(
  pool: Pool,
  costumeId: string,
  params: URLSearchParams
): Promise<CostumeVersionListResponse> {
  await getCostumeRow(pool, costumeId);
  const { limit, offset } = parseListQuery(params);
  const totalRow = await queryOne<{ count: number }>(
    pool,
    'SELECT COUNT(*)::int AS count FROM costume_versions WHERE costume_id = $1::uuid',
    [costumeId]
  );
  const rows = await queryRows<CostumeVersionRow>(
    pool,
    `${COSTUME_VERSION_SELECT} WHERE cv.costume_id = $1::uuid
     ORDER BY cv.version_no, cv.id LIMIT $2 OFFSET $3`,
    [costumeId, limit, offset]
  );
  return {
    items: rows.map(costumeVersionFromRow),
    total: countFromRow(totalRow),
    limit,
    offset
  };
}
