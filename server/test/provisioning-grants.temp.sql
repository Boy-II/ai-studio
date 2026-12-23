-- TEMPORARY B-side equivalent grants for G blocker 5 verification, applied per
-- disposable test database after ai_studio_owner runs migrations. Pending A's
-- authoritative p0-data db/provisioning/roles.sql + GRANT layout.
-- Minimal application grants for tables/functions actually used by B API.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM ai_studio_app;
GRANT USAGE ON SCHEMA public TO ai_studio_app;

-- Read access (includes fixtures/views used by read/verification queries).
GRANT SELECT ON ALL TABLES IN SCHEMA public TO ai_studio_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ai_studio_app;

-- Writable tables used by B API services and A triggers invoked by those writes.
GRANT INSERT, UPDATE ON sources TO ai_studio_app;
GRANT INSERT ON source_snapshots, asset_versions TO ai_studio_app;
GRANT INSERT, UPDATE ON characters, costumes TO ai_studio_app;
GRANT INSERT ON character_versions, character_relationships, appearance_variants,
  costume_versions, character_costumes TO ai_studio_app;
GRANT INSERT, UPDATE ON scenes TO ai_studio_app;
GRANT INSERT, UPDATE, DELETE ON scene_instances TO ai_studio_app;
GRANT INSERT, UPDATE, DELETE ON search_documents TO ai_studio_app;

-- Vocabulary rollback (A 0002 invoker function updates batch/entries + inserts event).
GRANT UPDATE ON vocabulary_batches, vocabulary_entries TO ai_studio_app;
GRANT INSERT ON vocabulary_effective_events TO ai_studio_app;

-- Controlled approval/reject + rollback functions (0007 revoked EXECUTE from PUBLIC).
GRANT EXECUTE ON FUNCTION ais_rollback_vocabulary_batch(uuid, text, text) TO ai_studio_app;
GRANT EXECUTE ON FUNCTION ais_approve_model_rule_version(uuid, text, text) TO ai_studio_app;
GRANT EXECUTE ON FUNCTION ais_approve_layout_template_version(uuid, text, text) TO ai_studio_app;
GRANT EXECUTE ON FUNCTION ais_reject_model_rule_version(uuid, text, text) TO ai_studio_app;
GRANT EXECUTE ON FUNCTION ais_reject_layout_template_version(uuid, text, text) TO ai_studio_app;
