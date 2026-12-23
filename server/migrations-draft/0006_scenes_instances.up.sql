-- ============================================================================
-- 0006_scenes_instances.up.sql  (DRAFT r2 FOR REVIEW — DO NOT APPLY)
-- Baseline: p0/data b5f70f1 migrations 0000-0005 (unchanged).
-- Transactional DDL only; no CONCURRENTLY. Apply with psql -1 / migrate.sh.
--
-- Scope:
--   * editable scenes and scene_instances with stable UUID primary keys
--   * characters.default_costume_version_id nullable FK + validation trigger
--   * frozen source snapshot values (nullable; no backfill of A fixtures)
--   * cross-character guards for variants, costumes (M:N character_costumes),
--     default costumes and unlinking/relinking under concurrency
--   * scene instances retain only mutable API fields on UPDATE; recipe
--     tables are untouched (no recipe relation in this migration)
-- ============================================================================

-- ---------------------------------------------------------------------------
-- Source frozen values and source reference
-- Existing rows remain NULL (explicitly no backfill).
-- ---------------------------------------------------------------------------
ALTER TABLE sources
  ADD COLUMN source_reference text;

COMMENT ON COLUMN sources.source_reference IS
  'Optional B API source_reference; NULL for A-group fixtures/legacy rows (no backfill).';

ALTER TABLE source_snapshots
  ADD COLUMN captured_source jsonb;

ALTER TABLE source_snapshots
  ADD CONSTRAINT source_snapshots_captured_source_object
  CHECK (captured_source IS NULL OR jsonb_typeof(captured_source) = 'object');

COMMENT ON COLUMN source_snapshots.captured_source IS
  'Frozen captured_source JSON object from capture time. NULL only for A-group fixture/legacy snapshots; never reconstructed from mutable sources and never backfilled. New B snapshots after 0006 must write a complete non-NULL frozen object.';

-- ---------------------------------------------------------------------------
-- Editable scenes and scene instances (no recipe relation in P0 B)
-- ---------------------------------------------------------------------------
CREATE TABLE scenes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TRIGGER trg_scenes_touch_updated_at
  BEFORE UPDATE ON scenes
  FOR EACH ROW EXECUTE FUNCTION ais_touch_updated_at();

