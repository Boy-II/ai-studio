import type { Pool } from 'pg';
import {
  countFromRow,
  queryOne,
  queryRows,
  toIsoTimestamp,
  withTransaction,
  type Queryable
} from '../db.ts';
import { invalidField, notFoundError, validationDetail, validationError } from '../errors.ts';
import {
  assertOnlyKeys,
  expectObject,
  optionalNullableUuid,
  optionalString,
  parseListQuery,
  requiredUuid
} from '../validation.ts';
import {
  getAppearanceVariant,
  type AppearanceVariantResponse
} from './characters.ts';
import {
  getCostumeVersion,
  type CostumeVersionResponse
} from './costumes.ts';

interface SceneRow {
  id: string;
  title: string;
  instance_count?: number | string;
  created_at: Date | string;
  updated_at: Date | string;
}

interface InstanceRow {
  id: string;
  scene_id: string;
  character_id: string;
  character_name: string;
  appearance_variant_id: string;
  costume_version_id: string | null;
  action: string;
  position: string;
  panel: string;
  created_at: Date | string;
  updated_at: Date | string;
}

interface InstanceCharacterRow {
  id: string;
  name: string;
  default_costume_version_id: string | null;
  default_appearance_variant_id: string | null;
}

export interface SceneResponse {
  id: string;
  title: string;
  instance_count: number;
  created_at: string;
  updated_at: string;
}

export interface SceneListResponse {
  items: SceneResponse[];
  total: number;
  limit: number;
  offset: number;
}

export interface SceneInstanceResponse {
  id: string;
  scene_id: string;
  character_id: string;
  character_name: string;
  appearance_variant_id: string;
  appearance_variant: AppearanceVariantResponse;
  costume_version_id: string | null;
  costume_version: CostumeVersionResponse | null;
  action: string;
  position: string;
  panel: string;
  created_at: string;
  updated_at: string;
}

export interface SceneInstanceListResponse {
  items: SceneInstanceResponse[];
  total: number;
  limit: number;
  offset: number;
}

function sceneFromRow(row: SceneRow): SceneResponse {
  return {
    id: row.id,
    title: row.title,
    instance_count: Number(row.instance_count ?? 0),
    created_at: toIsoTimestamp(row.created_at),
    updated_at: toIsoTimestamp(row.updated_at)
  };
}

async function getSceneRow(db: Queryable, sceneId: string): Promise<SceneRow> {
  const row = await queryOne<SceneRow>(
    db,
    `SELECT s.*, (SELECT COUNT(*)::int FROM scene_instances si WHERE si.scene_id = s.id) AS instance_count
     FROM scenes s WHERE s.id = $1::uuid`,
    [sceneId]
  );
  if (!row) throw notFoundError('scene', sceneId);
  return row;
}

async function getInstanceRow(db: Queryable, instanceId: string): Promise<InstanceRow> {
  const row = await queryOne<InstanceRow>(
    db,
    `SELECT si.*, c.name AS character_name
     FROM scene_instances si
     JOIN characters c ON c.id = si.character_id
     WHERE si.id = $1::uuid`,
    [instanceId]
  );
  if (!row) throw notFoundError('scene_instance', instanceId);
  return row;
}

async function instanceResponse(pool: Pool, row: InstanceRow): Promise<SceneInstanceResponse> {
  const variant = await getAppearanceVariant(pool, row.appearance_variant_id);
  const costume =
    row.costume_version_id === null ? null : await getCostumeVersion(pool, row.costume_version_id);
  return {
    id: row.id,
    scene_id: row.scene_id,
    character_id: row.character_id,
    character_name: row.character_name,
    appearance_variant_id: row.appearance_variant_id,
    appearance_variant: variant,
    costume_version_id: row.costume_version_id,
    costume_version: costume,
    action: row.action,
    position: row.position,
    panel: row.panel,
    created_at: toIsoTimestamp(row.created_at),
    updated_at: toIsoTimestamp(row.updated_at)
  };
}

