import type { DatabaseSync } from 'node:sqlite';
import { inTransaction } from '../db.ts';
import { invalidField, notFoundError, validationError, validationDetail } from '../errors.ts';
import { jsonColumn, newId, nowIso, parseJsonColumn } from '../utils.ts';
import {
  assertOnlyKeys,
  expectObject,
  optionalNullableString,
  optionalNullableUuid,
  parseListQuery,
  requiredObject,
  requiredString,
  validateFixedAppearance,
  validateRelationships,
  type Relationship
} from '../validation.ts';

export interface CharacterRow {
  id: string;
  name: string;
  personality: string;
  story: string;
  worldview: string;
  relationships_json: string;
  default_appearance_variant_id: string | null;
  default_costume_version_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface AppearanceVariantRecord {
  id: string;
  character_id: string;
  version_number: number;
  label: string;
  description: string;
  fixed_appearance_json: string;
  created_at: string;
}

export interface AppearanceVariantResponse {
  id: string;
  character_id: string;
  version_number: number;
  is_default: boolean;
  label: string;
  description: string;
  fixed_appearance: Record<string, string>;
  created_at: string;
}

export interface CharacterResponse {
  id: string;
  name: string;
  personality: string;
  story: string;
  worldview: string;
  relationships: Relationship[];
  default_appearance_variant_id: string | null;
  default_costume_version_id: string | null;
  created_at: string;
  updated_at: string;
  appearance_variants: AppearanceVariantResponse[];
}

export interface CharacterListResponse {
  items: CharacterResponse[];
  total: number;
  limit: number;
  offset: number;
}

export interface AppearanceVariantListResponse {
  items: AppearanceVariantResponse[];
  total: number;
  limit: number;
  offset: number;
}

export function variantFromRecord(record: AppearanceVariantRecord): AppearanceVariantResponse {
  return {
    id: record.id,
    character_id: record.character_id,
    version_number: record.version_number,
    is_default: record.version_number === 1,
    label: record.label,
    description: record.description,
    fixed_appearance: parseJsonColumn<Record<string, string>>(record.fixed_appearance_json),
    created_at: record.created_at
  };
}

export function findAppearanceVariant(
  db: DatabaseSync,
  variantId: string
): AppearanceVariantRecord | undefined {
  return db.prepare('SELECT * FROM appearance_variants WHERE id = ?').get(variantId) as unknown as
    | AppearanceVariantRecord
    | undefined;
}

export function findCharacterRow(db: DatabaseSync, characterId: string): CharacterRow | undefined {
  return db.prepare('SELECT * FROM characters WHERE id = ?').get(characterId) as unknown as
    | CharacterRow
    | undefined;
}

function getCharacterRow(db: DatabaseSync, characterId: string): CharacterRow {
  const row = findCharacterRow(db, characterId);
  if (!row) throw notFoundError('character', characterId);
  return row;
}

function listVariantsForCharacter(db: DatabaseSync, characterId: string): AppearanceVariantResponse[] {
  const rows = db
    .prepare('SELECT * FROM appearance_variants WHERE character_id = ? ORDER BY version_number, rowid')
    .all(characterId) as unknown as AppearanceVariantRecord[];
  return rows.map(variantFromRecord);
}

function characterFromRow(db: DatabaseSync, row: CharacterRow): CharacterResponse {
  return {
    id: row.id,
    name: row.name,
    personality: row.personality,
    story: row.story,
    worldview: row.worldview,
    relationships: parseJsonColumn<Relationship[]>(row.relationships_json),
    default_appearance_variant_id: row.default_appearance_variant_id,
    default_costume_version_id: row.default_costume_version_id,
    created_at: row.created_at,
    updated_at: row.updated_at,
    appearance_variants: listVariantsForCharacter(db, row.id)
  };
}

function validateRelationshipTargets(db: DatabaseSync, relationships: Relationship[]): void {
  relationships.forEach((relationship, index) => {
    if (relationship.related_character_id === null) return;
    const exists = db
      .prepare('SELECT 1 AS ok FROM characters WHERE id = ?')
      .get(relationship.related_character_id);
    if (!exists) {
      invalidField(
        `relationships[${index}].related_character_id`,
        'Referenced character does not exist',
        'invalid_reference'
      );
    }
  });
}

function validateAppearanceInput(raw: unknown): {
  label: string;
  description: string;
  fixedAppearance: Record<string, string>;
} {
  const appearance = expectObject(raw, 'appearance');
  assertOnlyKeys(appearance, ['label', 'description', 'fixed_appearance']);
  const label = requiredString(appearance, 'label', { maxLength: 500 });
  const description = optionalNullableString(appearance, 'description', { maxLength: 5000 }) ?? '';
  const fixedAppearance = validateFixedAppearance(
    requiredObject(appearance, 'fixed_appearance'),
    'appearance.fixed_appearance'
  );
  return { label, description, fixedAppearance };
}

export function createCharacter(db: DatabaseSync, rawBody: unknown): CharacterResponse {
  const body = expectObject(rawBody);
  assertOnlyKeys(body, [
    'name',
    'personality',
    'story',
    'worldview',
    'relationships',
    'appearance'
  ]);
  const name = requiredString(body, 'name', { maxLength: 500 });
  const personality = requiredString(body, 'personality', { maxLength: 20000 });
  const story = requiredString(body, 'story', { maxLength: 50000 });
  const worldview = requiredString(body, 'worldview', { maxLength: 20000 });
  const relationships = validateRelationships(body.relationships);
  validateRelationshipTargets(db, relationships);
  const appearance = validateAppearanceInput(body.appearance);

  return inTransaction(db, () => {
    const characterId = newId();
    const variantId = newId();
    const createdAt = nowIso();
    db.prepare(
      `INSERT INTO characters (
        id, name, personality, story, worldview, relationships_json,
        default_appearance_variant_id, default_costume_version_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      characterId,
      name,
      personality,
      story,
      worldview,
      jsonColumn(relationships),
      variantId,
      null,
      createdAt,
      createdAt
    );
    db.prepare(
      `INSERT INTO appearance_variants (
        id, character_id, version_number, label, description, fixed_appearance_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(
      variantId,
      characterId,
      1,
      appearance.label,
      appearance.description,
      jsonColumn(appearance.fixedAppearance),
      createdAt
    );
    return characterFromRow(db, getCharacterRow(db, characterId));
  });
}

export function getCharacter(db: DatabaseSync, characterId: string): CharacterResponse {
  return characterFromRow(db, getCharacterRow(db, characterId));
}

export function listCharacters(db: DatabaseSync, params: URLSearchParams): CharacterListResponse {
  const { limit, offset } = parseListQuery(params);
  const totalRow = db.prepare('SELECT COUNT(*) AS count FROM characters').get() as unknown as {
    count: number;
  };
  const rows = db
    .prepare('SELECT * FROM characters ORDER BY created_at, rowid LIMIT ? OFFSET ?')
    .all(limit, offset) as unknown as CharacterRow[];
  return {
    items: rows.map((row) => characterFromRow(db, row)),
    total: totalRow.count,
    limit,
    offset
  };
}

export function updateCharacter(
  db: DatabaseSync,
  characterId: string,
  rawBody: unknown
): CharacterResponse {
  const existing = getCharacterRow(db, characterId);
  const body = expectObject(rawBody);
  const immutableFields: Record<string, string> = {
    fixed_appearance: 'Fixed appearance is immutable; create a new appearance variant instead',
    appearance: 'Fixed appearance is immutable; create a new appearance variant instead',
    appearance_variants: 'Appearance variants are immutable; create a new appearance variant instead',
    default_appearance_variant_id:
      'The default appearance variant is the immutable baseline v1; select another variant on an instance instead'
  };
  assertOnlyKeys(
    body,
    ['name', 'personality', 'story', 'worldview', 'relationships', 'default_costume_version_id'],
    { immutableFields }
  );
  if (Object.keys(body).length === 0) {
    throw validationError([validationDetail('body', 'required', 'At least one updatable field is required')]);
  }

  const updates: string[] = [];
  const values: Array<string | null> = [];
  if (body.name !== undefined) {
    updates.push('name = ?');
    values.push(requiredString(body, 'name', { maxLength: 500 }));
  }
  if (body.personality !== undefined) {
    updates.push('personality = ?');
    values.push(requiredString(body, 'personality', { maxLength: 20000 }));
  }
  if (body.story !== undefined) {
    updates.push('story = ?');
    values.push(requiredString(body, 'story', { maxLength: 50000 }));
  }
  if (body.worldview !== undefined) {
    updates.push('worldview = ?');
    values.push(requiredString(body, 'worldview', { maxLength: 20000 }));
  }
  if (body.relationships !== undefined) {
    const relationships = validateRelationships(body.relationships);
    validateRelationshipTargets(db, relationships);
    updates.push('relationships_json = ?');
    values.push(jsonColumn(relationships));
  }
  const costumeVersionId = optionalNullableUuid(body, 'default_costume_version_id');
  if (costumeVersionId !== undefined) {
    if (costumeVersionId !== null) {
      const versionRow = db
        .prepare(
          `SELECT cv.id, c.character_id AS costume_character_id
           FROM costume_versions cv JOIN costumes c ON c.id = cv.costume_id
           WHERE cv.id = ?`
        )
        .get(costumeVersionId) as unknown as
        | { id: string; costume_character_id: string | null }
        | undefined;
      if (!versionRow) {
        invalidField('default_costume_version_id', 'Costume version does not exist', 'invalid_reference');
      }
      if (versionRow.costume_character_id !== null && versionRow.costume_character_id !== characterId) {
        invalidField(
          'default_costume_version_id',
          'Costume version belongs to a different character',
          'invalid_reference'
        );
      }
    }
    updates.push('default_costume_version_id = ?');
    values.push(costumeVersionId);
  }

  updates.push('updated_at = ?');
  values.push(nowIso());
  db.prepare(`UPDATE characters SET ${updates.join(', ')} WHERE id = ?`).run(
    ...values,
    existing.id
  );
  return getCharacter(db, characterId);
}

export function createAppearanceVariant(
  db: DatabaseSync,
  characterId: string,
  rawBody: unknown
): AppearanceVariantResponse {
  getCharacterRow(db, characterId);
  const body = expectObject(rawBody);
  assertOnlyKeys(body, ['label', 'description', 'fixed_appearance']);
  const label = requiredString(body, 'label', { maxLength: 500 });
  const description = optionalNullableString(body, 'description', { maxLength: 5000 }) ?? '';
  const fixedAppearance = validateFixedAppearance(
    requiredObject(body, 'fixed_appearance'),
    'fixed_appearance'
  );

  return inTransaction(db, () => {
    const nextRow = db
      .prepare(
        'SELECT COALESCE(MAX(version_number), 0) + 1 AS next_version FROM appearance_variants WHERE character_id = ?'
      )
      .get(characterId) as unknown as { next_version: number };
    const variantId = newId();
    const createdAt = nowIso();
    db.prepare(
      `INSERT INTO appearance_variants (
        id, character_id, version_number, label, description, fixed_appearance_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(
      variantId,
      characterId,
      nextRow.next_version,
      label,
      description,
      jsonColumn(fixedAppearance),
      createdAt
    );
    const record = findAppearanceVariant(db, variantId);
    if (!record) throw new Error('Failed to load created appearance variant');
    return variantFromRecord(record);
  });
}

export function getAppearanceVariant(
  db: DatabaseSync,
  variantId: string
): AppearanceVariantResponse {
  const record = findAppearanceVariant(db, variantId);
  if (!record) throw notFoundError('appearance_variant', variantId);
  return variantFromRecord(record);
}

export function listAppearanceVariants(
  db: DatabaseSync,
  characterId: string,
  params: URLSearchParams
): AppearanceVariantListResponse {
  getCharacterRow(db, characterId);
  const { limit, offset } = parseListQuery(params);
  const totalRow = db
    .prepare('SELECT COUNT(*) AS count FROM appearance_variants WHERE character_id = ?')
    .get(characterId) as unknown as { count: number };
  const rows = db
    .prepare(
      'SELECT * FROM appearance_variants WHERE character_id = ? ORDER BY version_number, rowid LIMIT ? OFFSET ?'
    )
    .all(characterId, limit, offset) as unknown as AppearanceVariantRecord[];
  return {
    items: rows.map(variantFromRecord),
    total: totalRow.count,
    limit,
    offset
  };
}
