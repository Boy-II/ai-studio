import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';
import { resolveProvisioningSql } from './helpers.ts';

const P0_DATA_COMMIT = '6a84f37764ab57aac733fc5dc49da761c5cf0200';
const EXPECTED_0006_UP_SHA256 = '45ff32c703735bafacabac047e8edd3a7594d2faddb651b278ccfb2fde7ffc9f';
const EXPECTED_0006_DOWN_SHA256 = 'ea10658b6e06c1553570e21f77b7a74bdd15151947517822ad8689a25a41b2d7';
const EXPECTED_0007_UP_SHA256 = 'a4c351c904c990f68a07780e7810bc845f9bd53fa0c8d8dd23b9a98b7c335fe8';
const EXPECTED_0007_DOWN_SHA256 = '60301caf4ace5d07fd7c885d56d3a64c8f29430bf1559b3c1f342a2017253906';
const EXPECTED_0008_UP_SHA256 = 'e56a4c12a244b829aa2a7212c48dac2141bbbac0cbde87a1c371bf23d967e163';
const EXPECTED_0008_DOWN_SHA256 = '85569a5a3251955de0bc425b4f98f6fa0518b3628b841050a74f2e7542288462';
const EXPECTED_0009_UP_SHA256 = 'fd608aa4846a5ebe6fe472b68e2e678e3928eb3d6544a1971d0ea6fceaa310bb';
const EXPECTED_0009_DOWN_SHA256 = '7d8f3ede15bc731a47068a16e80847d99b15f62e2657a8a4e2a32bd735156260';
const EXPECTED_MIGRATION_UP_SHA256: Record<string, string> = {
  '0000_common_functions': '094e8d5615f87a77c3fc4247f1b30655d7d2696a0bef7d6eedda724cefd0cb11',
  '0001_sources_and_assets': '69aaca99245e6130f9c1b1a9f76da3ccb033e2ae6806d54b1beb4417ca0bdb4c',
  '0002_vocabulary_and_rules': '929d39c00045a07be3ed165159d1c271919690b9a5f6d382df004f0e2335c629',
  '0003_characters_and_costumes': '6cb32948f4e73c214c245323b2f841d51ee65b8f0823aa2001ade90c65870f25',
  '0004_recipe_snapshots': 'e09d0d4de9fe59b392e56407c22751aaef5be6937f1251716574da25eec84487',
  '0005_traditional_chinese_search': 'ea778792f8e684f5cf679c1cec5e383ad89595e14fad7fc24789430901114430',
  '0006_scenes_instances': EXPECTED_0006_UP_SHA256,
  '0007_approval_integrity': EXPECTED_0007_UP_SHA256,
  '0008_vocabulary_rollback_security': EXPECTED_0008_UP_SHA256,
  '0009_analysis_candidate_persistence': EXPECTED_0009_UP_SHA256
};
const PROVISIONING_SHA256: Record<string, string> = {
  'roles.sql': '40a35268a640a62de7d84341f4ad42e99daa929d7acc5e56f1c3b3724bf84247',
  'grants.sql': 'd789538962756a5b377345bd2871ada12174f4f776a369acd97a1fb1962ed6ad',
  'run_provisioning_tests.sh':
    'b4246af0c14c374c1d40a656f61e5244f5ba28eff6131f451d6760d1e392ce1d'
};
const EXPECTED_MIGRATION_DOWN_SHA256: Record<string, string> = {
  '0000_common_functions': '75048b28733559ed4be1ab131d2b1f8360084c928f6d88068fe2e2fcce9253ac',
  '0001_sources_and_assets': '0bba97118c5d3d75173648e60c0574c7bc57c31c5a6051f55ab163489753bff6',
  '0002_vocabulary_and_rules': 'd88432f61480ed5323df88fb677d06a484d653396f7151785adc459bc037e7c9',
  '0003_characters_and_costumes': '3981fdc27549ebd5c81c486b55b812254b0699fbd4ddd583c8c0bf169d911778',
  '0004_recipe_snapshots': '22d5b470b6357d836e79730bf41dc7c33efa428494e8251ee37925f7b4712ea8',
  '0005_traditional_chinese_search': '9334bdc031b267a8a853704dfb1cb30fb5f24f5e36c15d32aeb54dfdef80c318',
  '0006_scenes_instances': EXPECTED_0006_DOWN_SHA256,
  '0007_approval_integrity': EXPECTED_0007_DOWN_SHA256,
  '0008_vocabulary_rollback_security': EXPECTED_0008_DOWN_SHA256,
  '0009_analysis_candidate_persistence': EXPECTED_0009_DOWN_SHA256
};

const testDir = dirname(fileURLToPath(import.meta.url));
const serverDir = resolve(testDir, '..');
const repoRoot = resolve(serverDir, '..');

function log(message: string): void {
  console.log(`[verify-0006] ${message}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

interface RunResult {
  status: number;
  stdout: string;
  stderr: string;
}

function run(
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; input?: Buffer } = {}
): RunResult {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    input: options.input,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024
  });
  if (result.error) throw result.error;
  return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function runOk(command: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv; input?: Buffer } = {}): RunResult {
  const result = run(command, args, options);
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed (status ${result.status}):\n${result.stdout}\n${result.stderr}`);
  }
  return result;
}

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function psql(conninfo: string, args: string[]): RunResult {
  return run('psql', [conninfo, '-X', '-v', 'ON_ERROR_STOP=1', '-q', ...args]);
}

function psqlOk(conninfo: string, args: string[]): RunResult {
  const result = psql(conninfo, args);
  if (result.status !== 0) {
    throw new Error(`psql ${args.join(' ')} failed (status ${result.status}):\n${result.stdout}\n${result.stderr}`);
  }
  return result;
}

function ownerConninfo(conninfo: string): string {
  // Migrations run as ai_studio_owner (NOLOGIN role via startup options), never app/superuser.
  return `${conninfo} options='-c role=ai_studio_owner'`;
}

