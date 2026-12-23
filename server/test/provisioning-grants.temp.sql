-- AI Studio P0 provisioning: exact least-privilege grants after migrations.
--
-- Order:
--   db/provisioning/roles.sql (superuser)
--   -> migrations 0000-0009 run as ai_studio_owner
--   -> (optional fixtures/seeds as ai_studio_owner)
--   -> db/provisioning/grants.sql (ai_studio_owner preferred, or superuser)
--
-- Idempotent: first revokes ALL privileges from ai_studio_app and ai_studio_approver on
-- every public table/view/matview/sequence/routine, then grants only the exact allowlist.
-- PUBLIC defaults on non-approval helper functions are intentionally left as created by the
-- migrations (SECURITY INVOKER); 0007 revoked approve/reject from PUBLIC, 0008/0009 revoked
-- ais_rollback_vocabulary_batch from PUBLIC, and 0009 revoked the new analysis lifecycle/read
-- functions from PUBLIC; those governance functions are granted only to ai_studio_approver,
-- and the 0009 lifecycle/read functions only to ai_studio_app.
--
-- Non-migration trigger hardening (approved for least privilege, no migration files changed):
--   1) ais_asset_version_source_search_trigger() is SECURITY DEFINER with a fixed search_path.
--      This invoker-trigger otherwise queries model_rule_versions/layout_template_versions when
--      app inserts asset_version_sources (or calls ais_add_character_version with a snapshot),
--      which would force granting app SELECT on approval tables. As owner-owned SECURITY DEFINER
--      it maintains the search projection while app keeps 42501 on approval tables.
--   2) ais_search_sync_trigger() is SECURITY DEFINER with a fixed search_path. This keeps the
--      search projection maintenance in owner context when vocabulary_entries rows change
--      (now invoked from 0008's SECURITY DEFINER ais_rollback_vocabulary_batch), without
--      granting callers search_documents or source/source_snapshot privileges.
--   Trigger functions cannot be called directly; both remain invocable only via their triggers.
--   Function owners must be ai_studio_owner; rerunning this file is idempotent.
BEGIN;

ALTER FUNCTION public.ais_asset_version_source_search_trigger() OWNER TO ai_studio_owner;
ALTER FUNCTION public.ais_asset_version_source_search_trigger()
  SECURITY DEFINER
  SET search_path = pg_catalog, public;

ALTER FUNCTION public.ais_search_sync_trigger() OWNER TO ai_studio_owner;
ALTER FUNCTION public.ais_search_sync_trigger()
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
  public.search_documents,
  public.schema_migrations,
  public.analysis_batches,
  public.analysis_candidates,
  public.analysis_citation_attempts,
  public.analysis_candidate_events,
  public.analysis_batches_api,
  public.analysis_candidates_api,
  public.analysis_vocabulary_entries_api,
  public.analysis_rules_api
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

-- 0009 analysis lifecycle/read functions (SECURITY DEFINER, fixed search_path,
-- PUBLIC revoked by migration). App holds only SELECT on analysis tables/read views
-- plus EXECUTE on these lifecycle/read functions; governance approve/reject/rollback
-- are NOT granted to app (approver only).
REVOKE EXECUTE ON FUNCTION public.ais_create_analysis_batch(text, text, text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.ais_complete_analysis_batch(uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.ais_fail_analysis_batch(uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.ais_create_analysis_candidate(uuid, text, text, text, text[], jsonb, boolean, uuid, jsonb, jsonb, text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.ais_resubmit_analysis_candidate(uuid, boolean, jsonb, integer, jsonb) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.ais_effective_vocabulary_entries(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.ais_output_inputs(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.ais_search_page(text, text[], integer, integer, boolean) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.ais_create_analysis_batch(text, text, text, text)
  TO ai_studio_app;
GRANT EXECUTE ON FUNCTION public.ais_complete_analysis_batch(uuid)
  TO ai_studio_app;
GRANT EXECUTE ON FUNCTION public.ais_fail_analysis_batch(uuid)
  TO ai_studio_app;
GRANT EXECUTE ON FUNCTION public.ais_create_analysis_candidate(uuid, text, text, text, text[], jsonb, boolean, uuid, jsonb, jsonb, text, text)
  TO ai_studio_app;
GRANT EXECUTE ON FUNCTION public.ais_resubmit_analysis_candidate(uuid, boolean, jsonb, integer, jsonb)
  TO ai_studio_app;
GRANT EXECUTE ON FUNCTION public.ais_effective_vocabulary_entries(text)
  TO ai_studio_app;
GRANT EXECUTE ON FUNCTION public.ais_output_inputs(text)
  TO ai_studio_app;
GRANT EXECUTE ON FUNCTION public.ais_search_page(text, text[], integer, integer, boolean)
  TO ai_studio_app;

-- ---------------------------------------------------------------------------
-- 3. ai_studio_approver: governance role. Read-only rules/templates/events/
--    active views and vocabulary tables (SELECT only; 0008 rollback is
--    SECURITY DEFINER, so no table UPDATE/INSERT is needed), EXECUTE on the
--    four approve/reject functions plus vocabulary rollback EXECUTE. The
--    search projection trigger runs as ai_studio_owner (hardening above), so
--    approver needs no grants on search_documents/sources/source_snapshots.
--    Not granted to app by default.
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

-- 0008: vocabulary tables are read-only for the approver; rollback writes run
-- as the function owner via SECURITY DEFINER, never through direct table DML.
GRANT SELECT ON TABLE
  public.vocabulary_batches,
  public.vocabulary_entries,
  public.vocabulary_effective_events,
  public.schema_migrations
  TO ai_studio_approver;

GRANT EXECUTE ON FUNCTION public.ais_approve_model_rule_version(uuid, text, text)
  TO ai_studio_approver;
GRANT EXECUTE ON FUNCTION public.ais_approve_layout_template_version(uuid, text, text)
  TO ai_studio_approver;
GRANT EXECUTE ON FUNCTION public.ais_reject_model_rule_version(uuid, text, text)
  TO ai_studio_approver;
GRANT EXECUTE ON FUNCTION public.ais_reject_layout_template_version(uuid, text, text)
  TO ai_studio_approver;

-- Vocabulary rollback (0008 SECURITY DEFINER) is governance-only: revoke EXECUTE from
-- PUBLIC (idempotent with the migration), then grant only the approver group role
-- (owner retains ownership EXECUTE). Approver has SELECT-only table access.
REVOKE EXECUTE ON FUNCTION public.ais_rollback_vocabulary_batch(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.ais_rollback_vocabulary_batch(uuid, text, text)
  TO ai_studio_approver;

COMMIT;
