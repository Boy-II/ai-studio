-- ============================================================================
-- 0006_scenes_instances.down.sql  (DRAFT r2 FOR REVIEW — DO NOT APPLY)
-- Reverses only the additive 0006 objects/columns from b5f70f1 baseline.
-- Transactional DDL; apply with psql -1 / migrate.sh down.
-- Any non-disposable or database with new data must be pg_dump backed up first;
-- this batch only ever runs on an isolated disposable cluster.
-- ============================================================================

-- Remove guards on A-group character tables first.
DROP TRIGGER IF EXISTS trg_character_costumes_guard_links ON character_costumes;
DROP TRIGGER IF EXISTS trg_characters_default_costume_validate ON characters;

-- New B tables (their own triggers/indexes drop with the tables).
DROP TABLE IF EXISTS scene_instances;
DROP TABLE IF EXISTS scenes;

-- Remove additive columns from A tables (no backfill was performed).
DROP INDEX IF EXISTS idx_characters_default_costume_version;
ALTER TABLE characters
  DROP COLUMN IF EXISTS default_costume_version_id;

ALTER TABLE source_snapshots
  DROP CONSTRAINT IF EXISTS source_snapshots_captured_source_object;
ALTER TABLE source_snapshots
  DROP COLUMN IF EXISTS captured_source;
ALTER TABLE sources
  DROP COLUMN IF EXISTS source_reference;

-- Remove trigger functions and helpers added by 0006.
DROP FUNCTION IF EXISTS ais_guard_character_costume_links();
DROP FUNCTION IF EXISTS ais_guard_costume_references_for_links(uuid, uuid[]);
DROP FUNCTION IF EXISTS ais_validate_character_default_costume_refs();
DROP FUNCTION IF EXISTS ais_validate_scene_instance_refs();
DROP FUNCTION IF EXISTS ais_assert_costume_version_usable_by_character(uuid, uuid, text);
DROP FUNCTION IF EXISTS ais_assert_appearance_variant_for_character(uuid, uuid, text);