async function createDatabase(
  host: string,
  port: number,
  user: string,
  dbName: string
): Promise<string> {
  const admin = new Client({ host, port, user, database: 'postgres' });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${dbName} OWNER ai_studio_owner`);
  } finally {
    await admin.end();
  }
  return `host=${host} port=${port} user=${user} dbname=${dbName}`;
}

async function connect(host: string, port: number, user: string, dbName: string): Promise<Client> {
  const client = new Client({ host, port, user, database: dbName });
  await client.connect();
  return client;
}

async function vectorExtensionCount(conninfo: string): Promise<number> {
  const r = psqlOk(conninfo, ['-Atc', "SELECT count(*) FROM pg_extension WHERE extname = 'vector'"]);
  return Number(r.stdout.trim());
}

async function assertVectorAbsent(conninfo: string, label: string): Promise<void> {
  const count = await vectorExtensionCount(conninfo);
  assert.equal(count, 0, `vector extension must not exist (${label})`);
  log(`vector extension count = ${count} (${label})`);
}

async function migrationRows(client: Client): Promise<Array<{ migration: string; checksum: string }>> {
  const result = await client.query<{ migration: string; checksum: string }>(
    'SELECT migration, checksum FROM schema_migrations ORDER BY migration'
  );
  return result.rows;
}

const FIXTURE_HASH_QUERIES: Array<{ name: string; sql: string }> = [
  {
    name: 'sources',
    sql: `SELECT id, category, title, provider, source_url, description, provenance_type,
                 personal_authorized, authorization_note, redistribution_evidence, metadata,
                 created_at, updated_at FROM sources`
  },
  {
    name: 'source_snapshots',
    sql: `SELECT id, source_id, version_no, raw_title, raw_content, captured_at, captured_by,
                 content_sha256, metadata, created_at FROM source_snapshots`
  },
  {
    name: 'characters',
    sql: 'SELECT id, name, aliases, metadata, created_at, updated_at FROM characters'
  },
  { name: 'character_versions', sql: 'SELECT * FROM character_versions' },
  { name: 'character_relationships', sql: 'SELECT * FROM character_relationships' },
  { name: 'appearance_variants', sql: 'SELECT * FROM appearance_variants' },
  { name: 'costumes', sql: 'SELECT * FROM costumes' },
  { name: 'costume_versions', sql: 'SELECT * FROM costume_versions' },
  { name: 'character_costumes', sql: 'SELECT * FROM character_costumes' },
  { name: 'asset_versions', sql: 'SELECT * FROM asset_versions' },
  { name: 'asset_version_sources', sql: 'SELECT * FROM asset_version_sources' },
  { name: 'vocabulary_batches', sql: 'SELECT * FROM vocabulary_batches' },
  { name: 'vocabulary_entries', sql: 'SELECT * FROM vocabulary_entries' },
  { name: 'vocabulary_effective_events', sql: 'SELECT * FROM vocabulary_effective_events' },
  { name: 'model_rules', sql: 'SELECT * FROM model_rules' },
  { name: 'model_rule_versions', sql: 'SELECT * FROM model_rule_versions' },
  { name: 'layout_templates', sql: 'SELECT * FROM layout_templates' },
  { name: 'layout_template_versions', sql: 'SELECT * FROM layout_template_versions' },
  { name: 'rule_approval_events', sql: 'SELECT * FROM rule_approval_events' },
  { name: 'recipes', sql: 'SELECT * FROM recipes' },
  { name: 'recipe_snapshots', sql: 'SELECT * FROM recipe_snapshots' },
  { name: 'recipe_snapshot_asset_versions', sql: 'SELECT * FROM recipe_snapshot_asset_versions' },
  { name: 'search_documents', sql: 'SELECT * FROM search_documents' }
];

async function fixtureHashes(client: Client): Promise<Record<string, string>> {
  const hashes: Record<string, string> = {};
  for (const entry of FIXTURE_HASH_QUERIES) {
    const result = await client.query<{ hash: string; count: number }>(
      `SELECT md5(coalesce(string_agg(row_to_json(t)::text, E'\\n' ORDER BY row_to_json(t)::text), '')) AS hash,
              count(*)::int AS count
       FROM (${entry.sql}) t`
    );
    hashes[entry.name] = `${result.rows[0]?.hash}:${result.rows[0]?.count}`;
  }
  return hashes;
}

async function schemaObjectSnapshot(client: Client): Promise<Record<string, unknown>> {
  const tables = await client.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
       AND table_name IN ('scenes', 'scene_instances', 'character_default_costumes')
     ORDER BY table_name`
  );
  const columns = await client.query<{ table_name: string; column_name: string }>(
    `SELECT table_name, column_name FROM information_schema.columns
     WHERE table_schema = 'public'
       AND ((table_name = 'sources' AND column_name = 'source_reference')
         OR (table_name = 'source_snapshots' AND column_name = 'captured_source')
         OR (table_name = 'characters' AND column_name = 'default_costume_version_id'))
     ORDER BY table_name, column_name`
  );
  const triggers = await client.query<{ trigger_name: string }>(
    `SELECT t.tgname AS trigger_name
     FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND NOT t.tgisinternal
       AND t.tgname IN (
         'trg_scenes_touch_updated_at', 'trg_scene_instances_touch_updated_at',
         'trg_scene_instances_validate_refs', 'trg_characters_default_costume_validate',
         'trg_character_costumes_guard_links'
       )
     ORDER BY t.tgname`
  );
  const functions = await client.query<{ proname: string }>(
    `SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.proname IN (
       'ais_assert_appearance_variant_for_character',
       'ais_assert_costume_version_usable_by_character',
       'ais_validate_scene_instance_refs',
       'ais_validate_character_default_costume_refs',
       'ais_guard_costume_references_for_links',
       'ais_guard_character_costume_links'
     ) ORDER BY p.proname`
  );
  return {
    tables: tables.rows.map((r) => r.table_name),
    columns: columns.rows.map((r) => `${r.table_name}.${r.column_name}`),
    triggers: triggers.rows.map((r) => r.trigger_name),
    functions: functions.rows.map((r) => r.proname)
  };
}

function assert0006Present(snapshot: Record<string, unknown>): void {
  assert.deepEqual(snapshot.tables, ['scene_instances', 'scenes']);
  assert.deepEqual(snapshot.columns, [
    'characters.default_costume_version_id',
    'source_snapshots.captured_source',
    'sources.source_reference'
  ]);
  assert.deepEqual(snapshot.triggers, [
    'trg_character_costumes_guard_links',
    'trg_characters_default_costume_validate',
    'trg_scene_instances_touch_updated_at',
    'trg_scene_instances_validate_refs',
    'trg_scenes_touch_updated_at'
  ]);
  assert.deepEqual(snapshot.functions, [
    'ais_assert_appearance_variant_for_character',
    'ais_assert_costume_version_usable_by_character',
    'ais_guard_character_costume_links',
    'ais_guard_costume_references_for_links',
    'ais_validate_character_default_costume_refs',
    'ais_validate_scene_instance_refs'
  ]);
}

function assert0006Absent(snapshot: Record<string, unknown>): void {
  assert.deepEqual(snapshot.tables, []);
  assert.deepEqual(snapshot.columns, []);
  assert.deepEqual(snapshot.triggers, []);
  assert.deepEqual(snapshot.functions, []);
}

