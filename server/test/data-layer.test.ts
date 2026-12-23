import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createTestDatabase, runPsql } from './helpers.ts';

describe('A-group data layer p0/data 6a84f37 AC04-AC06 verification', () => {
  it('applies the formal p0-data 0000-0009 migrations and fixtures on an isolated database and passes AC04, AC05, AC06 SQL suites', async () => {
    const db = await createTestDatabase();
    const dbDir = process.env.AI_STUDIO_TEST_P0_DATA_DB_DIR;
    const commit = process.env.AI_STUDIO_TEST_P0_DATA_COMMIT;
    const expected0006Sha = process.env.AI_STUDIO_TEST_0006_UP_SHA256;
    assert.ok(dbDir, 'AI_STUDIO_TEST_P0_DATA_DB_DIR must be set by test/run-tests.ts');
    assert.equal(commit, '6a84f37764ab57aac733fc5dc49da761c5cf0200');
    assert.equal(expected0006Sha, '45ff32c703735bafacabac047e8edd3a7594d2faddb651b278ccfb2fde7ffc9f');

    const migrations = runPsql(db.adminConninfo, [
      '-Atc',
      'SELECT count(*) FROM schema_migrations'
    ]);
    assert.equal(Number(migrations.stdout.trim()), 10);
    const row0006 = runPsql(db.adminConninfo, [
      '-Atc',
      "SELECT checksum FROM schema_migrations WHERE migration = '0006_scenes_instances'"
    ]);
    assert.equal(row0006.stdout.trim(), expected0006Sha);
    const row0007 = runPsql(db.adminConninfo, [
      '-Atc',
      "SELECT checksum FROM schema_migrations WHERE migration = '0007_approval_integrity'"
    ]);
    assert.equal(row0007.stdout.trim(), 'a4c351c904c990f68a07780e7810bc845f9bd53fa0c8d8dd23b9a98b7c335fe8');
    const row0008 = runPsql(db.adminConninfo, [
      '-Atc',
      "SELECT checksum FROM schema_migrations WHERE migration = '0008_vocabulary_rollback_security'"
    ]);
    assert.equal(row0008.stdout.trim(), 'e56a4c12a244b829aa2a7212c48dac2141bbbac0cbde87a1c371bf23d967e163');
    const row0009 = runPsql(db.adminConninfo, [
      '-Atc',
      "SELECT checksum FROM schema_migrations WHERE migration = '0009_analysis_candidate_persistence'"
    ]);
    assert.equal(row0009.stdout.trim(), 'fd608aa4846a5ebe6fe472b68e2e678e3928eb3d6544a1971d0ea6fceaa310bb');
    const analysisObjects = runPsql(db.adminConninfo, [
      '-Atc',
      "SELECT to_regclass('public.analysis_batches')::text || ',' || to_regclass('public.analysis_candidates_api')::text || ',' || (to_regprocedure('public.ais_search_page(text,text[],integer,integer,boolean)') IS NOT NULL)::text"
    ]);
    assert.equal(analysisObjects.stdout.trim(), 'analysis_batches,analysis_candidates_api,true');
    const objects = runPsql(db.adminConninfo, [
      '-Atc',
      "SELECT to_regclass('public.scenes')::text || ',' || to_regclass('public.scene_instances')::text || ',' || (to_regclass('public.model_rule_versions') IS NOT NULL)::text"
    ]);
    assert.equal(objects.stdout.trim(), 'scenes,scene_instances,true');
    const integrityTriggers = runPsql(db.adminConninfo, [
      '-Atc',
      "SELECT count(*) FROM pg_trigger WHERE tgname IN ('trg_model_rule_versions_forbid_delete','trg_model_rules_forbid_delete','trg_layout_template_versions_forbid_delete','trg_layout_templates_forbid_delete','trg_rule_approval_events_guard_insert')"
    ]);
    assert.equal(Number(integrityTriggers.stdout.trim()), 5);
    const rollbackFunction = runPsql(db.adminConninfo, [
      '-Atc',
      `SELECT p.prosecdef::text || '|' || coalesce(array_to_string(p.proconfig, ','), '') || '|' || has_function_privilege('ai_studio_app', p.oid, 'EXECUTE')::text
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.proname = 'ais_rollback_vocabulary_batch'`
    ]);
    assert.equal(rollbackFunction.stdout.trim(), 'true|search_path=public, pg_temp|false');
    // Migrations were applied by ai_studio_owner (not superuser/app).
    const owners = runPsql(db.adminConninfo, [
      '-Atc',
      "SELECT DISTINCT pg_get_userbyid(relowner) FROM pg_class WHERE relname IN ('sources','source_snapshots','scenes') ORDER BY 1"
    ]);
    assert.equal(owners.stdout.trim(), db.ownerRole);

    const suites: Array<{ file: string; marker: string }> = [
      { file: 'ac04_vocabulary_rollback_and_rule_isolation.sql', marker: 'AC04 PASS' },
      { file: 'ac05_traditional_chinese_search.sql', marker: 'AC05 PASS' },
      { file: 'ac06_character_appearance_costume_versions.sql', marker: 'AC06 PASS' }
    ];
    for (const suite of suites) {
      const result = runPsql(db.adminConninfo, ['-f', join(dbDir as string, 'tests', suite.file)]);
      const combined = `${result.stdout}\n${result.stderr}`;
      assert.match(combined, new RegExp(suite.marker), `${suite.file} did not report ${suite.marker}`);
    }
  });
});