async function getInstanceCharacter(
  db: Queryable,
  characterId: string,
  field: string
): Promise<InstanceCharacterRow> {
  const row = await queryOne<InstanceCharacterRow>(
    db,
    `SELECT c.id, c.name, c.default_costume_version_id,
            (SELECT av.id
             FROM appearance_variants av
             WHERE av.character_id = c.id AND av.is_default = true
             ORDER BY av.version_no
             LIMIT 1) AS default_appearance_variant_id
     FROM characters c
     WHERE c.id = $1::uuid`,
    [characterId]
  );
  if (!row) {
    invalidField(field, 'Character does not exist', 'invalid_reference');
  }
  return row;
}

async function validateVariantForCharacter(
  db: Queryable,
  variantId: string,
  characterId: string,
  field: string
): Promise<void> {
  const variant = await queryOne<{ id: string; character_id: string }>(
    db,
    'SELECT id, character_id FROM appearance_variants WHERE id = $1::uuid',
    [variantId]
  );
  if (!variant) {
    invalidField(field, 'Appearance variant does not exist', 'invalid_reference');
  }
  if (variant.character_id !== characterId) {
    invalidField(field, 'Appearance variant does not belong to this character', 'invalid_reference');
  }
}

async function validateCostumeVersionForCharacter(
  db: Queryable,
  versionId: string,
  characterId: string,
  field: string
): Promise<void> {
  const version = await queryOne<{ id: string; costume_id: string }>(
    db,
    'SELECT id, costume_id FROM costume_versions WHERE id = $1::uuid',
    [versionId]
  );
  if (!version) {
    invalidField(field, 'Costume version does not exist', 'invalid_reference');
  }
  const links = await queryRows<{ character_id: string }>(
    db,
    'SELECT character_id FROM character_costumes WHERE costume_id = $1::uuid',
    [version.costume_id]
  );
  if (links.length > 0 && !links.some((link) => link.character_id === characterId)) {
    invalidField(field, 'Costume version belongs to a different character', 'invalid_reference');
  }
}

async function touchScene(pool: Pool, sceneId: string): Promise<void> {
  await pool.query('UPDATE scenes SET updated_at = now() WHERE id = $1::uuid', [sceneId]);
}

export async function createScene(pool: Pool, rawBody: unknown): Promise<SceneResponse> {
  const body = expectObject(rawBody);
  assertOnlyKeys(body, ['title']);
  const title = optionalString(body, 'title', { allowEmpty: true, maxLength: 500 }) ?? '';
  const created = await queryOne<SceneRow>(
    pool,
    "INSERT INTO scenes (title) VALUES ($1) RETURNING id, title, 0 AS instance_count, created_at, updated_at",
    [title]
  );
  if (!created) throw new Error('Failed to insert scene');
  return sceneFromRow(created);
}

export async function getScene(pool: Pool, sceneId: string): Promise<SceneResponse> {
  return sceneFromRow(await getSceneRow(pool, sceneId));
}

export async function listScenes(pool: Pool, params: URLSearchParams): Promise<SceneListResponse> {
  const { limit, offset } = parseListQuery(params);
  const totalRow = await queryOne<{ count: number }>(pool, 'SELECT COUNT(*)::int AS count FROM scenes');
  const rows = await queryRows<SceneRow>(
    pool,
    `SELECT s.*, (SELECT COUNT(*)::int FROM scene_instances si WHERE si.scene_id = s.id) AS instance_count
     FROM scenes s ORDER BY s.created_at, s.id LIMIT $1 OFFSET $2`,
    [limit, offset]
  );
  return {
    items: rows.map(sceneFromRow),
    total: countFromRow(totalRow),
    limit,
    offset
  };
}

