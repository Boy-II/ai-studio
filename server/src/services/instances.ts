import type { DatabaseSync } from 'node:sqlite';
import { inTransaction } from '../db.ts';
import { invalidField, notFoundError, validationDetail, validationError } from '../errors.ts';
import { newId, nowIso } from '../utils.ts';
import {
  assertOnlyKeys,
  expectObject,
  optionalNullableUuid,
  optionalString,
  parseListQuery,
  requiredUuid
} from '../validation.ts';
import {
  findAppearanceVariant,
  findCharacterRow,
  variantFromRecord,
  type AppearanceVariantResponse
} from './characters.ts';
import {
  costumeVersionFromRecord,
  findCostumeVersion,
  type CostumeVersionResponse
} from './costumes.ts';

interface SceneRow {
  id: string;
  title: string;
  created_at: string;
  updated_at: string;
}

interface InstanceRow {
  id: string;
  scene_id: string;
  character_id: string;
  appearance_variant_id: string;
  costume_version_id: string | null;
  action: string;
  position: string;
  panel: string;
  created_at: string;
  updated_at: string;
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

function getSceneRow(db: DatabaseSync, sceneId: string): SceneRow {
  const row = db.prepare('SELECT * FROM scenes WHERE id = ?').get(sceneId) as unknown as
    | SceneRow
    | undefined;
  if (!row) throw notFoundError('scene', sceneId);
  return row;
}

function getInstanceRow(db: DatabaseSync, instanceId: string): InstanceRow {
  const row = db.prepare('SELECT * FROM scene_instances WHERE id = ?').get(instanceId) as unknown as
    | InstanceRow
    | undefined;
  if (!row) throw notFoundError('scene_instance', instanceId);
  return row;
}

function sceneFromRow(db: DatabaseSync, row: SceneRow): SceneResponse {
  const countRow = db
    .prepare('SELECT COUNT(*) AS count FROM scene_instances WHERE scene_id = ?')
    .get(row.id) as unknown as { count: number };
  return {
    id: row.id,
    title: row.title,
    instance_count: countRow.count,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

function instanceFromRow(db: DatabaseSync, row: InstanceRow): SceneInstanceResponse {
  const character = findCharacterRow(db, row.character_id);
  if (!character) throw new Error('Scene instance references a missing character');
  const variant = findAppearanceVariant(db, row.appearance_variant_id);
  if (!variant) throw new Error('Scene instance references a missing appearance variant');
  let costumeVersion: CostumeVersionResponse | null = null;
  if (row.costume_version_id !== null) {
    const record = findCostumeVersion(db, row.costume_version_id);
    if (!record) throw new Error('Scene instance references a missing costume version');
    costumeVersion = costumeVersionFromRecord(record);
  }
  return {
    id: row.id,
    scene_id: row.scene_id,
    character_id: row.character_id,
    character_name: character.name,
    appearance_variant_id: row.appearance_variant_id,
    appearance_variant: variantFromRecord(variant),
    costume_version_id: row.costume_version_id,
    costume_version: costumeVersion,
    action: row.action,
    position: row.position,
    panel: row.panel,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

function validateVariantForCharacter(
  db: DatabaseSync,
  variantId: string,
  characterId: string,
  field: string
): void {
  const variant = findAppearanceVariant(db, variantId);
  if (!variant) {
    invalidField(field, 'Appearance variant does not exist', 'invalid_reference');
  }
  if (variant.character_id !== characterId) {
    invalidField(field, 'Appearance variant does not belong to this character', 'invalid_reference');
  }
}

function validateCostumeVersionForCharacter(
  db: DatabaseSync,
  versionId: string,
  characterId: string,
  field: string
): void {
  const version = findCostumeVersion(db, versionId);
  if (!version) {
    invalidField(field, 'Costume version does not exist', 'invalid_reference');
  }
  if (version.costume_character_id !== null && version.costume_character_id !== characterId) {
    invalidField(field, 'Costume version belongs to a different character', 'invalid_reference');
  }
}

function touchScene(db: DatabaseSync, sceneId: string, timestamp: string): void {
  db.prepare('UPDATE scenes SET updated_at = ? WHERE id = ?').run(timestamp, sceneId);
}

export function createScene(db: DatabaseSync, rawBody: unknown): SceneResponse {
  const body = expectObject(rawBody);
  assertOnlyKeys(body, ['title']);
  const title = optionalString(body, 'title', { allowEmpty: true, maxLength: 500 }) ?? '';
  const sceneId = newId();
  const createdAt = nowIso();
  db.prepare('INSERT INTO scenes (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run(
    sceneId,
    title,
    createdAt,
    createdAt
  );
  return sceneFromRow(db, getSceneRow(db, sceneId));
}

export function getScene(db: DatabaseSync, sceneId: string): SceneResponse {
  return sceneFromRow(db, getSceneRow(db, sceneId));
}

export function listScenes(db: DatabaseSync, params: URLSearchParams): SceneListResponse {
  const { limit, offset } = parseListQuery(params);
  const totalRow = db.prepare('SELECT COUNT(*) AS count FROM scenes').get() as unknown as {
    count: number;
  };
  const rows = db
    .prepare('SELECT * FROM scenes ORDER BY created_at, rowid LIMIT ? OFFSET ?')
    .all(limit, offset) as unknown as SceneRow[];
  return {
    items: rows.map((row) => sceneFromRow(db, row)),
    total: totalRow.count,
    limit,
    offset
  };
}

export function createSceneInstance(
  db: DatabaseSync,
  sceneId: string,
  rawBody: unknown
): SceneInstanceResponse {
  getSceneRow(db, sceneId);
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
  const character = findCharacterRow(db, characterId);
  if (!character) {
    invalidField('character_id', 'Character does not exist', 'invalid_reference');
  }

  const requestedVariantId = optionalNullableUuid(body, 'appearance_variant_id');
  let appearanceVariantId: string | null =
    requestedVariantId === undefined || requestedVariantId === null
      ? character.default_appearance_variant_id
      : requestedVariantId;
  if (appearanceVariantId === null) {
    invalidField('appearance_variant_id', 'Character has no default appearance variant', 'invalid_reference');
  }
  validateVariantForCharacter(db, appearanceVariantId, characterId, 'appearance_variant_id');

  let costumeVersionId: string | null;
  if (Object.prototype.hasOwnProperty.call(body, 'costume_version_id')) {
    const requested = optionalNullableUuid(body, 'costume_version_id');
    costumeVersionId = requested === undefined ? null : requested;
  } else {
    costumeVersionId = character.default_costume_version_id;
  }
  if (costumeVersionId !== null) {
    validateCostumeVersionForCharacter(db, costumeVersionId, characterId, 'costume_version_id');
  }

  const action = optionalString(body, 'action', { allowEmpty: true, maxLength: 4000 }) ?? '';
  const position = optionalString(body, 'position', { allowEmpty: true, maxLength: 4000 }) ?? '';
  const panel = optionalString(body, 'panel', { allowEmpty: true, maxLength: 4000 }) ?? '';

  return inTransaction(db, () => {
    const instanceId = newId();
    const createdAt = nowIso();
    db.prepare(
      `INSERT INTO scene_instances (
        id, scene_id, character_id, appearance_variant_id, costume_version_id,
        action, position, panel, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      instanceId,
      sceneId,
      characterId,
      appearanceVariantId,
      costumeVersionId,
      action,
      position,
      panel,
      createdAt,
      createdAt
    );
    touchScene(db, sceneId, createdAt);
    return instanceFromRow(db, getInstanceRow(db, instanceId));
  });
}

export function getSceneInstance(db: DatabaseSync, instanceId: string): SceneInstanceResponse {
  return instanceFromRow(db, getInstanceRow(db, instanceId));
}

export function updateSceneInstance(
  db: DatabaseSync,
  instanceId: string,
  rawBody: unknown
): SceneInstanceResponse {
  const existing = getInstanceRow(db, instanceId);
  const body = expectObject(rawBody);
  const immutableFields: Record<string, string> = {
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

  const updates: string[] = [];
  const values: Array<string | null> = [];
  const character = findCharacterRow(db, existing.character_id);
  if (!character) throw new Error('Scene instance references a missing character');

  if (Object.prototype.hasOwnProperty.call(body, 'appearance_variant_id')) {
    const requested = optionalNullableUuid(body, 'appearance_variant_id');
    const nextVariantId =
      requested === undefined || requested === null
        ? character.default_appearance_variant_id
        : requested;
    if (nextVariantId === null) {
      invalidField('appearance_variant_id', 'Character has no default appearance variant', 'invalid_reference');
    }
    validateVariantForCharacter(db, nextVariantId, existing.character_id, 'appearance_variant_id');
    updates.push('appearance_variant_id = ?');
    values.push(nextVariantId);
  }

  if (Object.prototype.hasOwnProperty.call(body, 'costume_version_id')) {
    const requested = optionalNullableUuid(body, 'costume_version_id');
    const nextCostumeVersionId = requested === undefined ? null : requested;
    if (nextCostumeVersionId !== null) {
      validateCostumeVersionForCharacter(
        db,
        nextCostumeVersionId,
        existing.character_id,
        'costume_version_id'
      );
    }
    updates.push('costume_version_id = ?');
    values.push(nextCostumeVersionId);
  }

  for (const field of ['action', 'position', 'panel'] as const) {
    if (Object.prototype.hasOwnProperty.call(body, field)) {
      const value = optionalString(body, field, { allowEmpty: true, maxLength: 4000 });
      if (value === undefined) continue;
      updates.push(`${field} = ?`);
      values.push(value);
    }
  }

  const updatedAt = nowIso();
  updates.push('updated_at = ?');
  values.push(updatedAt);

  return inTransaction(db, () => {
    db.prepare(`UPDATE scene_instances SET ${updates.join(', ')} WHERE id = ?`).run(
      ...values,
      existing.id
    );
    touchScene(db, existing.scene_id, updatedAt);
    return instanceFromRow(db, getInstanceRow(db, existing.id));
  });
}

export function deleteSceneInstance(db: DatabaseSync, instanceId: string): void {
  const existing = getInstanceRow(db, instanceId);
  inTransaction(db, () => {
    db.prepare('DELETE FROM scene_instances WHERE id = ?').run(existing.id);
    touchScene(db, existing.scene_id, nowIso());
  });
}

export function listSceneInstances(
  db: DatabaseSync,
  sceneId: string,
  params: URLSearchParams
): SceneInstanceListResponse {
  getSceneRow(db, sceneId);
  const { limit, offset } = parseListQuery(params);
  const totalRow = db
    .prepare('SELECT COUNT(*) AS count FROM scene_instances WHERE scene_id = ?')
    .get(sceneId) as unknown as { count: number };
  const rows = db
    .prepare(
      'SELECT * FROM scene_instances WHERE scene_id = ? ORDER BY created_at, rowid LIMIT ? OFFSET ?'
    )
    .all(sceneId, limit, offset) as unknown as InstanceRow[];
  return {
    items: rows.map((row) => instanceFromRow(db, row)),
    total: totalRow.count,
    limit,
    offset
  };
}