async function schema0007Snapshot(client: Client): Promise<Record<string, unknown>> {
  const triggers = await client.query<{ trigger_name: string }>(
    `SELECT t.tgname AS trigger_name
     FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND NOT t.tgisinternal
       AND t.tgname IN (
         'trg_model_rule_versions_forbid_delete', 'trg_model_rules_forbid_delete',
         'trg_layout_template_versions_forbid_delete', 'trg_layout_templates_forbid_delete',
         'trg_rule_approval_events_guard_insert'
       )
     ORDER BY t.tgname`
  );
  const functions = await client.query<{ proname: string }>(
    `SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.proname IN (
       'ais_reject_model_rule_version', 'ais_reject_layout_template_version',
       'ais_rule_approval_event_guard'
     ) ORDER BY p.proname`
  );
  const securityDefiner = await client.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.proname IN (
         'ais_approve_model_rule_version', 'ais_approve_layout_template_version',
         'ais_reject_model_rule_version', 'ais_reject_layout_template_version'
       ) AND p.prosecdef`
  );
  return {
    triggers: triggers.rows.map((row) => row.trigger_name),
    functions: functions.rows.map((row) => row.proname),
    security_definer_count: Number(securityDefiner.rows[0]?.count ?? 0)
  };
}

function assert0007Present(snapshot: Record<string, unknown>): void {
  assert.deepEqual(snapshot.triggers, [
    'trg_layout_template_versions_forbid_delete',
    'trg_layout_templates_forbid_delete',
    'trg_model_rule_versions_forbid_delete',
    'trg_model_rules_forbid_delete',
    'trg_rule_approval_events_guard_insert'
  ]);
  assert.deepEqual(snapshot.functions, [
    'ais_reject_layout_template_version',
    'ais_reject_model_rule_version',
    'ais_rule_approval_event_guard'
  ]);
  assert.equal(snapshot.security_definer_count, 4);
}

function assert0007Absent(snapshot: Record<string, unknown>): void {
  assert.deepEqual(snapshot.triggers, []);
  assert.deepEqual(snapshot.functions, []);
  assert.equal(snapshot.security_definer_count, 0);
}

async function schema0008Snapshot(client: Client): Promise<{
  count: number;
  prosecdef: boolean;
  config: string | null;
  app_exec: boolean;
}> {
  const result = await client.query<{
    prosecdef: boolean;
    config: string | null;
    app_exec: boolean;
  }>(
    `SELECT p.prosecdef,
            nullif(array_to_string(p.proconfig, ','), '') AS config,
            has_function_privilege('ai_studio_app', p.oid, 'EXECUTE') AS app_exec
     FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.proname = 'ais_rollback_vocabulary_batch'
     ORDER BY p.oid`
  );
  assert.equal(result.rows.length, 1, 'expected exactly one ais_rollback_vocabulary_batch function');
  const row = result.rows[0]!;
  return {
    count: result.rows.length,
    prosecdef: row.prosecdef === true,
    config: row.config,
    app_exec: row.app_exec === true
  };
}

function assert0008Present(snapshot: {
  count: number;
  prosecdef: boolean;
  config: string | null;
  app_exec: boolean;
}): void {
  assert.equal(snapshot.count, 1);
  assert.equal(snapshot.prosecdef, true);
  assert.match(snapshot.config ?? '', /search_path=public, pg_temp/);
  assert.equal(snapshot.app_exec, false);
}

function assert0008Reverted(snapshot: {
  count: number;
  prosecdef: boolean;
  config: string | null;
  app_exec: boolean;
}): void {
  assert.equal(snapshot.count, 1);
  assert.equal(snapshot.prosecdef, false);
  assert.equal(snapshot.config, null);
  assert.equal(snapshot.app_exec, true);
}

async function schema0009Snapshot(client: Client): Promise<{
  tables: string[];
  views: string[];
  functions: string[];
}> {
  const tables = await client.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
       AND table_name IN (
         'analysis_idempotency_keys', 'analysis_batches', 'analysis_candidates',
         'analysis_citation_attempts', 'analysis_candidate_events'
       )
     ORDER BY table_name`
  );
  const views = await client.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.views
     WHERE table_schema = 'public'
       AND table_name IN (
         'analysis_batches_api', 'analysis_candidates_api',
         'analysis_vocabulary_entries_api', 'analysis_rules_api'
       )
     ORDER BY table_name`
  );
  const functions = await client.query<{ proname: string }>(
    `SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.proname IN (
       'ais_create_analysis_batch', 'ais_complete_analysis_batch', 'ais_fail_analysis_batch',
       'ais_create_analysis_candidate', 'ais_resubmit_analysis_candidate',
       'ais_effective_vocabulary_entries', 'ais_output_inputs', 'ais_search_page'
     ) ORDER BY p.proname`
  );
  return {
    tables: tables.rows.map((row) => row.table_name),
    views: views.rows.map((row) => row.table_name),
    functions: functions.rows.map((row) => row.proname)
  };
}

function assert0009Present(snapshot: { tables: string[]; views: string[]; functions: string[] }): void {
  assert.deepEqual(snapshot.tables, [
    'analysis_batches',
    'analysis_candidate_events',
    'analysis_candidates',
    'analysis_citation_attempts',
    'analysis_idempotency_keys'
  ]);
  assert.deepEqual(snapshot.views, [
    'analysis_batches_api',
    'analysis_candidates_api',
    'analysis_rules_api',
    'analysis_vocabulary_entries_api'
  ]);
  assert.deepEqual(snapshot.functions, [
    'ais_complete_analysis_batch',
    'ais_create_analysis_batch',
    'ais_create_analysis_candidate',
    'ais_effective_vocabulary_entries',
    'ais_fail_analysis_batch',
    'ais_output_inputs',
    'ais_resubmit_analysis_candidate',
    'ais_search_page'
  ]);
}

function assert0009Absent(snapshot: { tables: string[]; views: string[]; functions: string[] }): void {
  assert.deepEqual(snapshot.tables, []);
  assert.deepEqual(snapshot.views, []);
  assert.deepEqual(snapshot.functions, []);
}

function assertFixtureHashesEqual(
  actual: Record<string, string>,
  expected: Record<string, string>,
  label: string
): void {
  assert.deepEqual(actual, expected, `fixture data/checksum changed: ${label}`);
  log(`fixture table hashes unchanged (${label}): ${Object.keys(actual).length} tables`);
}

async function expectSqlError(
  client: Client,
  sql: string,
  params: unknown[],
  expectedCode: string,
  expectedPattern?: RegExp
): Promise<void> {
  try {
    await client.query(sql, params);
  } catch (error: any) {
    assert.equal(error.code, expectedCode, `unexpected SQL error code: ${error.message}`);
    if (expectedPattern) assert.match(error.message, expectedPattern);
    return;
  }
  assert.fail(`Expected SQL error ${expectedCode} for: ${sql}`);
}

async function createCharacter(client: Client, name: string): Promise<{ id: string; variantId: string; variantAssetVersionId: string }> {
  const result = await client.query<{ id: string }>(
    'SELECT ais_create_character($1, $2, $3, $4, ARRAY[]::text[], NULL) AS id',
    [name, 'personality', 'story', 'worldview']
  );
  const id = result.rows[0]?.id;
  assert.ok(id);
  const variant = await client.query<{ id: string; asset_version_id: string }>(
    'SELECT id, asset_version_id FROM appearance_variants WHERE character_id = $1 ORDER BY version_no LIMIT 1',
    [id]
  );
  assert.ok(variant.rows[0]);
  return { id, variantId: variant.rows[0].id, variantAssetVersionId: variant.rows[0].asset_version_id };
}

async function addVariant(client: Client, characterId: string, name: string): Promise<string> {
  const result = await client.query<{ id: string }>(
    "SELECT ais_add_appearance_variant($1, $2, '', '{\"hair\":\"variant\"}'::jsonb, false, NULL) AS id",
    [characterId, name]
  );
  const id = result.rows[0]?.id;
  assert.ok(id);
  return id;
}

async function createCostume(
  client: Client,
  name: string,
  linkedCharacterIds: string[] = []
): Promise<{ costumeId: string; versionId: string }> {
  const costume = await client.query<{ id: string }>('SELECT ais_create_costume($1, $2) AS id', [name, 'desc']);
  const costumeId = costume.rows[0]?.id;
  assert.ok(costumeId);
  const version = await client.query<{ id: string }>(
    'SELECT ais_add_costume_version($1, $2, $3) AS id',
    [costumeId, `${name} v1`, 'desc']
  );
  const versionId = version.rows[0]?.id;
  assert.ok(versionId);
  for (const characterId of linkedCharacterIds) {
    await client.query(
      'INSERT INTO character_costumes (character_id, costume_id) VALUES ($1::uuid, $2::uuid) ON CONFLICT DO NOTHING',
      [characterId, costumeId]
    );
  }
  return { costumeId, versionId };
}

async function insertInstance(
  client: Client,
  sceneId: string,
  characterId: string,
  variantId: string,
  costumeVersionId: string | null,
  action: string,
  position = 'pos',
  panel = 'panel'
): Promise<any> {
  const result = await client.query(
    `INSERT INTO scene_instances
       (scene_id, character_id, appearance_variant_id, costume_version_id, action, position, panel)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7)
     RETURNING *`,
    [sceneId, characterId, variantId, costumeVersionId, action, position, panel]
  );
  return result.rows[0];
}

async function runAcSuites(dbDir: string, conninfo: string, label: string): Promise<void> {
  const suites = [
    ['ac04_vocabulary_rollback_and_rule_isolation.sql', /AC04 PASS/],
    ['ac05_traditional_chinese_search.sql', /AC05 PASS/],
    ['ac06_character_appearance_costume_versions.sql', /AC06 PASS/]
  ] as const;
  for (const [file, pattern] of suites) {
    const result = psqlOk(conninfo, ['-f', join(dbDir, 'tests', file)]);
    const combined = `${result.stdout}\n${result.stderr}`;
    assert.match(combined, pattern, `${file} missing expected PASS marker (${label})`);
    const line = combined
      .split('\n')
      .find((entry) => pattern.test(entry))
      ?.trim();
    log(`${label}: ${line ?? file}`);
  }
}

async function main(): Promise<void> {
  const workRoot = mkdtempSync(join(tmpdir(), 'ai-studio-verify-0006-'));
  const pgdata = join(workRoot, 'data');
  const sock = join(workRoot, 'sock');
  const pglog = join(workRoot, 'postgres.log');
  const extractRoot = join(workRoot, 'extracted');
  const baselineDir = join(workRoot, 'baseline-db');

  const port = String(57000 + (process.pid % 2000));
  const baseEnv = { ...process.env, PGHOST: sock, PGPORT: port, PGUSER: 'postgres' };
  let clusterStarted = false;
  const clients: Client[] = [];

  try {
    mkdirSync(sock, { recursive: true });
    mkdirSync(extractRoot, { recursive: true });
    const archive = spawnSync('git', ['-C', repoRoot, 'archive', P0_DATA_COMMIT, 'db'], {
      encoding: 'buffer',
      maxBuffer: 32 * 1024 * 1024
    });
    if (archive.error) throw archive.error;
    assert.equal(archive.status, 0, `git archive failed: ${archive.stderr?.toString() ?? ''}`);
    runOk('tar', ['-x', '-C', extractRoot], { input: archive.stdout });
    const dbDir = join(extractRoot, 'db');
    const up0006Path = join(dbDir, 'migrations', '0006_scenes_instances.up.sql');
    const down0007Path = join(dbDir, 'migrations', '0007_approval_integrity.down.sql');
    const up0007Path = join(dbDir, 'migrations', '0007_approval_integrity.up.sql');
    const down0008Path = join(dbDir, 'migrations', '0008_vocabulary_rollback_security.down.sql');
    const up0008Path = join(dbDir, 'migrations', '0008_vocabulary_rollback_security.up.sql');
    const down0009Path = join(dbDir, 'migrations', '0009_analysis_candidate_persistence.down.sql');
    const up0009Path = join(dbDir, 'migrations', '0009_analysis_candidate_persistence.up.sql');
    const upSha = sha256File(up0006Path);
    const downSha = sha256File(down0007Path);
    const up0007Sha = sha256File(up0007Path);
    const up0008Sha = sha256File(up0008Path);
    const down0008Sha = sha256File(down0008Path);
    const up0009Sha = sha256File(up0009Path);
    const down0009Sha = sha256File(down0009Path);
    log(
      `formal p0-data ${P0_DATA_COMMIT} 0006 up sha256=${upSha}; 0007 up=${up0007Sha}, down=${downSha}; 0008 up=${up0008Sha}, down=${down0008Sha}; 0009 up=${up0009Sha}, down=${down0009Sha}`
    );
    assert.equal(upSha, EXPECTED_0006_UP_SHA256, '0006 up hash differs from approved r2');
    assert.equal(up0007Sha, EXPECTED_0007_UP_SHA256, '0007 up hash differs from p0-data 6a84f37');
    assert.equal(downSha, EXPECTED_0007_DOWN_SHA256, '0007 down hash differs from p0-data 6a84f37');
    assert.equal(up0008Sha, EXPECTED_0008_UP_SHA256, '0008 up hash differs from p0-data 6a84f37');
    assert.equal(down0008Sha, EXPECTED_0008_DOWN_SHA256, '0008 down hash differs from p0-data 6a84f37');
    assert.equal(up0009Sha, EXPECTED_0009_UP_SHA256, '0009 up hash differs from p0-data 6a84f37');
    assert.equal(down0009Sha, EXPECTED_0009_DOWN_SHA256, '0009 down hash differs from p0-data 6a84f37');
    for (const [migrationName, expectedHash] of Object.entries(EXPECTED_MIGRATION_UP_SHA256)) {
      const actualUp = sha256File(join(dbDir, 'migrations', `${migrationName}.up.sql`));
      const actualDown = sha256File(join(dbDir, 'migrations', `${migrationName}.down.sql`));
      assert.equal(actualUp, expectedHash, `unexpected p0-data up migration hash for ${migrationName}`);
      assert.equal(
        actualDown,
        EXPECTED_MIGRATION_DOWN_SHA256[migrationName],
        `unexpected p0-data down migration hash for ${migrationName}`
      );
    }
    log(`verified SHA-256 for all ten p0-data migrations (0000-0009) up and down`);
    for (const [provisioningName, expectedHash] of Object.entries(PROVISIONING_SHA256)) {
      const provisioningPath =
        provisioningName === 'run_provisioning_tests.sh'
          ? join(dbDir, 'scripts', provisioningName)
          : join(dbDir, 'provisioning', provisioningName);
      const actualHash = sha256File(provisioningPath);
      assert.equal(
        actualHash,
        expectedHash,
        `unexpected p0-data ${P0_DATA_COMMIT} provisioning/${provisioningName} hash`
      );
    }
    log(
      `verified SHA-256 for formal p0-data ${P0_DATA_COMMIT} provisioning roles.sql/grants.sql/run_provisioning_tests.sh`
    );

    // Disposable temp copy of the same p0-data db/ without 0006/0007, used only to create
    // a 0000-0005 baseline DB for the intentionally-failed 0006 DDL transaction test.
    cpSync(dbDir, baselineDir, { recursive: true });
    rmSync(join(baselineDir, 'migrations', '0006_scenes_instances.up.sql'));
    rmSync(join(baselineDir, 'migrations', '0006_scenes_instances.down.sql'));
    rmSync(join(baselineDir, 'migrations', '0007_approval_integrity.up.sql'));
    rmSync(join(baselineDir, 'migrations', '0007_approval_integrity.down.sql'));
    rmSync(join(baselineDir, 'migrations', '0008_vocabulary_rollback_security.up.sql'));
    rmSync(join(baselineDir, 'migrations', '0008_vocabulary_rollback_security.down.sql'));
    rmSync(join(baselineDir, 'migrations', '0009_analysis_candidate_persistence.up.sql'));
    rmSync(join(baselineDir, 'migrations', '0009_analysis_candidate_persistence.down.sql'));

    runOk('initdb', ['-D', pgdata, '-U', 'postgres', '--auth=trust', '--no-locale', '-E', 'UTF8'], { env: baseEnv });
    runOk(
      'pg_ctl',
      ['-D', pgdata, '-o', `-p ${port} -k ${sock} -c listen_addresses=`, '-l', pglog, 'start'],
      { env: baseEnv }
    );
    clusterStarted = true;
    log(`disposable cluster started on socket ${sock} port ${port} (no listen_addresses, no pgvector)`);
    const provisioning = resolveProvisioningSql(dbDir, testDir);
    runOk('psql', ['-X', '-v', 'ON_ERROR_STOP=1', '-q', '-f', provisioning.rolesSql], {
      env: baseEnv
    });
    log(
      `role provisioning source=${provisioning.source} (ai_studio_owner NOLOGIN migration owner, ai_studio_app least-privilege, ai_studio_approver NOLOGIN approval-only)`
    );

    const host = sock;
    const user = 'postgres';
    const portNumber = Number(port);
    const baselineDbName = 'verify_0006_baseline';
    const failDbName = 'verify_0006_failed_ddl';

    const failConn = await createDatabase(host, portNumber, user, failDbName);
    psqlOk(failConn, ['-f', provisioning.rolesSql]);
    await assertVectorAbsent(failConn, 'fail-db baseline');
    const failMigrate = runOk('bash', [
      join(baselineDir, 'scripts', 'migrate.sh'),
      'up',
      ownerConninfo(failConn)
    ]);
    log(`fail-db baseline 0000-0005 migrate up (as ai_studio_owner): ${failMigrate.stdout.trim().split('\n').slice(-1)[0]}`);

    const mainConn = await createDatabase(host, portNumber, user, baselineDbName);
    psqlOk(mainConn, ['-f', provisioning.rolesSql]);
    await assertVectorAbsent(mainConn, 'fresh main DB');
    const formalMigrate = runOk('bash', [
      join(dbDir, 'scripts', 'migrate.sh'),
      'up',
      ownerConninfo(mainConn)
    ]);
    log(`formal p0-data 0000-0009 migrate up (psql -1 per migration, as ai_studio_owner):\n${formalMigrate.stdout.trim()}`);
    const seedLoad = psqlOk(ownerConninfo(mainConn), ['-f', join(dbDir, 'seeds', 'test_data.sql')]);
    assert.equal(seedLoad.status, 0);
    log(`p0/data ${P0_DATA_COMMIT} fixtures loaded`);

    const client = await connect(host, portNumber, user, baselineDbName);
    clients.push(client);
    const rowsAfterUp = await migrationRows(client);
    assert.equal(rowsAfterUp.length, 10);
    const row0006 = rowsAfterUp.find((row) => row.migration === '0006_scenes_instances');
    const row0007 = rowsAfterUp.find((row) => row.migration === '0007_approval_integrity');
    const row0008 = rowsAfterUp.find((row) => row.migration === '0008_vocabulary_rollback_security');
    const row0009 = rowsAfterUp.find((row) => row.migration === '0009_analysis_candidate_persistence');
    assert.ok(row0006);
    assert.ok(row0007);
    assert.ok(row0008);
    assert.ok(row0009);
    assert.equal(row0006.checksum, upSha, 'schema_migrations checksum must equal p0-data 0006 up file sha256');
    assert.equal(row0007.checksum, up0007Sha, 'schema_migrations checksum must equal p0-data 0007 up file sha256');
    assert.equal(row0008.checksum, up0008Sha, 'schema_migrations checksum must equal p0-data 0008 up file sha256');
    assert.equal(row0009.checksum, up0009Sha, 'schema_migrations checksum must equal p0-data 0009 up file sha256');
    for (const row of rowsAfterUp) {
      assert.equal(
        row.checksum,
        EXPECTED_MIGRATION_UP_SHA256[row.migration],
        `schema_migrations checksum mismatch for ${row.migration}`
      );
    }
    log(`schema_migrations has all 10 formal migrations; 0006=${row0006.checksum}, 0007=${row0007.checksum}, 0008=${row0008.checksum}, 0009=${row0009.checksum}`);
    const statusUp = runOk('bash', [
      join(dbDir, 'scripts', 'migrate.sh'),
      'status',
      ownerConninfo(mainConn)
    ]);
    log(`migrate status after formal up:\n${statusUp.stdout.trim()}`);
    for (const migrationName of Object.keys(EXPECTED_MIGRATION_UP_SHA256)) {
      assert.match(statusUp.stdout, new RegExp(`${migrationName}\\s+applied`));
    }
    assert0006Present(await schemaObjectSnapshot(client));
    assert0007Present(await schema0007Snapshot(client));
    assert0008Present(await schema0008Snapshot(client));
    assert0009Present(await schema0009Snapshot(client));
    const baselineFixtureHashes = await fixtureHashes(client);
    log(`captured fixture hashes after formal 0000-0009 up + fixtures (23 tables)`);
    const baseline0000to0007Migrations = rowsAfterUp.filter(
      (row) => row.migration !== '0008_vocabulary_rollback_security'
    );
    assert.equal(baseline0000to0007Migrations.length, 9);
    const baselineWithout0007Migrations = rowsAfterUp.filter(
      (row) => row.migration !== '0007_approval_integrity'
    );
    assert.equal(baselineWithout0007Migrations.length, 9);
    const legacyCounts = await client.query<{ snapshots: number; captured_null: number; defaults: number; source_refs: number }>(
      `SELECT
         (SELECT count(*)::int FROM source_snapshots) AS snapshots,
         (SELECT count(*)::int FROM source_snapshots WHERE captured_source IS NULL) AS captured_null,
         (SELECT count(*)::int FROM characters WHERE default_costume_version_id IS NOT NULL) AS defaults,
         (SELECT count(*)::int FROM sources WHERE source_reference IS NOT NULL) AS source_refs`
    );
    assert.equal(legacyCounts.rows[0]?.snapshots, 3);
    assert.equal(legacyCounts.rows[0]?.captured_null, 3);
    assert.equal(legacyCounts.rows[0]?.defaults, 0);
    assert.equal(legacyCounts.rows[0]?.source_refs, 0);
    log(`legacy A fixture new columns remain NULL (snapshots=3 captured_null=3 defaults=0 source_refs=0; no backfill)`);
    await assertVectorAbsent(mainConn, 'after formal 0006 up');

    await runAcSuites(dbDir, mainConn, 'first up');

    // Partial rollback: 0009 down transactionally, delete only 0009 migration row.
    const downPartial0009 = psqlOk(ownerConninfo(mainConn), [
      '-1',
      '-f',
      down0009Path,
      '-c',
      "DELETE FROM schema_migrations WHERE migration = '0009_analysis_candidate_persistence';"
    ]);
    assert.equal(downPartial0009.status, 0);
    log('formal 0009 down (partial rollback via psql -1) succeeded');
    assert0009Absent(await schema0009Snapshot(client));
    assert0007Present(await schema0007Snapshot(client));
    assert0008Present(await schema0008Snapshot(client));
    assert0006Present(await schemaObjectSnapshot(client));
    const statusPartial0009 = runOk('bash', [
      join(dbDir, 'scripts', 'migrate.sh'),
      'status',
      ownerConninfo(mainConn)
    ]);
    assert.match(statusPartial0009.stdout, /0009_analysis_candidate_persistence\s+pending/);
    log(`formal 0009 partial down verified: 0009 tables/views/functions gone, 0007/0008 definitions restored, fixture data unchanged\n${statusPartial0009.stdout.trim()}`);
    await assertVectorAbsent(mainConn, 'after 0009 partial down');
    const up0009Again = runOk('bash', [
      join(dbDir, 'scripts', 'migrate.sh'),
      'up',
      ownerConninfo(mainConn)
    ]);
    log(`formal 0009 re-apply via migrate.sh: ${up0009Again.stdout.trim().split('\n').slice(-1)[0]}`);
    assert.equal((await migrationRows(client)).length, 10);
    assert0009Present(await schema0009Snapshot(client));
    assert0007Present(await schema0007Snapshot(client));
    assert0008Present(await schema0008Snapshot(client));
    assertFixtureHashesEqual(await fixtureHashes(client), baselineFixtureHashes, 'after 0009 re-up');

    // Partial rollback: 0008 down transactionally, delete only 0008 migration row.
    const downPartial0008 = psqlOk(ownerConninfo(mainConn), [
      '-1',
      '-f',
      down0008Path,
      '-c',
      "DELETE FROM schema_migrations WHERE migration = '0008_vocabulary_rollback_security';"
    ]);
    assert.equal(downPartial0008.status, 0);
    log('formal 0008 down (partial rollback via psql -1) succeeded');
    assert0008Reverted(await schema0008Snapshot(client));
    assert0007Present(await schema0007Snapshot(client));
    assert0006Present(await schemaObjectSnapshot(client));
    const rowsAfterPartialDown0008 = await migrationRows(client);
    assert.deepEqual(
      rowsAfterPartialDown0008,
      baseline0000to0007Migrations,
      '0000-0007 migration checksums/rows changed after 0008 down'
    );
    assertFixtureHashesEqual(await fixtureHashes(client), baselineFixtureHashes, 'after 0008 partial down');
    const statusPartial0008 = runOk('bash', [
      join(dbDir, 'scripts', 'migrate.sh'),
      'status',
      ownerConninfo(mainConn)
    ]);
    assert.match(statusPartial0008.stdout, /0008_vocabulary_rollback_security\s+pending/);
    log(
      `formal 0008 partial down verified: rollback function reverted to invoker/config null/PUBLIC execute; 0000-0007 checksums and fixture data unchanged\n${statusPartial0008.stdout.trim()}`
    );
    await assertVectorAbsent(mainConn, 'after 0008 partial down');

    // Re-apply 0008 via migrate.sh.
    const up0008Again = runOk('bash', [
      join(dbDir, 'scripts', 'migrate.sh'),
      'up',
      ownerConninfo(mainConn)
    ]);
    log(`formal 0008 re-apply via migrate.sh: ${up0008Again.stdout.trim().split('\n').slice(-1)[0]}`);
    assert.equal((await migrationRows(client)).length, 10);
    assert0008Present(await schema0008Snapshot(client));

    // Partial rollback: 0007 down transactionally, delete only 0007 migration row (0008 remains).
    const downPartial = psqlOk(ownerConninfo(mainConn), [
      '-1',
      '-f',
      down0007Path,
      '-c',
      "DELETE FROM schema_migrations WHERE migration = '0007_approval_integrity';"
    ]);
    assert.equal(downPartial.status, 0);
    log('formal 0007 down (partial rollback via psql -1) succeeded');
    assert0007Absent(await schema0007Snapshot(client));
    assert0006Present(await schemaObjectSnapshot(client));
    assert0008Present(await schema0008Snapshot(client));
    const rowsAfterPartialDown = await migrationRows(client);
    assert.deepEqual(rowsAfterPartialDown, baselineWithout0007Migrations, 'migration checksums/rows changed after 0007 down');
    assertFixtureHashesEqual(await fixtureHashes(client), baselineFixtureHashes, 'after 0007 partial down');
    const statusPartial = runOk('bash', [
      join(dbDir, 'scripts', 'migrate.sh'),
      'status',
      ownerConninfo(mainConn)
    ]);
    assert.match(statusPartial.stdout, /0007_approval_integrity\s+pending/);
    log(`formal 0007 partial down verified: 0007 triggers/functions/SECURITY DEFINER gone; 0000-0006/0008 checksums, 0006 objects and fixture data unchanged\n${statusPartial.stdout.trim()}`);
    await assertVectorAbsent(mainConn, 'after 0007 partial down');

    // Re-apply 0007 and run AC again.
    const upAgain = runOk('bash', [
      join(dbDir, 'scripts', 'migrate.sh'),
      'up',
      ownerConninfo(mainConn)
    ]);
    log(`formal 0007 re-apply via migrate.sh: ${upAgain.stdout.trim().split('\n').slice(-1)[0]}`);
    assert.equal((await migrationRows(client)).length, 10);
    assert0007Present(await schema0007Snapshot(client));
    assert0008Present(await schema0008Snapshot(client));
    assert0009Present(await schema0009Snapshot(client));
    await runAcSuites(dbDir, mainConn, 'second up');

    // Full down of all ten migrations (0009..0000), verify clean baseline.
    const fullDownBeforeReup = runOk('bash', [
      join(dbDir, 'scripts', 'migrate.sh'),
      'down',
      ownerConninfo(mainConn)
    ]);
    log(`full migrate down (0008..0000):\n${fullDownBeforeReup.stdout.trim()}`);
    const cleanBeforeReup = await client.query<{ tables: number; functions: number; migrations: number }>(
      `SELECT
         (SELECT count(*)::int FROM information_schema.tables
          WHERE table_schema='public' AND table_type='BASE TABLE' AND table_name <> 'schema_migrations') AS tables,
         (SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public') AS functions,
         (SELECT count(*)::int FROM schema_migrations) AS migrations`
    );
    assert.equal(cleanBeforeReup.rows[0]?.tables, 0);
    assert.equal(cleanBeforeReup.rows[0]?.functions, 0);
    assert.equal(cleanBeforeReup.rows[0]?.migrations, 0);
    assert0006Absent(await schemaObjectSnapshot(client));
    assert0007Absent(await schema0007Snapshot(client));
    assert0009Absent(await schema0009Snapshot(client));
    assert.equal(
      Number(
        (
          await client.query<{ count: number }>(
            `SELECT count(*)::int AS count FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
             WHERE n.nspname='public' AND p.proname='ais_rollback_vocabulary_batch'`
          )
        ).rows[0]?.count ?? 0
      ),
      0,
      '0008 rollback function must be gone after full down'
    );
    await assertVectorAbsent(mainConn, 'after full down before re-up');
    log('full down before re-up clean: 0 base tables (excluding schema_migrations), 0 public functions, 0 schema_migrations rows, 0 vector extensions');

    // Full up of all ten migrations (0000..0009) + fixtures again, then verify 0007/0008 behavior impact.
    const fullUpAgain = runOk('bash', [
      join(dbDir, 'scripts', 'migrate.sh'),
      'up',
      ownerConninfo(mainConn)
    ]);
    log(`full migrate up again (0000..0009, as ai_studio_owner):\n${fullUpAgain.stdout.trim()}`);
    const seedAgain = psqlOk(ownerConninfo(mainConn), ['-f', join(dbDir, 'seeds', 'test_data.sql')]);
    assert.equal(seedAgain.status, 0);
    assert.equal((await migrationRows(client)).length, 10);
    assert0006Present(await schemaObjectSnapshot(client));
    assert0007Present(await schema0007Snapshot(client));
    assert0008Present(await schema0008Snapshot(client));
    assert0009Present(await schema0009Snapshot(client));
    await runAcSuites(dbDir, mainConn, 'full re-up');
    // 0007 impact on B DB behavior: direct deletes of approval-gated rows now blocked
    // (previously gap G-B); approval/rejection functions exist with SECURITY DEFINER.
    await expectSqlError(
      client,
      'DELETE FROM model_rule_versions WHERE id = $1::uuid',
      ['71000000-0000-4000-8000-000000000002'],
      '55000',
      /immutable/
    );
    await expectSqlError(
      client,
      'DELETE FROM layout_template_versions WHERE id = $1::uuid',
      ['81000000-0000-4000-8000-000000000002'],
      '55000',
      /immutable/
    );
    const rejectProbe = await client.query<{ proname: string; prosecdef: boolean }>(
      `SELECT p.proname, p.prosecdef FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname='public' AND p.proname IN ('ais_reject_model_rule_version','ais_reject_layout_template_version')
       ORDER BY p.proname`
    );
    assert.deepEqual(
      rejectProbe.rows.map((row) => [row.proname, row.prosecdef]),
      [
        ['ais_reject_layout_template_version', true],
        ['ais_reject_model_rule_version', true]
      ]
    );
    log('0007 behavior verified: direct DELETE of model_rule_versions/layout_template_versions blocked 55000; reject functions SECURITY DEFINER present');
    log(
      '0008 behavior verified: ais_rollback_vocabulary_batch SECURITY DEFINER with fixed search_path=public, pg_temp; PUBLIC EXECUTE revoked (ai_studio_app false)'
    );

    // -----------------------------------------------------------------------
    // 2) Source frozen values / CHECK / legacy / byte_length octet_length
    // -----------------------------------------------------------------------
    const sourceInsert = await client.query<{ id: string }>(
      `INSERT INTO sources (category, title, provider, provenance_type, personal_authorized, metadata)
       VALUES ('personal_prompt', 'freeze-source', 'verify', 'user_provided', false, '{}'::jsonb)
       RETURNING id`
    );
    const sourceId = sourceInsert.rows[0]?.id;
    assert.ok(sourceId);
    const snapshotBase =
      "INSERT INTO source_snapshots (source_id, version_no, raw_title, raw_content, captured_by, metadata, captured_source) VALUES ($1::uuid, $2, 't', $3, 'verify', '{}'::jsonb, $4::jsonb) RETURNING id";
    const nextVersion = await client.query<{ next: number }>(
      'SELECT coalesce(max(version_no), 0) + 1 AS next FROM source_snapshots WHERE source_id = $1::uuid',
      [sourceId]
    );
    const v = Number(nextVersion.rows[0]?.next ?? 1);
    await expectSqlError(client, snapshotBase, [sourceId, v, 'array probe', JSON.stringify([])], '23514', /captured_source_object/);
    await expectSqlError(client, snapshotBase, [sourceId, v, 'scalar probe', JSON.stringify('scalar')], '23514', /captured_source_object/);
    log('captured_source CHECK rejects array and scalar');
    const frozenObject = { title: 'freeze-source', computed: { boyi_authorization_effective: false, redistribution_allowed: false } };
    const frozenRow = await client.query<{ id: string }>(
      snapshotBase,
      [sourceId, v, 'original text', JSON.stringify(frozenObject)]
    );
    const frozenSnapshotId = frozenRow.rows[0]?.id;
    assert.ok(frozenSnapshotId);
    const frozenStored = await client.query<{ captured_source: any }>(
      'SELECT captured_source FROM source_snapshots WHERE id = $1::uuid',
      [frozenSnapshotId]
    );
    assert.deepEqual(frozenStored.rows[0]?.captured_source, frozenObject);
    await client.query(
      "UPDATE sources SET title = 'mutated source title', provider = 'mutated provider', metadata = '{\"changed\":true}'::jsonb WHERE id = $1::uuid",
      [sourceId]
    );
    const frozenAfterSourceUpdate = await client.query<{ captured_source: any }>(
      'SELECT captured_source FROM source_snapshots WHERE id = $1::uuid',
      [frozenSnapshotId]
    );
    assert.deepEqual(frozenAfterSourceUpdate.rows[0]?.captured_source, frozenObject);
    log('captured_source object persists after mutable sources update (frozen value unchanged)');

    const rawCjkEmoji = '雨夜咖啡館🎨';
    const nextV2 = Number(v) + 1;
    const byteRow = await client.query<{ id: string }>(
      snapshotBase,
      [sourceId, nextV2, rawCjkEmoji, JSON.stringify({ title: 'bytes' })]
    );
    const byteCheck = await client.query<{ bytes: number; chars: number }>(
      'SELECT octet_length(raw_content)::int AS bytes, char_length(raw_content)::int AS chars FROM source_snapshots WHERE id = $1::uuid',
      [byteRow.rows[0]?.id]
    );
    const expectedBytes = Buffer.byteLength(rawCjkEmoji, 'utf8');
    assert.equal(byteCheck.rows[0]?.bytes, expectedBytes);
    assert.equal(byteCheck.rows[0]?.chars, Array.from(rawCjkEmoji).length);
    assert.notEqual(byteCheck.rows[0]?.bytes, byteCheck.rows[0]?.chars);
    log(`byte_length evidence: raw='${rawCjkEmoji}' octet_length=${byteCheck.rows[0]?.bytes} char_length=${byteCheck.rows[0]?.chars} (utf8 bytes expected=${expectedBytes})`);

    // -----------------------------------------------------------------------
    // 3) Characters / 8 isolated instances / immutability / version refs
    // -----------------------------------------------------------------------
    const charA = await createCharacter(client, 'Verify Char A');
    const charB = await createCharacter(client, 'Verify Char B');
    const variantA2 = await addVariant(client, charA.id, 'A v2');
    const variantB2 = await addVariant(client, charB.id, 'B v2');
    const costumeA = await createCostume(client, 'Verify Costume A', [charA.id]);
    const costumeB = await createCostume(client, 'Verify Costume B', [charB.id]);
    const costumeGlobal = await createCostume(client, 'Verify Costume Global');
    const sceneA = await client.query<{ id: string }>("INSERT INTO scenes (title) VALUES ('verify-scene') RETURNING id");
    const sceneId = sceneA.rows[0]?.id;
    assert.ok(sceneId);

    const createdInstances: any[] = [];
    for (let i = 0; i < 8; i += 1) {
      const variantId = i % 2 === 0 ? charA.variantId : variantA2;
      const costumeVersionId = i === 0 ? costumeA.versionId : costumeGlobal.versionId;
      const row = await insertInstance(client, sceneId, charA.id, variantId, costumeVersionId, `action-${i}`, `pos-${i}`, `panel-${i}`);
      createdInstances.push(row);
    }
    assert.equal(new Set(createdInstances.map((row) => row.id)).size, 8);
    assert.equal(createdInstances.filter((row) => row.character_id === charA.id).length, 8);
    log(`8 scene_instances created for same character with distinct stable UUIDs (first=${createdInstances[0]?.id})`);

    const expectedAfterPatch = createdInstances.map((row) => ({ ...row }));
    const patch0 = await client.query(
      `UPDATE scene_instances
       SET appearance_variant_id = $1::uuid, costume_version_id = $2::uuid,
           action = 'patched-action', position = 'patched-pos', panel = 'patched-panel'
       WHERE id = $3::uuid
       RETURNING *`,
      [variantA2, costumeGlobal.versionId, createdInstances[0]?.id]
    );
    assert.equal(patch0.rows[0]?.appearance_variant_id, variantA2);
    assert.equal(patch0.rows[0]?.costume_version_id, costumeGlobal.versionId);
    expectedAfterPatch[0] = patch0.rows[0];
    const patch1 = await client.query(
      "UPDATE scene_instances SET action = 'only-action-changed' WHERE id = $1::uuid RETURNING *",
      [createdInstances[1]?.id]
    );
    expectedAfterPatch[1] = patch1.rows[0];
    const currentAfterPatches = await client.query('SELECT * FROM scene_instances WHERE scene_id = $1::uuid ORDER BY created_at, id', [sceneId]);
    assert.deepEqual(currentAfterPatches.rows, expectedAfterPatch);
    log('PATCH of instances #1/#2 leaves other 6 instances unchanged (same-character variant/costume/actions isolated)');

    const delete2 = await client.query('DELETE FROM scene_instances WHERE id = $1::uuid RETURNING id', [createdInstances[2]?.id]);
    assert.equal(delete2.rowCount, 1);
    const remaining = await client.query('SELECT * FROM scene_instances WHERE scene_id = $1::uuid ORDER BY created_at, id', [sceneId]);
    assert.equal(remaining.rows.length, 7);
    const expectedRemaining = expectedAfterPatch.filter((row) => row.id !== createdInstances[2]?.id);
    assert.deepEqual(remaining.rows, expectedRemaining);
    log('DELETE instance #3 removes only that UUID; remaining 7 unchanged');

    const targetId = createdInstances[3]?.id;
    await expectSqlError(
      client,
      "UPDATE scene_instances SET id = gen_random_uuid() WHERE id = $1::uuid",
      [targetId],
      '55000',
      /immutable/
    );
    await expectSqlError(
      client,
      "UPDATE scene_instances SET scene_id = gen_random_uuid() WHERE id = $1::uuid",
      [targetId],
      '55000',
      /immutable/
    );
    await expectSqlError(
      client,
      'UPDATE scene_instances SET character_id = $2::uuid WHERE id = $1::uuid',
      [targetId, charB.id],
      '55000',
      /immutable/
    );
    await expectSqlError(
      client,
      "UPDATE scene_instances SET created_at = now() - interval '1 day' WHERE id = $1::uuid",
      [targetId],
      '55000',
      /immutable/
    );
    log('scene_instances UPDATE rejects id/scene_id/character_id/created_at changes (55000)');

    await expectSqlError(
      client,
      `INSERT INTO scene_instances (scene_id, character_id, appearance_variant_id, costume_version_id)
       VALUES ($1::uuid, $2::uuid, $3::uuid, NULL)`,
      [sceneId, charA.id, variantB2],
      '23514',
      /appearance_variant/
    );
    await expectSqlError(
      client,
      'UPDATE scene_instances SET appearance_variant_id = $2::uuid WHERE id = $1::uuid',
      [targetId, variantB2],
      '23514',
      /appearance_variant/
    );
    log('other-character appearance_variant rejected on INSERT and UPDATE');

    await expectSqlError(
      client,
      `INSERT INTO scene_instances (scene_id, character_id, appearance_variant_id, costume_version_id)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid)`,
      [sceneId, charA.id, charA.variantId, costumeB.versionId],
      '23514',
      /not associated with character/
    );
    const globalInstance = await insertInstance(client, sceneId, charA.id, charA.variantId, costumeGlobal.versionId, 'global-costume-ok');
    assert.equal(globalInstance.costume_version_id, costumeGlobal.versionId);
    log('costume with links rejects non-member character; 0-link global costume usable by any character');

    // -----------------------------------------------------------------------
    // 4) Default costume / character_costumes guard / concurrency
    // -----------------------------------------------------------------------
    const setDefaultA = await client.query(
      'UPDATE characters SET default_costume_version_id = $1::uuid WHERE id = $2::uuid RETURNING default_costume_version_id',
      [costumeA.versionId, charA.id]
    );
    assert.equal(setDefaultA.rows[0]?.default_costume_version_id, costumeA.versionId);
    await expectSqlError(
      client,
      'UPDATE characters SET default_costume_version_id = $1::uuid WHERE id = $2::uuid',
      [costumeA.versionId, charB.id],
      '23514',
      /not associated with character/
    );
    log('default costume: same-character linked costume allowed; cross-character rejected');

    const setDefaultGlobalB = await client.query(
      'UPDATE characters SET default_costume_version_id = $1::uuid WHERE id = $2::uuid RETURNING default_costume_version_id',
      [costumeGlobal.versionId, charB.id]
    );
    assert.equal(setDefaultGlobalB.rows[0]?.default_costume_version_id, costumeGlobal.versionId);
    await expectSqlError(
      client,
      'INSERT INTO character_costumes (character_id, costume_id) VALUES ($1::uuid, $2::uuid)',
      [charA.id, costumeGlobal.costumeId],
      '23514',
      /would invalidate/
    );
    await client.query('UPDATE characters SET default_costume_version_id = NULL WHERE id = $1::uuid', [charB.id]);
    log('adding first link to global costume referenced by another character default costume is rejected');

    const directGlobal = await client.query<{ id: string }>(
      'INSERT INTO characters (name, default_costume_version_id) VALUES ($1, $2::uuid) RETURNING id',
      ['direct-global-default', costumeGlobal.versionId]
    );
    assert.ok(directGlobal.rows[0]?.id);
    await expectSqlError(
      client,
      'INSERT INTO characters (name, default_costume_version_id) VALUES ($1, $2::uuid)',
      ['direct-linked-default', costumeA.versionId],
      '23514',
      /not associated with character/
    );
    log('direct characters INSERT with non-NULL default only accepts global costume; linked costume rejected');

    const lastLinkCostume = await createCostume(client, 'Verify Last Link Costume', [charA.id]);
    const deleteLastLink = await client.query(
      'DELETE FROM character_costumes WHERE character_id = $1::uuid AND costume_id = $2::uuid',
      [charA.id, lastLinkCostume.costumeId]
    );
    assert.equal(deleteLastLink.rowCount, 1);
    const linksLeft = await client.query(
      'SELECT count(*)::int AS count FROM character_costumes WHERE costume_id = $1::uuid',
      [lastLinkCostume.costumeId]
    );
    assert.equal(linksLeft.rows[0]?.count, 0);
    const instanceUsingNowGlobal = await insertInstance(
      client,
      sceneId,
      charB.id,
      charB.variantId,
      lastLinkCostume.versionId,
      'after-last-link-delete'
    );
    assert.ok(instanceUsingNowGlobal.id);
    await expectSqlError(
      client,
      'INSERT INTO character_costumes (character_id, costume_id) VALUES ($1::uuid, $2::uuid)',
      [charA.id, lastLinkCostume.costumeId],
      '23514',
      /would invalidate/
    );
    log('deleting last character_costumes link makes costume global; adding first link to referenced global costume rejected');

    // Concurrency interleaving: uncommitted link removal vs instance insert.
    const concurrentCostume = await createCostume(client, 'Verify Concurrent Costume', [charA.id, charB.id]);
    const c1 = await connect(host, portNumber, user, baselineDbName);
    const c2 = await connect(host, portNumber, user, baselineDbName);
    clients.push(c1, c2);
    await c1.query('SET statement_timeout = 5000');
    await c2.query('SET statement_timeout = 5000');
    try {
      await c1.query('BEGIN');
      await c1.query(
        'DELETE FROM character_costumes WHERE character_id = $1::uuid AND costume_id = $2::uuid',
        [charA.id, concurrentCostume.costumeId]
      );
      await c2.query('BEGIN');
      let t2Settled = false;
      let t2Error: any = null;
      const t2Promise = c2
        .query(
          `INSERT INTO scene_instances (scene_id, character_id, appearance_variant_id, costume_version_id)
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid)
           RETURNING id`,
          [sceneId, charA.id, charA.variantId, concurrentCostume.versionId]
        )
        .then(
          () => {
            t2Settled = true;
            return 'ok';
          },
          (error: any) => {
            t2Settled = true;
            t2Error = error;
            return 'error';
          }
        );
      await sleep(300);
      assert.equal(t2Settled, false, 'second transaction must block on costumes row lock');
      await c1.query('COMMIT');
      const outcome = await t2Promise;
      assert.equal(outcome, 'error');
      assert.equal(t2Error?.code, '23514');
      assert.match(t2Error?.message ?? '', /not associated with character|would invalidate/);
      await c2.query('ROLLBACK');
      const insertedByBlocked = await client.query(
        'SELECT count(*)::int AS count FROM scene_instances WHERE scene_id = $1::uuid AND character_id = $2::uuid AND costume_version_id = $3::uuid',
        [sceneId, charA.id, concurrentCostume.versionId]
      );
      assert.equal(insertedByBlocked.rows[0]?.count, 0);
      log('concurrency interleaving: link removal holds costumes row lock; concurrent instance insert waits and is rejected after commit (no missed check/deadlock)');
    } finally {
      await c1.end().catch(() => undefined);
      await c2.end().catch(() => undefined);
      clients.splice(clients.indexOf(c1), 1);
      clients.splice(clients.indexOf(c2), 1);
    }

    // Concurrency interleaving: uncommitted link removal vs default costume update.
    const concurrentDefaultCostume = await createCostume(client, 'Verify Concurrent Default Costume', [charA.id, charB.id]);
    const c3 = await connect(host, portNumber, user, baselineDbName);
    const c4 = await connect(host, portNumber, user, baselineDbName);
    clients.push(c3, c4);
    await c3.query('SET statement_timeout = 5000');
    await c4.query('SET statement_timeout = 5000');
    try {
      await c3.query('BEGIN');
      await c3.query(
        'DELETE FROM character_costumes WHERE character_id = $1::uuid AND costume_id = $2::uuid',
        [charA.id, concurrentDefaultCostume.costumeId]
      );
      await c4.query('BEGIN');
      let t4Settled = false;
      let t4Error: any = null;
      const t4Promise = c4
        .query(
          'UPDATE characters SET default_costume_version_id = $1::uuid WHERE id = $2::uuid',
          [concurrentDefaultCostume.versionId, charA.id]
        )
        .then(
          () => {
            t4Settled = true;
            return 'ok';
          },
          (error: any) => {
            t4Settled = true;
            t4Error = error;
            return 'error';
          }
        );
      await sleep(300);
      assert.equal(t4Settled, false, 'default costume writer must block on costumes row lock');
      await c3.query('COMMIT');
      const outcome4 = await t4Promise;
      assert.equal(outcome4, 'error');
      assert.equal(t4Error?.code, '23514');
      await c4.query('ROLLBACK');
      log('concurrency interleaving: link removal vs default costume write serialized; stale writer rejected after commit');
    } finally {
      await c3.end().catch(() => undefined);
      await c4.end().catch(() => undefined);
      clients.splice(clients.indexOf(c3), 1);
      clients.splice(clients.indexOf(c4), 1);
    }

    // -----------------------------------------------------------------------
    // 5) Snapshot immutability + failed DDL transaction rollback
    // -----------------------------------------------------------------------
    const recipe = await client.query<{ id: string }>("INSERT INTO recipes (title) VALUES ('verify-recipe') RETURNING id");
    const recipeId = recipe.rows[0]?.id;
    assert.ok(recipeId);
    const frozenInstances = [
      {
        instance_id: createdInstances[0]?.id,
        character_id: charA.id,
        appearance_variant_id: charA.variantId,
        costume_version_id: costumeA.versionId,
        action: 'frozen-action',
        panel_index: 0
      }
    ];
    const recipeSnapshot = await client.query<{ id: string; instances: unknown }>(
      `INSERT INTO recipe_snapshots (recipe_id, version_no, title, instances, layout, prompt_text, snapshot_metadata)
       VALUES ($1::uuid, 1, 'verify-snapshot', $2::jsonb, '{}'::jsonb, 'prompt', '{}'::jsonb)
       RETURNING id, instances`,
      [recipeId, JSON.stringify(frozenInstances)]
    );
    const recipeSnapshotId = recipeSnapshot.rows[0]?.id;
    assert.ok(recipeSnapshotId);
    await client.query(
      `INSERT INTO recipe_snapshot_asset_versions (snapshot_id, asset_version_id, role)
       VALUES ($1::uuid, '30000000-0000-4000-8000-000000000002', 'character')`,
      [recipeSnapshotId]
    );
    const recipeBefore = await client.query<{ instances_text: string; pinned: string }>(
      `SELECT rs.instances::text AS instances_text,
              md5(coalesce(string_agg(row_to_json(x)::text, '|' ORDER BY row_to_json(x)::text), '')) AS pinned
       FROM recipe_snapshots rs
       LEFT JOIN recipe_snapshot_asset_versions x ON x.snapshot_id = rs.id
       WHERE rs.id = $1::uuid
       GROUP BY rs.id`,
      [recipeSnapshotId]
    );
    // Mutate scene instance + default costume, then verify frozen snapshot unchanged.
    await client.query("UPDATE scene_instances SET action = 'changed-after-snapshot' WHERE id = $1::uuid", [createdInstances[1]?.id]);
    await client.query("UPDATE characters SET default_costume_version_id = NULL WHERE id = $1::uuid", [charA.id]);
    const recipeAfter = await client.query<{ instances_text: string; pinned: string }>(
      `SELECT rs.instances::text AS instances_text,
              md5(coalesce(string_agg(row_to_json(x)::text, '|' ORDER BY row_to_json(x)::text), '')) AS pinned
       FROM recipe_snapshots rs
       LEFT JOIN recipe_snapshot_asset_versions x ON x.snapshot_id = rs.id
       WHERE rs.id = $1::uuid
       GROUP BY rs.id`,
      [recipeSnapshotId]
    );
    assert.deepEqual(recipeAfter.rows[0], recipeBefore.rows[0]);
    assert.deepEqual(JSON.parse(recipeAfter.rows[0]?.instances_text ?? 'null'), frozenInstances);
    log('recipe_snapshots.instances and recipe_snapshot_asset_versions unchanged after scene/default edits');

    // Failed 0006 DDL transaction rollback on separate failDb (0000-0005 baseline only).
    const failedRun = run('psql', [
      failConn,
      '-X',
      '-v',
      'ON_ERROR_STOP=1',
      '-1',
      '-q',
      '-f',
      up0006Path,
      '-c',
      'SELECT 1 / 0;'
    ]);
    assert.notEqual(failedRun.status, 0, 'intentional DDL transaction failure must exit non-zero');
    log(`intentional 0006 DDL failure exited ${failedRun.status} (${failedRun.stderr.trim().split('\n')[0] ?? ''})`);
    const failClient = await connect(host, portNumber, user, failDbName);
    clients.push(failClient);
    assert0006Absent(await schemaObjectSnapshot(failClient));
    const failSchema = await failClient.query<{ row_count: number; tables: number }>(
      `SELECT
         (SELECT count(*)::int FROM schema_migrations) AS row_count,
         (SELECT count(*)::int FROM information_schema.tables
          WHERE table_schema='public' AND table_type='BASE TABLE' AND table_name NOT IN ('schema_migrations')) AS tables`
    );
    assert.equal(failSchema.rows[0]?.row_count, 6);
    assert.equal(failSchema.rows[0]?.tables, 23, '0000-0005 baseline should retain its 23 tables');
    assert0007Absent(await schema0007Snapshot(failClient));
    log(`failed 0006 DDL transaction rolled back cleanly: schema_migrations rows=${failSchema.rows[0]?.row_count}, no 0006/0007 objects`);
    await assertVectorAbsent(failConn, 'after failed DDL transaction');

    // -----------------------------------------------------------------------
    // Final full migrate down clean (0009..0000)
    // -----------------------------------------------------------------------
    const fullDown = runOk('bash', [
      join(dbDir, 'scripts', 'migrate.sh'),
      'down',
      ownerConninfo(mainConn)
    ]);
    log(`full migrate down:\n${fullDown.stdout.trim()}`);
    const clean = await client.query<{ tables: number; functions: number; migrations: number }>(
      `SELECT
         (SELECT count(*)::int FROM information_schema.tables
          WHERE table_schema='public' AND table_type='BASE TABLE' AND table_name <> 'schema_migrations') AS tables,
         (SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public') AS functions,
         (SELECT count(*)::int FROM schema_migrations) AS migrations`
    );
    assert.equal(clean.rows[0]?.tables, 0);
    assert.equal(clean.rows[0]?.functions, 0);
    assert.equal(clean.rows[0]?.migrations, 0);
    assert0006Absent(await schemaObjectSnapshot(client));
    assert0007Absent(await schema0007Snapshot(client));
    assert0009Absent(await schema0009Snapshot(client));
    await assertVectorAbsent(mainConn, 'after final full down');
    log('final full down clean: 0 base tables (excluding schema_migrations), 0 public functions, 0 schema_migrations rows, 0 vector extensions');

    log(`ALL p0/data ${P0_DATA_COMMIT} 0000-0009 SQL VALIDATIONS PASSED`);
  } finally {
    for (const client of clients) {
      await client.end().catch(() => undefined);
    }
    if (clusterStarted) {
      spawnSync('pg_ctl', ['-D', pgdata, '-m', 'immediate', 'stop'], { stdio: 'ignore', env: baseEnv });
    }
    rmSync(workRoot, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error('[verify-0006] FAILED:', error);
  process.exit(1);
});