export async function createSceneInstance(
  pool: Pool,
  sceneId: string,
  rawBody: unknown
): Promise<SceneInstanceResponse> {
  await getSceneRow(pool, sceneId);
  const body = expectObject(rawBody);
  assertOnlyKeys(body, [
    'character_id',
    'appearance_variant_id',
    'costume_version_id',
    'action',
    'position',
    'panel'
  ]);

  const characterId = requiredUuid(body, 'character_id');
  const character = await getInstanceCharacter(pool, characterId, 'character_id');

  const requestedVariantId = optionalNullableUuid(body, 'appearance_variant_id');
  const appearanceVariantId =
    requestedVariantId === undefined || requestedVariantId === null
      ? character.default_appearance_variant_id
      : requestedVariantId;
  if (appearanceVariantId === null) {
    invalidField('appearance_variant_id', 'Character has no default appearance variant', 'invalid_reference');
  }
  await validateVariantForCharacter(pool, appearanceVariantId, characterId, 'appearance_variant_id');

  let costumeVersionId: string | null;
  if (Object.prototype.hasOwnProperty.call(body, 'costume_version_id')) {
    const requested = optionalNullableUuid(body, 'costume_version_id');
    costumeVersionId = requested === undefined ? null : requested;
  } else {
    costumeVersionId = character.default_costume_version_id;
  }
  if (costumeVersionId !== null) {
    await validateCostumeVersionForCharacter(pool, costumeVersionId, characterId, 'costume_version_id');
  }

  const action = optionalString(body, 'action', { allowEmpty: true, maxLength: 4000 }) ?? '';
  const position = optionalString(body, 'position', { allowEmpty: true, maxLength: 4000 }) ?? '';
  const panel = optionalString(body, 'panel', { allowEmpty: true, maxLength: 4000 }) ?? '';

  let instanceId: string;
  try {
    instanceId = await withTransaction(pool, async (client) => {
      const inserted = await queryOne<{ id: string }>(
        client,
        `INSERT INTO scene_instances (
           scene_id, character_id, appearance_variant_id, costume_version_id,
           action, position, panel
         ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7)
         RETURNING id`,
        [sceneId, characterId, appearanceVariantId, costumeVersionId, action, position, panel]
      );
      if (!inserted) throw new Error('Failed to insert scene instance');
      await client.query('UPDATE scenes SET updated_at = now() WHERE id = $1::uuid', [sceneId]);
      return inserted.id;
    });
  } catch (error: any) {
    if (error?.code === '23514' || error?.code === '23503') {
      invalidField(
        'costume_version_id',
        'Costume version reference was rejected by the database association guard',
        'invalid_reference'
      );
    }
    throw error;
  }
  return instanceResponse(pool, await getInstanceRow(pool, instanceId));
}

export async function getSceneInstance(pool: Pool, instanceId: string): Promise<SceneInstanceResponse> {
  return instanceResponse(pool, await getInstanceRow(pool, instanceId));
}