CREATE TABLE scene_instances (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scene_id uuid NOT NULL REFERENCES scenes(id) ON DELETE CASCADE,
  character_id uuid NOT NULL REFERENCES characters(id) ON DELETE RESTRICT,
  appearance_variant_id uuid NOT NULL REFERENCES appearance_variants(id) ON DELETE RESTRICT,
  costume_version_id uuid REFERENCES costume_versions(id) ON DELETE RESTRICT,
  action text NOT NULL DEFAULT '',
  position text NOT NULL DEFAULT '',
  panel text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_scene_instances_scene_created
  ON scene_instances (scene_id, created_at, id);
CREATE INDEX idx_scene_instances_character
  ON scene_instances (character_id);
CREATE INDEX idx_scene_instances_variant
  ON scene_instances (appearance_variant_id);
CREATE INDEX idx_scene_instances_costume_version
  ON scene_instances (costume_version_id);

CREATE TRIGGER trg_scene_instances_touch_updated_at
  BEFORE UPDATE ON scene_instances
  FOR EACH ROW EXECUTE FUNCTION ais_touch_updated_at();

-- ---------------------------------------------------------------------------
-- Character default costume association
-- Replaces the former draft character_default_costumes table; existing
-- metadata values are NOT backfilled (column stays NULL for legacy rows).
-- ---------------------------------------------------------------------------
ALTER TABLE characters
  ADD COLUMN default_costume_version_id uuid
    REFERENCES costume_versions(id) ON DELETE RESTRICT;

CREATE INDEX idx_characters_default_costume_version
  ON characters (default_costume_version_id);

COMMENT ON COLUMN characters.default_costume_version_id IS
  'Optional per-character default costume version; NULL for existing/legacy rows (no backfill). Validated against costume_version -> costume -> character_costumes M:N when inserted or changed.';

-- ---------------------------------------------------------------------------
-- Validation helpers and triggers
-- ---------------------------------------------------------------------------

-- Validate an immutable appearance variant belongs to the instance/default character.
CREATE OR REPLACE FUNCTION ais_assert_appearance_variant_for_character(
  p_variant_id uuid,
  p_character_id uuid,
  p_field text
)
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  v_character_id uuid;
BEGIN
  SELECT av.character_id INTO v_character_id
  FROM appearance_variants av
  WHERE av.id = p_variant_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION '% references missing appearance_variant %', p_field, p_variant_id
      USING ERRCODE = '23503';
  END IF;

  IF v_character_id <> p_character_id THEN
    RAISE EXCEPTION '% appearance_variant % belongs to character %, not %',
      p_field, p_variant_id, v_character_id, p_character_id
      USING ERRCODE = '23514';
  END IF;
END;
$$;

-- Validate a costume version is usable by a character:
--   costume_version -> costume -> character_costumes (M:N).
-- If the costume has any character_costumes links, the character must be one
-- of them. If it has zero links, it is global/shared and usable by any character.
-- Locks the costumes row FOR UPDATE before reading character_costumes so
-- concurrent character_costumes changes and instance/default writes serialize.
CREATE OR REPLACE FUNCTION ais_assert_costume_version_usable_by_character(
  p_costume_version_id uuid,
  p_character_id uuid,
  p_field text
)
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  v_costume_id uuid;
  v_has_links boolean;
  v_is_linked boolean;
BEGIN
  SELECT cv.costume_id INTO v_costume_id
  FROM costume_versions cv
  WHERE cv.id = p_costume_version_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION '% references missing costume_version %', p_field, p_costume_version_id
      USING ERRCODE = '23503';
  END IF;

  PERFORM 1
  FROM costumes c
  WHERE c.id = v_costume_id
  FOR UPDATE;

  SELECT EXISTS (
    SELECT 1
    FROM character_costumes cc
    WHERE cc.costume_id = v_costume_id
  ) INTO v_has_links;

  IF v_has_links THEN
    SELECT EXISTS (
      SELECT 1
      FROM character_costumes cc
      WHERE cc.costume_id = v_costume_id
        AND cc.character_id = p_character_id
    ) INTO v_is_linked;

    IF NOT v_is_linked THEN
      RAISE EXCEPTION '% costume_version % belongs to costume % which is not associated with character %',
        p_field, p_costume_version_id, v_costume_id, p_character_id
        USING ERRCODE = '23514';
    END IF;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION ais_validate_scene_instance_refs()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.scene_id IS DISTINCT FROM OLD.scene_id
       OR NEW.character_id IS DISTINCT FROM OLD.character_id
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'scene_instances id, scene_id, character_id and created_at are immutable; only appearance_variant_id, costume_version_id, action, position and panel may change (updated_at is managed by service/trigger)'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM characters c WHERE c.id = NEW.character_id
  ) THEN
    RAISE EXCEPTION 'scene_instances references missing character %', NEW.character_id
      USING ERRCODE = '23503';
  END IF;

  PERFORM ais_assert_appearance_variant_for_character(
    NEW.appearance_variant_id,
    NEW.character_id,
    'scene_instances.appearance_variant_id'
  );

  IF NEW.costume_version_id IS NOT NULL THEN
    PERFORM ais_assert_costume_version_usable_by_character(
      NEW.costume_version_id,
      NEW.character_id,
      'scene_instances.costume_version_id'
    );
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_scene_instances_validate_refs
  BEFORE INSERT OR UPDATE ON scene_instances
  FOR EACH ROW EXECUTE FUNCTION ais_validate_scene_instance_refs();

CREATE OR REPLACE FUNCTION ais_validate_character_default_costume_refs()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.default_costume_version_id IS NULL THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE'
     AND NEW.default_costume_version_id IS NOT DISTINCT FROM OLD.default_costume_version_id THEN
    RETURN NEW;
  END IF;

  PERFORM ais_assert_costume_version_usable_by_character(
    NEW.default_costume_version_id,
    NEW.id,
    'characters.default_costume_version_id'
  );

  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_characters_default_costume_validate
  BEFORE INSERT OR UPDATE ON characters
  FOR EACH ROW EXECUTE FUNCTION ais_validate_character_default_costume_refs();

