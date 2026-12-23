-- AI Studio P0 provisioning: exact least-privilege grants after migrations.
--
-- Order:
--   db/provisioning/roles.sql (superuser)
--   -> migrations 0000-0007 run as ai_studio_owner
--   -> (optional fixtures/seeds as ai_studio_owner)
--   -> db/provisioning/grants.sql (ai_studio_owner preferred, or superuser)
--
-- Idempotent: first revokes ALL privileges from ai_studio_app and ai_studio_approver on
-- every public table/view/matview/sequence/routine, then grants only the exact allowlist.
-- PUBLIC defaults on non-approval helper functions are intentionally left as created by the
-- migrations (SECURITY INVOKER); 0007 revoked approve/reject from PUBLIC, and those four
-- functions are granted only to ai_studio_approver.
--
-- Non-migration hardening (approved for least privilege, no migration files changed):
--   ais_asset_version_source_search_trigger() is SECURITY DEFINER with a fixed search_path.
--   This invoker-trigger otherwise queries model_rule_versions/layout_template_versions when
--   app inserts asset_version_sources (or calls ais_add_character_version with a snapshot),
--   which would force granting app SELECT on approval tables. As owner-owned SECURITY DEFINER
--   it maintains the search projection while app keeps 42501 on approval tables. The function
--   owner must be ai_studio_owner; rerunning this file is idempotent.
BEGIN;

ALTER FUNCTION public.ais_asset_version_source_search_trigger() OWNER TO ai_studio_owner;
ALTER FUNCTION public.ais_asset_version_source_search_trigger()
  SECURITY DEFINER
  SET search_path = pg_catalog, public;

-- ---------------------------------------------------------------------------
-- 1. Revoke all prior direct grants from app/approver on every public object.
-- ---------------------------------------------------------------------------
DO $revoke$
DECLARE
  r record;
  fn record;
BEGIN
  FOR r IN
    SELECT c.relname, c.relkind
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
    ORDER BY c.relkind, c.relname
  LOOP
    IF r.relkind = 'S' THEN
      EXECUTE format('REVOKE ALL PRIVILEGES ON SEQUENCE public.%I FROM ai_studio_app, ai_studio_approver', r.relname);
    ELSE
      EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE public.%I FROM ai_studio_app, ai_studio_approver', r.relname);
    END IF;
  END LOOP;

  FOR fn IN
    SELECT p.proname,
           p.prokind,
           pg_catalog.pg_get_function_identity_arguments(p.oid) AS identity_args
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
    ORDER BY p.proname, identity_args
  LOOP
    IF fn.prokind = 'p' THEN
      EXECUTE format('REVOKE ALL PRIVILEGES ON PROCEDURE public.%I(%s) FROM ai_studio_app, ai_studio_approver', fn.proname, fn.identity_args);
    ELSIF fn.prokind = 'a' THEN
      EXECUTE format('REVOKE ALL PRIVILEGES ON AGGREGATE public.%I(%s) FROM ai_studio_app, ai_studio_approver', fn.proname, fn.identity_args);
    ELSE
      EXECUTE format('REVOKE ALL PRIVILEGES ON FUNCTION public.%I(%s) FROM ai_studio_app, ai_studio_approver', fn.proname, fn.identity_args);
    END IF;
  END LOOP;
END
$revoke$;

-- ---------------------------------------------------------------------------
-- 2. ai_studio_app: exactly the 14 tables touched by P0 B services.
--    No approval/rejection EXECUTE; no rule/template/vocabulary/event DML;
--    no DDL/TRUNCATE/ownership.
-- ---------------------------------------------------------------------------
GRANT SELECT ON TABLE
  public.sources,
  public.source_snapshots,
  public.asset_versions,
  public.asset_version_sources,
  public.characters,
  public.character_versions,
  public.character_relationships,
  public.appearance_variants,
  public.costumes,
  public.costume_versions,
  public.character_costumes,
  public.scenes,
  public.scene_instances,
  public.search_documents
  TO ai_studio_app;

GRANT INSERT ON TABLE
  public.sources,
  public.source_snapshots,
  public.asset_versions,
  public.asset_version_sources,
  public.characters,
  public.character_versions,
  public.character_relationships,
  public.appearance_variants,
  public.costumes,
  public.costume_versions,
  public.character_costumes,
  public.scenes,
  public.scene_instances,
  public.search_documents
  TO ai_studio_app;

GRANT UPDATE ON TABLE
  public.characters,
  public.costumes,
  public.scenes,
  public.scene_instances,
  public.search_documents
  TO ai_studio_app;

GRANT DELETE ON TABLE
  public.scene_instances,
  public.search_documents
  TO ai_studio_app;

-- Direct function call made by B services (SECURITY INVOKER, relies on app's table grants).
GRANT EXECUTE ON FUNCTION public.ais_add_character_version(uuid, text, text, text, uuid)
  TO ai_studio_app;

-- ---------------------------------------------------------------------------
-- 3. ai_studio_approver: read-only approval tables/views + EXECUTE on the
--    four gated approve/reject functions only. Not granted to app by default.
-- ---------------------------------------------------------------------------
GRANT SELECT ON TABLE
  public.model_rules,
  public.model_rule_versions,
  public.layout_templates,
  public.layout_template_versions,
  public.rule_approval_events,
  public.active_model_rule_versions,
  public.active_layout_template_versions
  TO ai_studio_approver;

GRANT EXECUTE ON FUNCTION public.ais_approve_model_rule_version(uuid, text, text)
  TO ai_studio_approver;
GRANT EXECUTE ON FUNCTION public.ais_approve_layout_template_version(uuid, text, text)
  TO ai_studio_approver;
GRANT EXECUTE ON FUNCTION public.ais_reject_model_rule_version(uuid, text, text)
  TO ai_studio_approver;
GRANT EXECUTE ON FUNCTION public.ais_reject_layout_template_version(uuid, text, text)
  TO ai_studio_approver;

-- ---------------------------------------------------------------------------
-- 4. B temp-equivalent extension pending A commit (DBA final governance role
--    contract): ai_studio_approver also executes rollback function and gets
--    the minimal invoker/search-sync table privileges rollback needs. Still
--    NOT granted to ai_studio_app. Official p0-data grants.sql will replace
--    this block once A commits the exact list.
-- ---------------------------------------------------------------------------
GRANT SELECT ON TABLE
  public.vocabulary_batches,
  public.vocabulary_entries,
  public.vocabulary_effective_events,
  public.sources,
  public.source_snapshots,
  public.search_documents
  TO ai_studio_approver;
GRANT UPDATE ON TABLE
  public.vocabulary_batches,
  public.vocabulary_entries
  TO ai_studio_approver;
GRANT INSERT ON TABLE public.vocabulary_effective_events TO ai_studio_approver;
GRANT INSERT, UPDATE, DELETE ON TABLE public.search_documents TO ai_studio_approver;
GRANT EXECUTE ON FUNCTION public.ais_rollback_vocabulary_batch(uuid, text, text)
  TO ai_studio_approver;

COMMIT;