export async function updateSceneInstance(
  pool: Pool,
  instanceId: string,
  rawBody: unknown
): Promise<SceneInstanceResponse> {
  const existing = await getInstanceRow(pool, instanceId);
  const body = expectObject(rawBody);
  const immutableFields: Record<string, string> = {
    id: 'Instance id is immutable; select another instance instead',
    scene_id: 'Instance scene_id is immutable; instances cannot move between scenes',
    created_at: 'Instance created_at is immutable',
    character_id:
      'Instance cannot change character or fixed appearance; only appearance_variant_id, costume_version_id, action, position and panel are mutable',
    fixed_appearance:
      'Instance cannot rewrite fixed appearance; select an appearance_variant_id instead',
    appearance_variant:
      'Instance cannot rewrite appearance variant data; select an appearance_variant_id instead',
    appearance:
      'Instance cannot rewrite fixed appearance; select an appearance_variant_id instead',
    personality: 'Character profile fields cannot be modified through a scene instance',
    story: 'Character profile fields cannot be modified through a scene instance',
    worldview: 'Character profile fields cannot be modified through a scene instance',
    relationships: 'Character profile fields cannot be modified through a scene instance',
    default_appearance_variant_id:
      'Character profile fields cannot be modified through a scene instance',
    name: 'Character profile fields cannot be modified through a scene instance'
  };
  assertOnlyKeys(
    body,
    ['appearance_variant_id', 'costume_version_id', 'action', 'position', 'panel'],
    { immutableFields }
  );
  if (Object.keys(body).length === 0) {
    throw validationError([
      validationDetail(
        'body',
        'required',
        'At least one of appearance_variant_id, costume_version_id, action, position or panel is required'
      )
    ]);
  }

  const character = await getInstanceCharacter(pool, existing.character_id, 'character_id');
  const updates: string[] = [];
  const values: unknown[] = [];

  if (Object.prototype.hasOwnProperty.call(body, 'appearance_variant_id')) {
    const requested = optionalNullableUuid(body, 'appearance_variant_id');
    const nextVariantId =
      requested === undefined || requested === null
        ? character.default_appearance_variant_id
        : requested;
    if (nextVariantId === null) {
      invalidField('appearance_variant_id', 'Character has no default appearance variant', 'invalid_reference');
    }
    await validateVariantForCharacter(pool, nextVariantId, existing.character_id, 'appearance_variant_id');
    values.push(nextVariantId);
    updates.push(`appearance_variant_id = $${values.length}::uuid`);
  }

  if (Object.prototype.hasOwnProperty.call(body, 'costume_version_id')) {
    const requested = optionalNullableUuid(body, 'costume_version_id');
    const nextCostumeVersionId = requested === undefined ? null : requested;
    if (nextCostumeVersionId !== null) {
      await validateCostumeVersionForCharacter(
        pool,
        nextCostumeVersionId,
        existing.character_id,
        'costume_version_id'
      );
    }
    values.push(nextCostumeVersionId);
    updates.push(`costume_version_id = $${values.length}::uuid`);
  }

  for (const field of ['action', 'position', 'panel'] as const) {
    if (Object.prototype.hasOwnProperty.call(body, field)) {
      const value = optionalString(body, field, { allowEmpty: true, maxLength: 4000 });
      if (value === undefined) continue;
      values.push(value);
      updates.push(`${field} = $${values.length}`);
    }
  }

  if (updates.length === 0) {
    throw validationError([
      validationDetail('body', 'required', 'At least one mutable field is required')
    ]);
  }

  try {
    await withTransaction(pool, async (client) => {
      values.push(instanceId);
      await client.query(
        `UPDATE scene_instances SET ${updates.join(', ')} WHERE id = $${values.length}::uuid`,
        values
      );
      await client.query('UPDATE scenes SET updated_at = now() WHERE id = $1::uuid', [existing.scene_id]);
    });
  } catch (error: any) {
    if (error?.code === '23514' || error?.code === '23503') {
      invalidField(
        'costume_version_id',
        'Costume version reference was rejected by the database association guard',
        'invalid_reference'
      );
    }
    throw error;
  }
  return instanceResponse(pool, await getInstanceRow(pool, instanceId));
}

export async function deleteSceneInstance(pool: Pool, instanceId: string): Promise<void> {
  const existing = await getInstanceRow(pool, instanceId);
  await withTransaction(pool, async (client) => {
    await client.query('DELETE FROM scene_instances WHERE id = $1::uuid', [existing.id]);
    await client.query('UPDATE scenes SET updated_at = now() WHERE id = $1::uuid', [existing.scene_id]);
  });
}

export async function listSceneInstances(
  pool: Pool,
  sceneId: string,
  params: URLSearchParams
): Promise<SceneInstanceListResponse> {
  await getSceneRow(pool, sceneId);
  const { limit, offset } = parseListQuery(params);
  const totalRow = await queryOne<{ count: number }>(
    pool,
    'SELECT COUNT(*)::int AS count FROM scene_instances WHERE scene_id = $1::uuid',
    [sceneId]
  );
  const rows = await queryRows<InstanceRow>(
    pool,
    `SELECT si.*, c.name AS character_name
     FROM scene_instances si
     JOIN characters c ON c.id = si.character_id
     WHERE si.scene_id = $1::uuid
     ORDER BY si.created_at, si.id
     LIMIT $2 OFFSET $3`,
    [sceneId, limit, offset]
  );
  const items: SceneInstanceResponse[] = [];
  for (const row of rows) {
    items.push(await instanceResponse(pool, row));
  }
  return {
    items,
    total: countFromRow(totalRow),
    limit,
    offset
  };
}
