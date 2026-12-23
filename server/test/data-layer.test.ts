import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createTestDatabase, runPsql } from './helpers.ts';

describe('A-group data layer p0/data 79d4629 AC04-AC06 verification', () => {
  it('applies the formal p0-data 0000-0006 migrations and fixtures on an isolated database and passes AC04, AC05, AC06 SQL suites', async () => {
    const db = await createTestDatabase();
    const dbDir = process.env.AI_STUDIO_TEST_P0_DATA_DB_DIR;
    const commit = process.env.AI_STUDIO_TEST_P0_DATA_COMMIT;
    const expected0006Sha = process.env.AI_STUDIO_TEST_0006_UP_SHA256;
    assert.ok(dbDir, 'AI_STUDIO_TEST_P0_DATA_DB_DIR must be set by test/run-tests.ts');
    assert.equal(commit, '79d462910d7efe97afa7fd09f02b6e1717ea07bf');
    assert.equal(expected0006Sha, '45ff32c703735bafacabac047e8edd3a7594d2faddb651b278ccfb2fde7ffc9f');

    const migrations = runPsql(db.conninfo, [
      '-Atc',
      'SELECT count(*) FROM schema_migrations'
    ]);
    assert.equal(Number(migrations.stdout.trim()), 7);
    const row0006 = runPsql(db.conninfo, [
      '-Atc',
      "SELECT checksum FROM schema_migrations WHERE migration = '0006_scenes_instances'"
    ]);
    assert.equal(row0006.stdout.trim(), expected0006Sha);
    const objects = runPsql(db.conninfo, [
      '-Atc',
      "SELECT to_regclass('public.scenes')::text || ',' || to_regclass('public.scene_instances')::text"
    ]);
    assert.equal(objects.stdout.trim(), 'scenes,scene_instances');

    const suites: Array<{ file: string; marker: string }> = [
      { file: 'ac04_vocabulary_rollback_and_rule_isolation.sql', marker: 'AC04 PASS' },
      { file: 'ac05_traditional_chinese_search.sql', marker: 'AC05 PASS' },
      { file: 'ac06_character_appearance_costume_versions.sql', marker: 'AC06 PASS' }
    ];
    for (const suite of suites) {
      const result = runPsql(db.conninfo, ['-f', join(dbDir as string, 'tests', suite.file)]);
      const combined = `${result.stdout}\n${result.stderr}`;
      assert.match(combined, new RegExp(suite.marker), `${suite.file} did not report ${suite.marker}`);
    }
  });
});
