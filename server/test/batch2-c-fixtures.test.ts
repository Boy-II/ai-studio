import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import {
  canonicalJsonStringify,
  computeRequestHash,
  getOutputInputs
} from '../src/services/analysis.ts';
import {
  createTestDatabase,
  request,
  startTestServer,
  type TestDatabase,
  type TestServer
} from './helpers.ts';

const C_COMMIT = 'c11a7905767e887759b1af6387146404ffd17b0d';
const C_FIXTURE_VERSION = 'p0-analysis-batch2-fixtures-v1';
const C_FIXTURE_SHA256 = 'd2c7bc1efb92d2df459d47acee3a337a424f39ca6890b45a05dd519ffff009e3';
const B_OPENAPI_COMMIT = 'ad93826c074260f6d9d3e35ad46873f4e708a593';
const B_OPENAPI_SHA256 = '4534f0d7a5d50b2ef65c18df1518c9fcb016e68c3d9857f8020cde9cf2d61bed';
const A_COMMIT = '6a84f37764ab57aac733fc5dc49da761c5cf0200';
const TOKEN = 'fixture-governance-token';
const ACTOR = 'Fixture Shape Reviewer';

const testDir = dirname(fileURLToPath(import.meta.url));
const cRepoDir = resolve(testDir, '../../../p0-analysis');
const fixturePath =
  process.env.AI_STUDIO_P0_ANALYSIS_FIXTURES ??
  join(cRepoDir, 'analysis/fixtures/batch2-contract-fixtures.json');
const openApiPath = resolve(testDir, '../../contracts/openapi.v1.yaml');
const fixtureRaw = readFileSync(fixturePath, 'utf8');
const fixture = JSON.parse(fixtureRaw) as Record<string, any>;
const fixtureSha = createHash('sha256').update(fixtureRaw, 'utf8').digest('hex');

const FIXTURE_SNAPSHOT_ID = '20000000-0000-4000-8000-000000000101';
const FIXTURE_QUOTE = '雨夜咖啡館😀暖黃燈光\n第三行';
const FIXTURE_SNAPSHOT_CONTENT = `前😀言${FIXTURE_QUOTE}`;
const FIXTURE_BATCH_ID = '90000000-0000-4000-8000-000000000011';

function authHeaders(): { headers: Record<string, string> } {
  return { headers: { Authorization: `Bearer ${TOKEN}` } };
}

function assertFixtureShape(actual: unknown, expected: unknown, path = '$'): void {
  if (expected === null || expected === undefined) {
    assert.notEqual(actual, undefined, `${path} must be present`);
    return;
  }
  // Fixture examples choose non-null values for nullable OpenAPI fields
  // (candidate_id, model_applicability, model_scope, rejection, timestamps...).
  if (actual === null) return;
  if (Array.isArray(expected)) {
    assert.ok(Array.isArray(actual), `${path} must be an array`);
    if (expected.length > 0) {
      for (const item of actual) {
        assertFixtureShape(item, expected[0], `${path}[]`);
      }
    }
    return;
  }
  if (typeof expected === 'object') {
    assert.ok(
      typeof actual === 'object' && actual !== null && !Array.isArray(actual),
      `${path} must be an object`
    );
    assert.deepEqual(
      Object.keys(actual as Record<string, unknown>).sort(),
      Object.keys(expected as Record<string, unknown>).sort(),
      `${path} keys must match C fixture shape`
    );
    for (const key of Object.keys(expected as Record<string, unknown>)) {
      assertFixtureShape(
        (actual as Record<string, unknown>)[key],
        (expected as Record<string, unknown>)[key],
        `${path}.${key}`
      );
    }
    return;
  }
  assert.equal(typeof actual, typeof expected, `${path} primitive type must match C fixture`);
}

function vectorByName(name: string): Record<string, any> {
  const vector = (fixture.hash_vectors as Array<Record<string, any>>).find(
    (candidate) => candidate.name === name
  );
  assert.ok(vector, `fixture vector missing: ${name}`);
  return vector;
}

