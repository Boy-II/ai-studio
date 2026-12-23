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
import { isPlainObject } from '../mapping.ts';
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
  type JsonObject,
  type Relationship
} from '../validation.ts';

interface CharacterRow {
  id: string;
  name: string;
  aliases: string[];
  metadata: unknown;
  default_costume_version_id: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface CharacterVersionRow {
  id: string;
  character_id: string;
  version_no: number;
  asset_version_id: string | null;
  personality: string;
  story: string;
  worldview: string;
  created_at: Date | string;
}

interface RawRelationshipRow {
  id: string;
  character_id: string;
  character_version_id: string;
  related_character_id: string | null;
  related_name: string;
  relationship_type: string;
  description: string;
  created_at: Date | string;
}

interface AppearanceVariantRow {
  id: string;
  character_id: string;
  version_no: number;
  asset_version_id: string | null;
  name: string;
  description: string;
  attributes: unknown;
  is_default: boolean;
  source_snapshot_id: string | null;
  created_at: Date | string;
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

function variantFromRow(row: AppearanceVariantRow): AppearanceVariantResponse {
  if (!isPlainObject(row.attributes)) {
    throw new Error(`appearance_variant ${row.id} attributes must be a JSON object`);
  }
  return {
    id: row.id,
    character_id: row.character_id,
    version_number: row.version_no,
    is_default: row.is_default === true,
    label: row.name,
    description: row.description,
    fixed_appearance: row.attributes as Record<string, string>,
    created_at: toIsoTimestamp(row.created_at)
  };
}

async function findCharacterRow(db: Queryable, characterId: string): Promise<CharacterRow | undefined> {
  return queryOne<CharacterRow>(db, 'SELECT * FROM characters WHERE id = $1::uuid', [characterId]);
}

async function requireCharacterRow(db: Queryable, characterId: string): Promise<CharacterRow> {
  const row = await findCharacterRow(db, characterId);
  if (!row) throw notFoundError('character', characterId);
  return row;
}

async function latestCharacterVersion(
  db: Queryable,
  characterId: string
): Promise<CharacterVersionRow | undefined> {
  return queryOne<CharacterVersionRow>(
    db,
    'SELECT * FROM character_versions WHERE character_id = $1::uuid ORDER BY version_no DESC LIMIT 1',
    [characterId]
  );
}

async function rawRelationshipsForVersion(
  db: Queryable,
  versionId: string
): Promise<RawRelationshipRow[]> {
  return queryRows<RawRelationshipRow>(
    db,
    'SELECT * FROM character_relationships WHERE character_version_id = $1::uuid ORDER BY created_at, id',
    [versionId]
  );
}

function relationshipFromRow(row: RawRelationshipRow): Relationship {
  return {
    related_character_id: row.related_character_id,
    related_character_name: row.related_name,
    relationship: row.relationship_type
  };
}

async function listVariantsForCharacter(
  db: Queryable,
  characterId: string
): Promise<AppearanceVariantResponse[]> {
  const rows = await queryRows<AppearanceVariantRow>(
    db,
    'SELECT * FROM appearance_variants WHERE character_id = $1::uuid ORDER BY version_no, id',
    [characterId]
  );
  return rows.map(variantFromRow);
}

async function characterFromRow(db: Queryable, row: CharacterRow): Promise<CharacterResponse> {
  const version = await latestCharacterVersion(db, row.id);
  if (!version) {
    throw new Error(`character ${row.id} has no immutable character_version row`);
  }
  const rawRelationships = await rawRelationshipsForVersion(db, version.id);
  const variants = await listVariantsForCharacter(db, row.id);
  const defaultVariant = variants.find((variant) => variant.is_default) ?? null;
  return {
    id: row.id,
    name: row.name,
    personality: version.personality,
    story: version.story,
    worldview: version.worldview,
    relationships: rawRelationships.map(relationshipFromRow),
    default_appearance_variant_id: defaultVariant ? defaultVariant.id : null,
    default_costume_version_id: row.default_costume_version_id,
    created_at: toIsoTimestamp(row.created_at),
    updated_at: toIsoTimestamp(row.updated_at),
    appearance_variants: variants
  };
}

async function validateRelationshipTargets(
  db: Queryable,
  relationships: Relationship[]
): Promise<void> {
  for (let index = 0; index < relationships.length; index += 1) {
    const relationship = relationships[index] as Relationship;
    if (relationship.related_character_id === null) continue;
    const exists = await queryOne<{ ok: number }>(
      db,
      'SELECT 1 AS ok FROM characters WHERE id = $1::uuid',
      [relationship.related_character_id]
    );
    if (!exists) {
      invalidField(
        `relationships[${index}].related_character_id`,
        'Referenced character does not exist',
        'invalid_reference'
      );
    }
  }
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

async function insertCharacterAssetVersion(
  db: Queryable,
  characterId: string,
  versionNo: number,
  label: string,
  payload: JsonObject
): Promise<string> {
  const row = await queryOne<{ id: string }>(
    db,
    `INSERT INTO asset_versions (asset_type, asset_id, version_no, label, payload)
     VALUES ('character', $1::uuid, $2, $3, $4::jsonb)
     RETURNING id`,
    [characterId, versionNo, label, JSON.stringify(payload)]
  );
  if (!row) throw new Error('Failed to create character asset version');
  return row.id;
}

async function insertAppearanceAssetVersion(
  db: Queryable,
  characterId: string,
  versionNo: number,
  label: string,
  name: string,
  description: string,
  fixedAppearance: Record<string, string>,
  isDefault: boolean
): Promise<string> {
  const payload: JsonObject = {
    character_id: characterId,
    name,
    description,
    attributes: fixedAppearance,
    is_default: isDefault
  };
  const row = await queryOne<{ id: string }>(
    db,
    `INSERT INTO asset_versions (asset_type, asset_id, version_no, label, payload)
     VALUES ('appearance_variant', $1::uuid, $2, $3, $4::jsonb)
     RETURNING id`,
    [characterId, versionNo, label, JSON.stringify(payload)]
  );
  if (!row) throw new Error('Failed to create appearance_variant asset version');
  return row.id;
}

export async function createCharacter(pool: Pool, rawBody: unknown): Promise<CharacterResponse> {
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
  await validateRelationshipTargets(pool, relationships);
  const appearance = validateAppearanceInput(body.appearance);

  return withTransaction(pool, async (client) => {
    const character = await queryOne<CharacterRow>(
      client,
      "INSERT INTO characters (name, metadata) VALUES ($1, '{}'::jsonb) RETURNING *",
      [name]
    );
    if (!character) throw new Error('Failed to insert character');

    const characterAssetVersionId = await insertCharacterAssetVersion(
      client,
      character.id,
      1,
      `${name} v1`,
      { character_id: character.id, name, personality, story, worldview }
    );
    const version = await queryOne<CharacterVersionRow>(
      client,
      `INSERT INTO character_versions (
         character_id, version_no, asset_version_id, personality, story, worldview
       ) VALUES ($1::uuid, 1, $2::uuid, $3, $4, $5)
       RETURNING *`,
      [character.id, characterAssetVersionId, personality, story, worldview]
    );
    if (!version) throw new Error('Failed to insert character version v1');

    for (const relationship of relationships) {
      await client.query(
        `INSERT INTO character_relationships (
           character_id, character_version_id, related_character_id,
           related_name, relationship_type, description
         ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, '')`,
        [
          character.id,
          version.id,
          relationship.related_character_id,
          relationship.related_character_name,
          relationship.relationship
        ]
      );
    }

    const appearanceAssetVersionId = await insertAppearanceAssetVersion(
      client,
      character.id,
      1,
      `${name} 外觀：${appearance.label} v1`,
      appearance.label,
      appearance.description,
      appearance.fixedAppearance,
      true
    );
    await queryOne(
      client,
      `INSERT INTO appearance_variants (
         character_id, version_no, asset_version_id, name, description,
         attributes, is_default, source_snapshot_id
       ) VALUES ($1::uuid, 1, $2::uuid, $3, $4, $5::jsonb, true, NULL)
       RETURNING id`,
      [
        character.id,
        appearanceAssetVersionId,
        appearance.label,
        appearance.description,
        JSON.stringify(appearance.fixedAppearance)
      ]
    );

    return characterFromRow(client, await requireCharacterRow(client, character.id));
  });
}

export async function getCharacter(pool: Pool, characterId: string): Promise<CharacterResponse> {
  return characterFromRow(pool, await requireCharacterRow(pool, characterId));
}

export async function listCharacters(
  pool: Pool,
  params: URLSearchParams
): Promise<CharacterListResponse> {
  const { limit, offset } = parseListQuery(params);
  const totalRow = await queryOne<{ count: number }>(pool, 'SELECT COUNT(*)::int AS count FROM characters');
  const rows = await queryRows<CharacterRow>(
    pool,
    'SELECT * FROM characters ORDER BY created_at, id LIMIT $1 OFFSET $2',
    [limit, offset]
  );
  const items: CharacterResponse[] = [];
  for (const row of rows) {
    items.push(await characterFromRow(pool, row));
  }
  return {
    items,
    total: countFromRow(totalRow),
    limit,
    offset
  };
}

async function validateCostumeVersionForCharacterUpdate(
  db: Queryable,
  costumeVersionId: string,
  characterId: string
): Promise<void> {
  const version = await queryOne<{
    id: string;
    costume_id: string;
  }>(
    db,
    'SELECT id, costume_id FROM costume_versions WHERE id = $1::uuid',
    [costumeVersionId]
  );
  if (!version) {
    invalidField('default_costume_version_id', 'Costume version does not exist', 'invalid_reference');
  }
  const links = await queryRows<{ character_id: string }>(
    db,
    'SELECT character_id FROM character_costumes WHERE costume_id = $1::uuid',
    [version.costume_id]
  );
  if (links.length > 0 && !links.some((link) => link.character_id === characterId)) {
    invalidField(
      'default_costume_version_id',
      'Costume version belongs to a different character',
      'invalid_reference'
    );
  }
}

export async function updateCharacter(
  pool: Pool,
  characterId: string,
  rawBody: unknown
): Promise<CharacterResponse> {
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

  const name = body.name !== undefined ? requiredString(body, 'name', { maxLength: 500 }) : undefined;
  const personality =
    body.personality !== undefined
      ? requiredString(body, 'personality', { maxLength: 20000 })
      : undefined;
  const story =
    body.story !== undefined ? requiredString(body, 'story', { maxLength: 50000 }) : undefined;
  const worldview =
    body.worldview !== undefined
      ? requiredString(body, 'worldview', { maxLength: 20000 })
      : undefined;
  const relationships =
    body.relationships !== undefined ? validateRelationships(body.relationships) : undefined;
  const costumeVersionId = optionalNullableUuid(body, 'default_costume_version_id');
  if (relationships !== undefined) {
    await validateRelationshipTargets(pool, relationships);
  }

  return withTransaction(pool, async (client) => {
    const existing = await queryOne<CharacterRow>(
      client,
      'SELECT * FROM characters WHERE id = $1::uuid FOR UPDATE',
      [characterId]
    );
    if (!existing) throw notFoundError('character', characterId);

    const currentVersion = await latestCharacterVersion(client, characterId);
    if (!currentVersion) {
      throw new Error(`character ${characterId} has no immutable character_version row`);
    }

    if (costumeVersionId !== undefined && costumeVersionId !== null) {
      await validateCostumeVersionForCharacterUpdate(client, costumeVersionId, characterId);
    }

    if (name !== undefined) {
      await client.query('UPDATE characters SET name = $1 WHERE id = $2::uuid', [
        name,
        characterId
      ]);
    }

    if (costumeVersionId !== undefined) {
      await client.query(
        'UPDATE characters SET default_costume_version_id = $1::uuid WHERE id = $2::uuid',
        [costumeVersionId, characterId]
      );
    }

    const needsNewVersion =
      personality !== undefined ||
      story !== undefined ||
      worldview !== undefined ||
      relationships !== undefined;
    if (needsNewVersion) {
      const nextPersonality = personality ?? currentVersion.personality;
      const nextStory = story ?? currentVersion.story;
      const nextWorldview = worldview ?? currentVersion.worldview;
      const added = await queryOne<{ id: string }>(
        client,
        'SELECT ais_add_character_version($1::uuid, $2, $3, $4, NULL) AS id',
        [characterId, nextPersonality, nextStory, nextWorldview]
      );
      if (!added) throw new Error('Failed to add immutable character version');
      const newVersion = await queryOne<CharacterVersionRow>(
        client,
        'SELECT * FROM character_versions WHERE id = $1::uuid',
        [added.id]
      );
      if (!newVersion) throw new Error('Failed to load immutable character version');

      if (relationships !== undefined) {
        for (const relationship of relationships) {
          await client.query(
            `INSERT INTO character_relationships (
               character_id, character_version_id, related_character_id,
               related_name, relationship_type, description
             ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, '')`,
            [
              characterId,
              newVersion.id,
              relationship.related_character_id,
              relationship.related_character_name,
              relationship.relationship
            ]
          );
        }
      } else {
        const existingRelationships = await rawRelationshipsForVersion(client, currentVersion.id);
        for (const relationship of existingRelationships) {
          await client.query(
            `INSERT INTO character_relationships (
               character_id, character_version_id, related_character_id,
               related_name, relationship_type, description
             ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6)`,
            [
              characterId,
              newVersion.id,
              relationship.related_character_id,
              relationship.related_name,
              relationship.relationship_type,
              relationship.description
            ]
          );
        }
      }
    }

    await client.query('UPDATE characters SET updated_at = now() WHERE id = $1::uuid', [characterId]);
    return characterFromRow(client, await requireCharacterRow(client, characterId));
  });
}

export async function createAppearanceVariant(
  pool: Pool,
  characterId: string,
  rawBody: unknown
): Promise<AppearanceVariantResponse> {
  const body = expectObject(rawBody);
  assertOnlyKeys(body, ['label', 'description', 'fixed_appearance']);
  const label = requiredString(body, 'label', { maxLength: 500 });
  const description = optionalNullableString(body, 'description', { maxLength: 5000 }) ?? '';
  const fixedAppearance = validateFixedAppearance(
    requiredObject(body, 'fixed_appearance'),
    'fixed_appearance'
  );

  return withTransaction(pool, async (client) => {
    const character = await queryOne<CharacterRow>(
      client,
      'SELECT * FROM characters WHERE id = $1::uuid FOR UPDATE',
      [characterId]
    );
    if (!character) throw notFoundError('character', characterId);
    const next = await queryOne<{ next_version: number }>(
      client,
      'SELECT COALESCE(MAX(version_no), 0) + 1 AS next_version FROM appearance_variants WHERE character_id = $1::uuid',
      [characterId]
    );
    const versionNo = Number(next?.next_version ?? 1);
    const assetVersionId = await insertAppearanceAssetVersion(
      client,
      characterId,
      versionNo,
      `${character.name} 外觀：${label} v${versionNo}`,
      label,
      description,
      fixedAppearance,
      false
    );
    const row = await queryOne<AppearanceVariantRow>(
      client,
      `INSERT INTO appearance_variants (
         character_id, version_no, asset_version_id, name, description,
         attributes, is_default, source_snapshot_id
       ) VALUES ($1::uuid, $2, $3::uuid, $4, $5, $6::jsonb, false, NULL)
       RETURNING *`,
      [
        characterId,
        versionNo,
        assetVersionId,
        label,
        description,
        JSON.stringify(fixedAppearance)
      ]
    );
    if (!row) throw new Error('Failed to load created appearance variant');
    return variantFromRow(row);
  });
}

export async function getAppearanceVariant(
  pool: Pool,
  variantId: string
): Promise<AppearanceVariantResponse> {
  const row = await queryOne<AppearanceVariantRow>(
    pool,
    'SELECT * FROM appearance_variants WHERE id = $1::uuid',
    [variantId]
  );
  if (!row) throw notFoundError('appearance_variant', variantId);
  return variantFromRow(row);
}

export async function listAppearanceVariants(
  pool: Pool,
  characterId: string,
  params: URLSearchParams
): Promise<AppearanceVariantListResponse> {
  await requireCharacterRow(pool, characterId);
  const { limit, offset } = parseListQuery(params);
  const totalRow = await queryOne<{ count: number }>(
    pool,
    'SELECT COUNT(*)::int AS count FROM appearance_variants WHERE character_id = $1::uuid',
    [characterId]
  );
  const rows = await queryRows<AppearanceVariantRow>(
    pool,
    'SELECT * FROM appearance_variants WHERE character_id = $1::uuid ORDER BY version_no, id LIMIT $2 OFFSET $3',
    [characterId, limit, offset]
  );
  return {
    items: rows.map(variantFromRow),
    total: countFromRow(totalRow),
    limit,
    offset
  };
}