-- Guard character_costumes mutations so existing scene_instances and
-- characters.default_costume_version_id references never become invalid silently.
-- Allowed set = post-mutation linked characters for that costume. An empty
-- linked set means the costume is global/shared and permits every character.
-- The costumes row is locked FOR UPDATE BEFORE any character_costumes read or
-- allowed-set computation; UPDATE moving costumes locks both rows sorted by id.
CREATE OR REPLACE FUNCTION ais_guard_costume_references_for_links(
  p_costume_id uuid,
  p_allowed_character_ids uuid[]
)
RETURNS void
LANGUAGE plpgsql
AS $$
BEGIN
  IF p_costume_id IS NULL THEN
    RETURN;
  END IF;

  PERFORM 1
  FROM costumes c
  WHERE c.id = p_costume_id
  FOR UPDATE;

  IF p_allowed_character_ids IS NULL
     OR coalesce(array_length(p_allowed_character_ids, 1), 0) = 0 THEN
    -- No character_costumes links => global/shared costume: every character remains allowed.
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM (
      SELECT si.character_id AS character_id
      FROM scene_instances si
      JOIN costume_versions cv ON cv.id = si.costume_version_id
      WHERE cv.costume_id = p_costume_id
      UNION
      SELECT c.id AS character_id
      FROM characters c
      JOIN costume_versions cv ON cv.id = c.default_costume_version_id
      WHERE cv.costume_id = p_costume_id
    ) refs
    WHERE NOT (refs.character_id = ANY (p_allowed_character_ids))
  ) THEN
    RAISE EXCEPTION 'character_costumes change for costume % would invalidate existing scene_instances or characters.default_costume_version_id references',
      p_costume_id
      USING ERRCODE = '23514';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION ais_guard_character_costume_links()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_allowed uuid[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- Lock before reading character_costumes or computing allowed set.
    PERFORM 1
    FROM costumes c
    WHERE c.id = NEW.costume_id
    FOR UPDATE;

    SELECT coalesce(array_agg(cc.character_id), ARRAY[]::uuid[])
      INTO v_allowed
    FROM (
      SELECT existing.character_id
      FROM character_costumes existing
      WHERE existing.costume_id = NEW.costume_id
      UNION
      SELECT NEW.character_id
    ) cc;

    PERFORM ais_guard_costume_references_for_links(NEW.costume_id, v_allowed);
    RETURN NEW;

  ELSIF TG_OP = 'DELETE' THEN
    -- Lock before reading character_costumes or computing allowed set.
    PERFORM 1
    FROM costumes c
    WHERE c.id = OLD.costume_id
    FOR UPDATE;

    SELECT coalesce(array_agg(cc.character_id), ARRAY[]::uuid[])
      INTO v_allowed
    FROM character_costumes cc
    WHERE cc.costume_id = OLD.costume_id
      AND cc.character_id <> OLD.character_id;

    PERFORM ais_guard_costume_references_for_links(OLD.costume_id, v_allowed);
    RETURN OLD;

  ELSIF TG_OP = 'UPDATE' THEN
    IF OLD.costume_id = NEW.costume_id THEN
      -- Lock before reading character_costumes or computing allowed set.
      PERFORM 1
      FROM costumes c
      WHERE c.id = NEW.costume_id
      FOR UPDATE;

      SELECT coalesce(array_agg(cc.character_id), ARRAY[]::uuid[])
        INTO v_allowed
      FROM (
        SELECT existing.character_id
        FROM character_costumes existing
        WHERE existing.costume_id = NEW.costume_id
          AND existing.character_id <> OLD.character_id
        UNION
        SELECT NEW.character_id
      ) cc;

      PERFORM ais_guard_costume_references_for_links(NEW.costume_id, v_allowed);
      RETURN NEW;
    ELSE
      -- Lock both costume rows in deterministic order BEFORE any character_costumes read.
      PERFORM 1
      FROM costumes c
      WHERE c.id IN (OLD.costume_id, NEW.costume_id)
      ORDER BY c.id
      FOR UPDATE;

      SELECT coalesce(array_agg(cc.character_id), ARRAY[]::uuid[])
        INTO v_allowed
      FROM character_costumes cc
      WHERE cc.costume_id = OLD.costume_id
        AND cc.character_id <> OLD.character_id;

      PERFORM ais_guard_costume_references_for_links(OLD.costume_id, v_allowed);

      SELECT coalesce(array_agg(cc.character_id), ARRAY[]::uuid[])
        INTO v_allowed
      FROM (
        SELECT existing.character_id
        FROM character_costumes existing
        WHERE existing.costume_id = NEW.costume_id
        UNION
        SELECT NEW.character_id
      ) cc;

      PERFORM ais_guard_costume_references_for_links(NEW.costume_id, v_allowed);
      RETURN NEW;
    END IF;
  END IF;

  RETURN NULL;
END;
$$;

CREATE TRIGGER trg_character_costumes_guard_links
  BEFORE INSERT OR UPDATE OR DELETE ON character_costumes
  FOR EACH ROW EXECUTE FUNCTION ais_guard_character_costume_links();

COMMENT ON TABLE scenes IS
  'Editable B scene container; recipe tables are untouched and not linked in this migration.';
COMMENT ON TABLE scene_instances IS
  'Editable isolated scene instances with stable UUID ids; only appearance_variant_id, costume_version_id, action, position, panel may change (updated_at managed by trigger); cross-character constraints enforced on same-DB A tables.';
COMMENT ON FUNCTION ais_assert_appearance_variant_for_character(uuid, uuid, text) IS
  'Ensures the selected immutable appearance_variant.character_id matches the character.';
COMMENT ON FUNCTION ais_assert_costume_version_usable_by_character(uuid, uuid, text) IS
  'Ensures costume_version -> costume -> character_costumes M:N permits the character; locks costume row before reading links.';
COMMENT ON FUNCTION ais_guard_character_costume_links() IS
  'Blocks character_costumes INSERT/UPDATE/DELETE that would invalidate live scene_instances or characters.default_costume_version_id; 0 links = global, removing last link makes it global, adding first link to a referenced global costume is rejected; locks costumes row before reading links.';