describe('C c11a790 batch2 contract fixtures against B HTTP+PG', () => {
  let db: TestDatabase;
  let server: TestServer;

  before(async () => {
    db = await createTestDatabase();
    server = await startTestServer({
      databaseConfig: db.databaseConfig,
      governanceDatabaseConfig: db.approverConfig,
      governanceOperators: { [TOKEN]: ACTOR }
    });
    // Deterministic fixture snapshot matching the manual-emoji hash vector
    // (UTF-16 code units: quote starts at 4 and ends at 19).
    assert.equal(FIXTURE_SNAPSHOT_CONTENT.slice(4, 19), FIXTURE_QUOTE);
    await server.adminDb.query(
      `INSERT INTO source_snapshots
         (id, source_id, version_no, raw_title, raw_content, captured_by, metadata)
       VALUES ($1::uuid, '10000000-0000-4000-8000-000000000001'::uuid, 99,
               'batch2 fixture snapshot', $2, 'fixture', '{}'::jsonb)`,
      [FIXTURE_SNAPSHOT_ID, FIXTURE_SNAPSHOT_CONTENT]
    );
    // The fixture llm-provenance vector uses seeded vocabulary batch 900..011;
    // add the 1:1 analysis batch row in this isolated DB only.
    await server.adminDb.query(
      `INSERT INTO analysis_batches (id, mode, status, label)
       VALUES ($1::uuid, 'manual', 'open', 'Batch2 fixture analysis batch')`,
      [FIXTURE_BATCH_ID]
    );
  });

  after(async () => {
    await server.close();
  });

  it('pins C c11a790 fixture SHA/version and verifies canonical JSON and hash vectors', () => {
    assert.equal(fixtureSha, C_FIXTURE_SHA256);
    assert.equal(fixture.fixtures_version, C_FIXTURE_VERSION);
    assert.equal(fixture.generated_from.a_p0_data_commit, A_COMMIT);
    assert.equal(fixture.generated_from.b_openapi_commit, B_OPENAPI_COMMIT);
    assert.equal(fixture.generated_from.b_openapi_sha256, B_OPENAPI_SHA256);
    assert.equal(
      createHash('sha256')
        .update(readFileSync(openApiPath))
        .digest('hex'),
      B_OPENAPI_SHA256,
      'B OpenAPI must remain byte-identical to the blob pinned by C c11a790 contract tests'
    );

    if (existsSync(join(cRepoDir, '.git'))) {
      const pinnedFixture = spawnSync(
        'git',
        ['-C', cRepoDir, 'show', `${C_COMMIT}:analysis/fixtures/batch2-contract-fixtures.json`],
        { encoding: 'utf8' }
      );
      assert.equal(pinnedFixture.status, 0, pinnedFixture.stderr);
      assert.equal(
        createHash('sha256').update(pinnedFixture.stdout, 'utf8').digest('hex'),
        C_FIXTURE_SHA256,
        `C ${C_COMMIT} fixture blob hash mismatch`
      );
      const pinnedHelper = spawnSync(
        'git',
        ['-C', cRepoDir, 'show', `${C_COMMIT}:analysis/src/idempotency.ts`],
        { encoding: 'utf8' }
      );
      assert.equal(pinnedHelper.status, 0, pinnedHelper.stderr);
      assert.match(pinnedHelper.stdout, /computeBatchRequestHash/);
      assert.match(pinnedHelper.stdout, /computeCandidateRequestHash/);
    }

    const vectors = fixture.hash_vectors as Array<Record<string, any>>;
    assert.ok(Array.isArray(vectors) && vectors.length >= 4);
    assert.deepEqual(
      vectors.map((vector) => vector.name),
      [
        'batch_create_chinese_label',
        'batch_create_null_label',
        'candidate_create_manual_emoji_chinese',
        'candidate_create_llm_provenance_null_citation'
      ]
    );
    for (const vector of vectors) {
      assert.equal(
        canonicalJsonStringify(vector.normalized_payload),
        vector.canonical_json,
        `${vector.name} canonical_json`
      );
      assert.equal(
        computeRequestHash(vector.normalized_payload),
        vector.sha256,
        `${vector.name} sha256`
      );
      assert.equal(vector.request_hash, vector.sha256);
      assert.equal(
        Object.prototype.hasOwnProperty.call(vector.normalized_payload, 'idempotency_key'),
        false
      );
      assert.equal(String(vector.canonical_json).includes('idempotency_key'), false);
    }
  });

  it('B HTTP persistence stores the exact C fixture canonical request_hash for batch and candidate idempotency vectors', async () => {
    const batchCn = vectorByName('batch_create_chinese_label');
    const firstBatch = await request(
      server.baseUrl,
      'POST',
      '/api/v1/analysis/batches',
      batchCn.input_payload
    );
    assert.equal(firstBatch.status, 201, firstBatch.text);
    const batchKey = await server.adminDb.query<{ scope: string; request_hash: string; resource_id: string }>(
      `SELECT scope, request_hash, resource_id
         FROM analysis_idempotency_keys
        WHERE scope = $1 AND idempotency_key = $2`,
      [batchCn.scope, batchCn.idempotency_key]
    );
    assert.equal(batchKey.rows.length, 1);
    assert.equal(batchKey.rows[0]!.scope, batchCn.scope);
    assert.equal(batchKey.rows[0]!.request_hash, batchCn.sha256);
    assert.equal(batchKey.rows[0]!.resource_id, firstBatch.json.id);
    const replayBatch = await request(
      server.baseUrl,
      'POST',
      '/api/v1/analysis/batches',
      batchCn.input_payload
    );
    assert.equal(replayBatch.status, 201, replayBatch.text);
    assert.deepEqual(replayBatch.json, firstBatch.json);
    const conflictBatch = await request(
      server.baseUrl,
      'POST',
      '/api/v1/analysis/batches',
      { ...batchCn.input_payload, label: '不同標籤' }
    );
    assert.equal(conflictBatch.status, 409, conflictBatch.text);
    assert.equal(conflictBatch.json.error.code, 'conflict');

    const batchNull = vectorByName('batch_create_null_label');
    const nullBatch = await request(
      server.baseUrl,
      'POST',
      '/api/v1/analysis/batches',
      batchNull.input_payload
    );
    assert.equal(nullBatch.status, 201, nullBatch.text);
    const nullHash = await server.adminDb.query<{ request_hash: string }>(
      `SELECT request_hash FROM analysis_idempotency_keys
        WHERE scope = $1 AND idempotency_key = $2`,
      [batchNull.scope, batchNull.idempotency_key]
    );
    assert.equal(nullHash.rows[0]?.request_hash, batchNull.sha256);

    const manual = vectorByName('candidate_create_manual_emoji_chinese');
    const manualResponse = await request(
      server.baseUrl,
      'POST',
      '/api/v1/analysis/candidates',
      manual.input_payload
    );
    assert.equal(manualResponse.status, 201, manualResponse.text);
    assert.equal(manualResponse.json.status, 'routed_vocabulary');
    const manualKey = await server.adminDb.query<{ scope: string; request_hash: string; resource_id: string }>(
      `SELECT scope, request_hash, resource_id
         FROM analysis_idempotency_keys
        WHERE scope = $1 AND idempotency_key = $2`,
      [manual.scope, manual.idempotency_key]
    );
    assert.equal(manualKey.rows.length, 1);
    assert.equal(manualKey.rows[0]!.scope, manual.scope);
    assert.equal(manualKey.rows[0]!.request_hash, manual.sha256);
    assert.equal(manualKey.rows[0]!.resource_id, manualResponse.json.id);
    const manualReplay = await request(
      server.baseUrl,
      'POST',
      '/api/v1/analysis/candidates',
      manual.input_payload
    );
    assert.equal(manualReplay.status, 201, manualReplay.text);
    assert.deepEqual(manualReplay.json, manualResponse.json);

    const llm = vectorByName('candidate_create_llm_provenance_null_citation');
    const llmResponse = await request(
      server.baseUrl,
      'POST',
      '/api/v1/analysis/candidates',
      llm.input_payload
    );
    assert.equal(llmResponse.status, 201, llmResponse.text);
    assert.equal(llmResponse.json.status, 'returned_pending');
    assert.deepEqual(llmResponse.json.routing, { target: 'none' });
    assert.deepEqual(llmResponse.json.citation, { quote: null, locator: null });
    const llmKey = await server.adminDb.query<{ request_hash: string }>(
      `SELECT request_hash FROM analysis_idempotency_keys
        WHERE scope = $1 AND idempotency_key = $2`,
      [llm.scope, llm.idempotency_key]
    );
    assert.equal(llmKey.rows[0]?.request_hash, llm.sha256);
  });

  it('matches C fixture response shapes for candidates, batches, rollback, rules and enriched output-inputs', async () => {
    const shapes = fixture.shapes as Record<string, any>;

    // returned_pending candidate with full quote_mismatch rejection detail shape.
    const pendingResponse = await request(server.baseUrl, 'POST', '/api/v1/analysis/candidates', {
      snapshot_id: FIXTURE_SNAPSHOT_ID,
      kind: 'vocabulary',
      name: `fixture-pending-${randomUUID().slice(0, 8)}`,
      content: 'Fixture pending content',
      model_applicability: ['generic'],
      citation: { quote: '不相同引文', locator: { start: 4, end: 19 } }
    });
    assert.equal(pendingResponse.status, 201, pendingResponse.text);
    assert.equal(pendingResponse.json.status, 'returned_pending');
    assertFixtureShape(pendingResponse.json, shapes.returned_pending_candidate, 'returned_pending');

    // routed_vocabulary candidate shape.
    const routedResponse = await request(server.baseUrl, 'POST', '/api/v1/analysis/candidates', {
      snapshot_id: FIXTURE_SNAPSHOT_ID,
      kind: 'vocabulary',
      name: `fixture-routed-${randomUUID().slice(0, 8)}`,
      content: 'Fixture routed content',
      model_applicability: ['generic'],
      citation: { quote: FIXTURE_QUOTE, locator: { start: 4, end: 19 } }
    });
    assert.equal(routedResponse.status, 201, routedResponse.text);
    assert.equal(routedResponse.json.status, 'routed_vocabulary');
    assertFixtureShape(routedResponse.json, shapes.routed_vocabulary_candidate, 'routed_vocabulary');

    // pending_approval candidate shape and rule record shape.
    const ruleCandidate = await request(server.baseUrl, 'POST', '/api/v1/analysis/candidates', {
      snapshot_id: FIXTURE_SNAPSHOT_ID,
      kind: 'model_rule',
      name: `fixture-rule-${randomUUID().slice(0, 8)}`,
      content: 'Fixture rule content',
      model_applicability: ['moss'],
      citation: { quote: FIXTURE_QUOTE, locator: { start: 4, end: 19 } }
    });
    assert.equal(ruleCandidate.status, 201, ruleCandidate.text);
    assert.equal(ruleCandidate.json.status, 'pending_approval');
    assertFixtureShape(ruleCandidate.json, shapes.pending_approval_candidate, 'pending_approval');
    const ruleId = ruleCandidate.json.routing.rule_id as string;
    const pendingRule = await request(server.baseUrl, 'GET', `/api/v1/rules/${ruleId}`);
    assert.equal(pendingRule.status, 200, pendingRule.text);
    assertFixtureShape(pendingRule.json, shapes.rule_record_pending, 'rule_pending');
    assert.equal(pendingRule.json.model_scope, 'moss');

    // Batch and rolled-back batch/rollback response shapes.
    const batchResponse = await request(server.baseUrl, 'POST', '/api/v1/analysis/batches', {
      mode: 'manual',
      label: `fixture-batch-${randomUUID().slice(0, 8)}`
    });
    assert.equal(batchResponse.status, 201, batchResponse.text);
    assertFixtureShape(batchResponse.json, shapes.analysis_batch, 'analysis_batch');

    const rollbackBatch = await request(server.baseUrl, 'POST', '/api/v1/analysis/batches', {
      mode: 'manual',
      label: `fixture-rollback-${randomUUID().slice(0, 8)}`
    });
    assert.equal(rollbackBatch.status, 201, rollbackBatch.text);
    const rollbackCandidate = await request(server.baseUrl, 'POST', '/api/v1/analysis/candidates', {
      snapshot_id: FIXTURE_SNAPSHOT_ID,
      batch_id: rollbackBatch.json.id,
      kind: 'vocabulary',
      name: `fixture-rollback-word-${randomUUID().slice(0, 8)}`,
      content: 'Fixture rollback content',
      model_applicability: ['generic'],
      citation: { quote: FIXTURE_QUOTE, locator: { start: 4, end: 19 } }
    });
    assert.equal(rollbackCandidate.status, 201, rollbackCandidate.text);
    assert.equal(rollbackCandidate.json.status, 'routed_vocabulary');
    const rollbackResponse = await request(
      server.baseUrl,
      'POST',
      `/api/v1/vocabulary-batches/${rollbackBatch.json.id}/rollback`,
      { reason: 'Fixture rollback reason' },
      authHeaders()
    );
    assert.equal(rollbackResponse.status, 200, rollbackResponse.text);
    assertFixtureShape(rollbackResponse.json, shapes.rollback_response, 'rollback_response');
    const rolledBackBatch = await request(
      server.baseUrl,
      'GET',
      `/api/v1/analysis/batches/${rollbackBatch.json.id}`
    );
    assert.equal(rolledBackBatch.status, 200, rolledBackBatch.text);
    assertFixtureShape(
      rolledBackBatch.json,
      shapes.analysis_batch_rolled_back,
      'analysis_batch_rolled_back'
    );
    assert.equal(rolledBackBatch.json.rollback.rolled_back_by, ACTOR);

    // Legacy approved rule keeps nullable model_applicability and model_scope.
    const legacyRule = await request(
      server.baseUrl,
      'GET',
      '/api/v1/rules/71000000-0000-4000-8000-000000000002'
    );
    assert.equal(legacyRule.status, 200, legacyRule.text);
    assertFixtureShape(legacyRule.json, shapes.rule_record_legacy_approved, 'legacy_rule');
    assert.equal(legacyRule.json.model_applicability, null);
    assert.equal(legacyRule.json.model_scope, 'anima');

    // Approve then reject through governance; shapes match approved/rejected fixtures.
    const approved = await request(
      server.baseUrl,
      'POST',
      `/api/v1/rules/${ruleId}/approve`,
      { reason: 'fixture approve' },
      authHeaders()
    );
    assert.equal(approved.status, 200, approved.text);
    const approvedRule = await request(server.baseUrl, 'GET', `/api/v1/rules/${ruleId}`);
    assertFixtureShape(approvedRule.json, shapes.rule_record_approved, 'approved_rule');
    assert.equal(approvedRule.json.status, 'approved');
    assert.equal(approvedRule.json.enabled, true);
    assert.equal(approvedRule.json.model_scope, 'moss');

    const rejectedCandidate = await request(server.baseUrl, 'POST', '/api/v1/analysis/candidates', {
      snapshot_id: FIXTURE_SNAPSHOT_ID,
      kind: 'model_rule',
      name: `fixture-rejected-rule-${randomUUID().slice(0, 8)}`,
      content: 'Fixture rejected rule content',
      model_applicability: ['anima'],
      citation: { quote: FIXTURE_QUOTE, locator: { start: 4, end: 19 } }
    });
    assert.equal(rejectedCandidate.status, 201, rejectedCandidate.text);
    const rejectedRuleId = rejectedCandidate.json.routing.rule_id as string;
    const rejected = await request(
      server.baseUrl,
      'POST',
      `/api/v1/rules/${rejectedRuleId}/reject`,
      { reason: 'fixture reject' },
      authHeaders()
    );
    assert.equal(rejected.status, 200, rejected.text);
    const rejectedRule = await request(server.baseUrl, 'GET', `/api/v1/rules/${rejectedRuleId}`);
    assertFixtureShape(rejectedRule.json, shapes.rule_record_rejected, 'rejected_rule');
    assert.equal(rejectedRule.json.status, 'rejected');
    assert.equal(rejectedRule.json.model_scope, 'anima');

    // Output-inputs shape and B-side model_scope enrichment from analysis_rules_api
    // (including legacy null model_applicability + nullable model_scope values).
    const outputMoss = await request(server.baseUrl, 'GET', '/api/v1/output-inputs?model=moss');
    assert.equal(outputMoss.status, 200, outputMoss.text);
    assertFixtureShape(outputMoss.json, shapes.output_inputs, 'output_inputs');
    const rawAOutput = await server.adminDb.query<{ result: any }>(
      "SELECT ais_output_inputs('moss') AS result"
    );
    const rawRules = Array.isArray(rawAOutput.rows[0]?.result?.rules)
      ? rawAOutput.rows[0]!.result.rules
      : [];
    assert.ok(rawRules.length > 0, 'raw A output inputs should contain approved rules');
    const expectedRuleKeys = Object.keys(shapes.output_inputs.rules[0] as Record<string, unknown>).sort();
    const expectedRawKeys = expectedRuleKeys.filter((key) => key !== 'model_scope');
    for (const rawRule of rawRules) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(rawRule, 'model_scope'),
        false,
        'A 0009 ais_output_inputs rules[] is known to omit model_scope'
      );
      assert.deepEqual(
        Object.keys(rawRule as Record<string, unknown>).sort(),
        expectedRawKeys,
        'model_scope is the only missing required output-inputs rule field from A 0009'
      );
    }
    assert.deepEqual(
      outputMoss.json.rules.map((rule: any) => rule.id),
      rawRules.map((rule: any) => rule.id),
      'B enrichment must preserve A rule order'
    );
    for (const rawRule of rawRules) {
      const enriched = outputMoss.json.rules.find((rule: any) => rule.id === rawRule.id);
      assert.ok(enriched);
      for (const [key, value] of Object.entries(rawRule)) {
        if (key === 'model_scope') continue;
        assert.deepEqual(enriched[key], value, `enrichment must preserve A field ${key}`);
      }
    }
    for (const entry of outputMoss.json.vocabulary) {
      assertFixtureShape(entry, shapes.vocabulary_output_entry, 'vocabulary_output_entry');
    }
    for (const rule of outputMoss.json.rules) {
      assertFixtureShape(rule, shapes.output_inputs.rules[0], 'output_inputs.rule');
      assert.ok('model_scope' in rule);
    }
    const enrichedApproved = outputMoss.json.rules.find((rule: any) => rule.id === ruleId);
    assert.ok(enrichedApproved, 'approved moss rule must appear in output-inputs');
    assert.equal(enrichedApproved.model_scope, 'moss');
    assert.equal(enrichedApproved.model_applicability[0], 'moss');

    const outputAnima = await request(server.baseUrl, 'GET', '/api/v1/output-inputs?model=anima');
    assert.equal(outputAnima.status, 200, outputAnima.text);
    const legacyInOutput = outputAnima.json.rules.find(
      (rule: any) => rule.id === '71000000-0000-4000-8000-000000000002'
    );
    assert.ok(legacyInOutput, 'legacy approved rule must remain in output inputs');
    assert.equal(legacyInOutput.model_applicability, null);
    assert.equal(legacyInOutput.model_scope, 'anima');
    for (const rule of outputAnima.json.rules) {
      assertFixtureShape(rule, shapes.output_inputs.rules[0], 'output_inputs.anima.rule');
    }
  });

  it('enriches output-inputs rules[].model_scope for legacy all/specific and new routed rules under NULL and specified models', async () => {
    const shapes = fixture.shapes as Record<string, any>;
    const createApprovedRule = async (
      label: string,
      kind: 'model_rule' | 'layout_template',
      applicability: string[]
    ): Promise<string> => {
      const candidate = await request(server.baseUrl, 'POST', '/api/v1/analysis/candidates', {
        snapshot_id: FIXTURE_SNAPSHOT_ID,
        kind,
        name: `enrich-${label}-${randomUUID().slice(0, 8)}`,
        content: `enrich content ${label}`,
        model_applicability: applicability,
        citation: { quote: FIXTURE_QUOTE, locator: { start: 4, end: 19 } }
      });
      assert.equal(candidate.status, 201, candidate.text);
      assert.equal(candidate.json.status, 'pending_approval');
      const ruleId = candidate.json.routing.rule_id as string;
      const approved = await request(
        server.baseUrl,
        'POST',
        `/api/v1/rules/${ruleId}/approve`,
        { reason: `approve ${label}` },
        authHeaders()
      );
      assert.equal(approved.status, 200, approved.text);
      return ruleId;
    };

    const newMossRuleId = await createApprovedRule('new-moss', 'model_rule', ['moss']);
    const newAllTemplateId = await createApprovedRule('new-all', 'layout_template', ['generic']);

    const assertEveryRuleEnriched = async (
      output: any,
      expectedModel: string | null,
      label: string
    ): Promise<Map<string, any>> => {
      assertFixtureShape(output, shapes.output_inputs, `${label}.output_inputs`);
      assert.equal(output.model_applicability, expectedModel, `${label} model_applicability`);
      assert.ok(Array.isArray(output.rules) && output.rules.length > 0, `${label} rules`);
      const ids = output.rules.map((rule: any) => rule.id);
      const viewRows = await server.adminDb.query<{ id: string; model_scope: string | null }>(
        `SELECT id, model_scope FROM analysis_rules_api WHERE id = ANY($1::uuid[])`,
        [ids]
      );
      const scopeById = new Map(
        viewRows.rows.map((row) => [row.id, row.model_scope === null ? null : row.model_scope])
      );
      const byId = new Map<string, any>();
      for (const rule of output.rules) {
        assert.equal(
          Object.prototype.hasOwnProperty.call(rule, 'model_scope'),
          true,
          `${label} rule ${rule.id} must have model_scope key`
        );
        assert.equal(
          rule.model_scope,
          scopeById.get(rule.id) ?? null,
          `${label} rule ${rule.id} model_scope must equal analysis_rules_api`
        );
        byId.set(rule.id, rule);
      }
      return byId;
    };

    const LEGACY_ANIMA_RULE = '71000000-0000-4000-8000-000000000002';
    const LEGACY_ALL_TEMPLATE = '81000000-0000-4000-8000-000000000002';

    // p_model omitted (NULL = all models).
    const outputNull = await request(server.baseUrl, 'GET', '/api/v1/output-inputs');
    assert.equal(outputNull.status, 200, outputNull.text);
    const nullRules = await assertEveryRuleEnriched(outputNull.json, null, 'null');
    assert.equal(nullRules.get(LEGACY_ANIMA_RULE)?.model_scope, 'anima');
    assert.equal(nullRules.get(LEGACY_ANIMA_RULE)?.model_applicability, null);
    assert.equal(nullRules.get(LEGACY_ALL_TEMPLATE)?.model_scope, 'all');
    assert.equal(nullRules.get(LEGACY_ALL_TEMPLATE)?.model_applicability, null);
    assert.equal(nullRules.get(newMossRuleId)?.model_scope, 'moss');
    assert.deepEqual(nullRules.get(newMossRuleId)?.model_applicability, ['moss']);
    assert.equal(nullRules.get(newAllTemplateId)?.model_scope, 'all');
    assert.deepEqual(nullRules.get(newAllTemplateId)?.model_applicability, ['generic']);

    // Requested model = moss.
    const outputMoss = await request(server.baseUrl, 'GET', '/api/v1/output-inputs?model=moss');
    assert.equal(outputMoss.status, 200, outputMoss.text);
    const mossRules = await assertEveryRuleEnriched(outputMoss.json, 'moss', 'moss');
    assert.equal(mossRules.has(LEGACY_ANIMA_RULE), false);
    assert.equal(mossRules.get(LEGACY_ALL_TEMPLATE)?.model_scope, 'all');
    assert.equal(mossRules.get(newMossRuleId)?.model_scope, 'moss');
    assert.equal(mossRules.get(newAllTemplateId)?.model_scope, 'all');

    // Requested model = anima.
    const outputAnima = await request(server.baseUrl, 'GET', '/api/v1/output-inputs?model=anima');
    assert.equal(outputAnima.status, 200, outputAnima.text);
    const animaRules = await assertEveryRuleEnriched(outputAnima.json, 'anima', 'anima');
    assert.equal(animaRules.get(LEGACY_ANIMA_RULE)?.model_scope, 'anima');
    assert.equal(animaRules.get(LEGACY_ALL_TEMPLATE)?.model_scope, 'all');
    assert.equal(animaRules.has(newMossRuleId), false);
    assert.equal(animaRules.get(newAllTemplateId)?.model_scope, 'all');
  });

  it('output-inputs enrichment fails closed if analysis_rules_api omits a rule id or model_scope column; idempotent when A already includes matching model_scope', async () => {
    const ruleId = '00000000-0000-4000-8000-000000000008';
    const fakeWithScopes = (
      rawRule: Record<string, unknown>,
      viewRow: Record<string, unknown>
    ): any => ({
      async query(sql: string) {
        if (sql.includes('ais_output_inputs')) {
          return {
            rows: [
              {
                result: {
                  model_applicability: 'moss',
                  vocabulary: [],
                  rules: [{ id: ruleId, ...rawRule }]
                }
              }
            ]
          };
        }
        if (sql.includes('analysis_rules_api')) {
          return { rows: [{ id: ruleId, ...viewRow }] };
        }
        throw new Error(`unexpected SQL: ${sql}`);
      }
    });

    const existingScope = await getOutputInputs(
      fakeWithScopes(
        { model_applicability: ['moss'], model_scope: 'moss' },
        { model_scope: 'moss' }
      ),
      new URLSearchParams('model=moss')
    );
    assert.deepEqual((existingScope.rules as any[])[0], {
      id: ruleId,
      model_applicability: ['moss'],
      model_scope: 'moss'
    });

    const nullableScope = await getOutputInputs(
      fakeWithScopes({ model_applicability: null }, { model_scope: null }),
      new URLSearchParams('model=moss')
    );
    assert.deepEqual((nullableScope.rules as any[])[0], {
      id: ruleId,
      model_applicability: null,
      model_scope: null
    });

    await assert.rejects(
      getOutputInputs(
        fakeWithScopes(
          { model_applicability: ['moss'], model_scope: 'anima' },
          { model_scope: 'moss' }
        ),
        new URLSearchParams('model=moss')
      ),
      /model_scope mismatch/
    );
    await assert.rejects(
      getOutputInputs(
        fakeWithScopes(
          { model_applicability: ['moss'], model_scope: 123 },
          { model_scope: 'moss' }
        ),
        new URLSearchParams('model=moss')
      ),
      /non-string\/non-null model_scope/
    );

    const fakeMissingRule = {
      async query(sql: string) {
        if (sql.includes('ais_output_inputs')) {
          return {
            rows: [
              {
                result: {
                  model_applicability: 'moss',
                  vocabulary: [],
                  rules: [{ id: ruleId }]
                }
              }
            ]
          };
        }
        if (sql.includes('analysis_rules_api')) return { rows: [] };
        throw new Error(`unexpected SQL: ${sql}`);
      }
    };
    await assert.rejects(
      getOutputInputs(fakeMissingRule as any, new URLSearchParams('model=moss')),
      /missing from analysis_rules_api/
    );

    const fakeMissingColumn = {
      async query(sql: string) {
        if (sql.includes('ais_output_inputs')) {
          return {
            rows: [
              {
                result: {
                  model_applicability: 'moss',
                  vocabulary: [],
                  rules: [{ id: ruleId }]
                }
              }
            ]
          };
        }
        if (sql.includes('analysis_rules_api')) return { rows: [{ id: ruleId }] };
        throw new Error(`unexpected SQL: ${sql}`);
      }
    };
    await assert.rejects(
      getOutputInputs(fakeMissingColumn as any, new URLSearchParams('model=moss')),
      /did not return model_scope/
    );
  });
});
