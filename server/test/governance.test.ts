import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { parseGovernanceOperatorsFromEnv } from '../src/services/governance.ts';
import {
  createTestDatabase,
  request,
  startTestServer,
  type TestDatabase,
  type TestServer
} from './helpers.ts';

const TEST_TOKEN = 'governance-test-token-1';
const SECOND_TOKEN = 'governance-test-token-2';
const TRUSTED_ACTOR = 'Trusted Operator One';
const SECOND_ACTOR = 'Trusted Operator Two';

function auth(token: string): { headers: Record<string, string> } {
  return { headers: { Authorization: `Bearer ${token}` } };
}

async function insertPendingRuleVersion(
  server: TestServer,
  kind: 'model_rule' | 'layout_template'
): Promise<string> {
  const admin = server.adminDb;
  const parentId = randomUUID();
  const versionId = randomUUID();
  if (kind === 'model_rule') {
    await admin.query('INSERT INTO model_rules (id, name, description) VALUES ($1::uuid, $2, $3)', [
      parentId,
      'Governance test rule',
      'governance test pending rule'
    ]);
    await admin.query(
      `INSERT INTO model_rule_versions
         (id, rule_id, version_no, model_scope, rule_content, approval_status)
       VALUES ($1::uuid, $2::uuid, 1, 'generic', '{}'::jsonb, 'pending_approval')`,
      [versionId, parentId]
    );
  } else {
    await admin.query(
      'INSERT INTO layout_templates (id, name, description) VALUES ($1::uuid, $2, $3)',
      [parentId, 'Governance test template', 'governance test pending template']
    );
    await admin.query(
      `INSERT INTO layout_template_versions
         (id, template_id, version_no, model_scope, template_definition, approval_status)
       VALUES ($1::uuid, $2::uuid, 1, 'all', '{}'::jsonb, 'pending_approval')`,
      [versionId, parentId]
    );
  }
  return versionId;
}

describe('canonical governance routes: independent approver connection + trusted operator identity', () => {
  let defaultServer: TestServer;
  let invalidApproverServer: TestServer;
  let configuredServer: TestServer;
  let db: TestDatabase;

  before(async () => {
    defaultServer = await startTestServer();
    db = await createTestDatabase();
    configuredServer = await startTestServer({
      databaseConfig: db.databaseConfig,
      governanceDatabaseConfig: db.approverConfig,
      governanceOperators: {
        [TEST_TOKEN]: TRUSTED_ACTOR,
        [SECOND_TOKEN]: SECOND_ACTOR
      }
    });
    // Governance pool intentionally connected as app role (not member of
    // ai_studio_approver): must fail closed 403.
    invalidApproverServer = await startTestServer({
      databaseConfig: db.databaseConfig,
      governanceDatabaseConfig: db.databaseConfig,
      governanceOperators: { [TEST_TOKEN]: TRUSTED_ACTOR }
    });
  });

  after(async () => {
    await defaultServer.close();
    await configuredServer.close();
    await invalidApproverServer.close();
  });

  it('parses server-side operator token maps from env and yields empty map (fail-closed) on invalid config', () => {
    assert.deepEqual(
      parseGovernanceOperatorsFromEnv({
        AI_STUDIO_GOVERNANCE_OPERATORS: JSON.stringify({
          'tok-a': ' Actor A ',
          'tok-b': 'Actor B',
          '': 'ignored',
          'tok-c': ''
        })
      }),
      { 'tok-a': 'Actor A', 'tok-b': 'Actor B' }
    );
    assert.deepEqual(
      parseGovernanceOperatorsFromEnv({
        AI_STUDIO_GOVERNANCE_OPERATOR_TOKEN: 'single-token',
        AI_STUDIO_GOVERNANCE_OPERATOR_ACTOR: 'Single Actor'
      }),
      { 'single-token': 'Single Actor' }
    );
    assert.deepEqual(parseGovernanceOperatorsFromEnv({ AI_STUDIO_GOVERNANCE_OPERATORS: '{bad' }), {});
    assert.deepEqual(parseGovernanceOperatorsFromEnv({}), {});
  });

  it('fails closed 403 when operator identity or approver connection is unset/invalid, with no state change', async () => {
    const batchId = '90000000-0000-4000-8000-000000000011';
    const noIdentity = await request(
      defaultServer.baseUrl,
      'POST',
      `/api/v1/vocabulary-batches/${batchId}/rollback`,
      { reason: 'no operator configured' }
    );
    assert.equal(noIdentity.status, 403, noIdentity.text);
    assert.equal(noIdentity.json.error.code, 'forbidden');
    assert.equal(noIdentity.json.error.details[0].field, 'authorization');

    const anyToken = await request(
      defaultServer.baseUrl,
      'POST',
      `/api/v1/vocabulary-batches/${batchId}/rollback`,
      { reason: 'operator map not configured' },
      auth(TEST_TOKEN)
    );
    assert.equal(anyToken.status, 403, anyToken.text);
    assert.equal(anyToken.json.error.code, 'forbidden');

    // Server has token operators configured but its governance pool is the app
    // role (not ai_studio_approver member): invalid approver connection -> 403.
    const invalidApprover = await request(
      invalidApproverServer.baseUrl,
      'POST',
      `/api/v1/vocabulary-batches/${batchId}/rollback`,
      { reason: 'approver pool invalid' },
      auth(TEST_TOKEN)
    );
    assert.equal(invalidApprover.status, 403, invalidApprover.text);
    assert.equal(invalidApprover.json.error.code, 'forbidden');
    assert.equal(invalidApprover.json.error.details[0].field, 'approver_database_url');
    assert.match(invalidApprover.json.error.message, /not authorized|not member of ai_studio_approver/);

    const batchRow = await defaultServer.adminDb.query(
      'SELECT status, rolled_back_at FROM vocabulary_batches WHERE id = $1::uuid',
      [batchId]
    );
    assert.equal(batchRow.rows[0].status, 'active');
    assert.equal(batchRow.rows[0].rolled_back_at, null);
  });

  it('requires a valid server-side operator token and never trusts actor from request body', async () => {
    const batchId = '90000000-0000-4000-8000-000000000011';
    const missingToken = await request(
      configuredServer.baseUrl,
      'POST',
      `/api/v1/vocabulary-batches/${batchId}/rollback`,
      {}
    );
    assert.equal(missingToken.status, 403, missingToken.text);
    assert.equal(missingToken.json.error.code, 'forbidden');
    assert.equal(missingToken.json.error.details[0].field, 'authorization');

    const unknownToken = await request(
      configuredServer.baseUrl,
      'POST',
      `/api/v1/vocabulary-batches/${batchId}/rollback`,
      {},
      auth('unknown-token')
    );
    assert.equal(unknownToken.status, 403, unknownToken.text);
    assert.equal(unknownToken.json.error.code, 'forbidden');

    // Same-origin / proxy headers and non-Authorization token headers are never
    // trusted as an identity, even when they carry the configured token value.
    const proxyHeadersOnly = await request(
      configuredServer.baseUrl,
      'POST',
      `/api/v1/vocabulary-batches/${batchId}/rollback`,
      {},
      {
        headers: {
          Origin: 'http://127.0.0.1',
          Referer: 'http://127.0.0.1/',
          'X-Forwarded-For': '127.0.0.1',
          'X-Forwarded-Proto': 'https',
          'X-Forwarded-User': TRUSTED_ACTOR,
          'X-Forwarded-Email': 'trusted@example.invalid',
          'X-AI-Studio-Operator-Token': TEST_TOKEN
        }
      }
    );
    assert.equal(proxyHeadersOnly.status, 403, proxyHeadersOnly.text);
    assert.equal(proxyHeadersOnly.json.error.code, 'forbidden');
    assert.equal(proxyHeadersOnly.json.error.details[0].field, 'authorization');

    // Body claims / query token without Authorization: Bearer are not identity.
    const bodyClaimsOnly = await request(
      configuredServer.baseUrl,
      'POST',
      `/api/v1/vocabulary-batches/${batchId}/rollback`,
      {
        authorization: `Bearer ${TEST_TOKEN}`,
        token: TEST_TOKEN,
        operator: TRUSTED_ACTOR,
        actor: 'Body Claim Actor'
      }
    );
    assert.equal(bodyClaimsOnly.status, 403, bodyClaimsOnly.text);
    assert.equal(bodyClaimsOnly.json.error.code, 'forbidden');
    assert.equal(bodyClaimsOnly.json.error.details[0].field, 'authorization');

    const queryTokenOnly = await request(
      configuredServer.baseUrl,
      'POST',
      `/api/v1/vocabulary-batches/${batchId}/rollback?token=${encodeURIComponent(TEST_TOKEN)}`,
      {}
    );
    assert.equal(queryTokenOnly.status, 403, queryTokenOnly.text);
    assert.equal(queryTokenOnly.json.error.code, 'forbidden');

    const bodyActor = await request(
      configuredServer.baseUrl,
      'POST',
      `/api/v1/vocabulary-batches/${batchId}/rollback`,
      { actor: 'Evil Client Supplied Actor', reason: 'must reject actor field' },
      auth(TEST_TOKEN)
    );
    assert.equal(bodyActor.status, 400, bodyActor.text);
    assert.equal(bodyActor.json.error.code, 'validation_error');
    assert.equal(bodyActor.json.error.details[0].field, 'actor');
    assert.equal(bodyActor.json.error.details[0].code, 'unknown_field');

    const batchRow = await configuredServer.adminDb.query(
      'SELECT status, rolled_back_by FROM vocabulary_batches WHERE id = $1::uuid',
      [batchId]
    );
    assert.equal(batchRow.rows[0].status, 'active');
    assert.equal(batchRow.rows[0].rolled_back_by, null);
  });

  it('executes rollback via approver connection only, writing trusted operator actor, idempotently', async () => {
    const batchId = '90000000-0000-4000-8000-000000000011';
    const first = await request(
      configuredServer.baseUrl,
      'POST',
      `/api/v1/vocabulary-batches/${batchId}/rollback`,
      { reason: 'trusted rollback' },
      auth(TEST_TOKEN)
    );
    assert.equal(first.status, 200, first.text);
    assert.equal(first.json.batch_id, batchId);
    assert.equal(first.json.batch_code, 'B-11');
    assert.equal(first.json.rolled_back_entry_count, 2);
    assert.equal(first.json.already_rolled_back, false);
    const batchRow = await configuredServer.adminDb.query(
      'SELECT status, rolled_back_by, rolled_back_at FROM vocabulary_batches WHERE id = $1::uuid',
      [batchId]
    );
    assert.equal(batchRow.rows[0].status, 'rolled_back');
    assert.equal(batchRow.rows[0].rolled_back_by, TRUSTED_ACTOR);
    assert.notEqual(batchRow.rows[0].rolled_back_at, null);
    const entries = await configuredServer.adminDb.query(
      `SELECT is_enabled FROM vocabulary_entries WHERE batch_id = $1::uuid ORDER BY id`,
      [batchId]
    );
    assert.deepEqual(entries.rows.map((r: any) => r.is_enabled), [false, false, false]);

    const second = await request(
      configuredServer.baseUrl,
      'POST',
      `/api/v1/vocabulary-batches/${batchId}/rollback`,
      {},
      auth(SECOND_TOKEN)
    );
    assert.equal(second.status, 200, second.text);
    assert.equal(second.json.already_rolled_back, true);
    assert.equal(second.json.rolled_back_entry_count, 0);
    assert.equal(second.json.rolled_back_at, first.json.rolled_back_at);

    const unknown = await request(
      configuredServer.baseUrl,
      'POST',
      '/api/v1/vocabulary-batches/00000000-0000-4000-8000-000000000000/rollback',
      {},
      auth(TEST_TOKEN)
    );
    assert.equal(unknown.status, 404, unknown.text);
    assert.equal(unknown.json.error.code, 'not_found');

    // Canonical rollback path only (F underscore and C slash variants are not aliases).
    const fPath = await request(
      configuredServer.baseUrl,
      'POST',
      `/api/v1/vocabulary_batches/${batchId}/rollback`,
      {},
      auth(TEST_TOKEN)
    );
    assert.equal(fPath.status, 404);
    const cPath = await request(
      configuredServer.baseUrl,
      'POST',
      `/api/v1/vocabulary/batches/${batchId}/rollback`,
      {},
      auth(TEST_TOKEN)
    );
    assert.equal(cPath.status, 404);
  });

  it('approves/rejects rule versions via approver connection, records trusted actor/events, and enforces conflicts/404', async () => {
    const pendingModelId = await insertPendingRuleVersion(configuredServer, 'model_rule');
    const pendingTemplateId = await insertPendingRuleVersion(configuredServer, 'layout_template');

    const approve = await request(
      configuredServer.baseUrl,
      'POST',
      `/api/v1/rules/${pendingModelId}/approve`,
      { reason: 'approved by trusted operator' },
      auth(TEST_TOKEN)
    );
    assert.equal(approve.status, 200, approve.text);
    assert.deepEqual(
      {
        rule_id: approve.json.rule_id,
        kind: approve.json.kind,
        approval_status: approve.json.approval_status,
        approved_by: approve.json.approved_by
      },
      {
        rule_id: pendingModelId,
        kind: 'model_rule',
        approval_status: 'approved',
        approved_by: TRUSTED_ACTOR
      }
    );
    assert.match(approve.json.approved_at, /^\d{4}-\d{2}-\d{2}T/);

    const versionRow = await configuredServer.adminDb.query(
      'SELECT approval_status, approved_by FROM model_rule_versions WHERE id = $1::uuid',
      [pendingModelId]
    );
    assert.equal(versionRow.rows[0].approval_status, 'approved');
    assert.equal(versionRow.rows[0].approved_by, TRUSTED_ACTOR);
    const eventRow = await configuredServer.adminDb.query(
      `SELECT entity_type, from_status, to_status, actor, reason
       FROM rule_approval_events WHERE entity_id = $1::uuid`,
      [pendingModelId]
    );
    assert.deepEqual(eventRow.rows[0], {
      entity_type: 'model_rule_version',
      from_status: 'pending_approval',
      to_status: 'approved',
      actor: TRUSTED_ACTOR,
      reason: 'approved by trusted operator'
    });

    const repeatApprove = await request(
      configuredServer.baseUrl,
      'POST',
      `/api/v1/rules/${pendingModelId}/approve`,
      {},
      auth(TEST_TOKEN)
    );
    assert.equal(repeatApprove.status, 200, repeatApprove.text);
    assert.equal(repeatApprove.json.approval_status, 'approved');

    const reject = await request(
      configuredServer.baseUrl,
      'POST',
      `/api/v1/rules/${pendingTemplateId}/reject`,
      { reason: 'rejected by second trusted operator' },
      auth(SECOND_TOKEN)
    );
    assert.equal(reject.status, 200, reject.text);
    assert.deepEqual(
      {
        rule_id: reject.json.rule_id,
        kind: reject.json.kind,
        approval_status: reject.json.approval_status,
        approved_at: reject.json.approved_at,
        approved_by: reject.json.approved_by
      },
      {
        rule_id: pendingTemplateId,
        kind: 'layout_template',
        approval_status: 'rejected',
        approved_at: null,
        approved_by: null
      }
    );
    const templateRow = await configuredServer.adminDb.query(
      'SELECT approval_status FROM layout_template_versions WHERE id = $1::uuid',
      [pendingTemplateId]
    );
    assert.equal(templateRow.rows[0].approval_status, 'rejected');
    const rejectEvent = await configuredServer.adminDb.query(
      'SELECT actor, to_status FROM rule_approval_events WHERE entity_id = $1::uuid',
      [pendingTemplateId]
    );
    assert.deepEqual(rejectEvent.rows[0], { actor: SECOND_ACTOR, to_status: 'rejected' });

    const approvalOfRejected = await request(
      configuredServer.baseUrl,
      'POST',
      `/api/v1/rules/${pendingTemplateId}/approve`,
      {},
      auth(TEST_TOKEN)
    );
    assert.equal(approvalOfRejected.status, 409, approvalOfRejected.text);
    assert.equal(approvalOfRejected.json.error.code, 'conflict');

    const rejectionOfApproved = await request(
      configuredServer.baseUrl,
      'POST',
      `/api/v1/rules/${pendingModelId}/reject`,
      {},
      auth(TEST_TOKEN)
    );
    assert.equal(rejectionOfApproved.status, 409, rejectionOfApproved.text);
    assert.equal(rejectionOfApproved.json.error.code, 'conflict');

    const missingAuth = await request(
      configuredServer.baseUrl,
      'POST',
      `/api/v1/rules/${pendingModelId}/approve`,
      {}
    );
    assert.equal(missingAuth.status, 403, missingAuth.text);
    assert.equal(missingAuth.json.error.code, 'forbidden');

    const bodyActor = await request(
      configuredServer.baseUrl,
      'POST',
      `/api/v1/rules/${pendingModelId}/approve`,
      { actor: 'Evil Client Actor' },
      auth(TEST_TOKEN)
    );
    assert.equal(bodyActor.status, 400, bodyActor.text);
    assert.equal(bodyActor.json.error.code, 'validation_error');
    assert.equal(bodyActor.json.error.details[0].field, 'actor');

    const unknown = await request(
      configuredServer.baseUrl,
      'POST',
      '/api/v1/rules/00000000-0000-4000-8000-000000000000/reject',
      {},
      auth(TEST_TOKEN)
    );
    assert.equal(unknown.status, 404, unknown.text);
    assert.equal(unknown.json.error.code, 'not_found');

    // Legacy F /return path is intentionally not part of canonical B API.
    const legacyReturn = await request(
      configuredServer.baseUrl,
      'POST',
      `/api/v1/rules/${pendingModelId}/return`,
      {},
      auth(TEST_TOKEN)
    );
    assert.equal(legacyReturn.status, 404);
    assert.equal(legacyReturn.json.error.code, 'not_found');
  });

  it('denies app role direct governance route calls (403) and direct DB governance/UPDATE sources SQL (42501)', async () => {
    const pendingId = await insertPendingRuleVersion(configuredServer, 'layout_template');
    const appRoute = await request(
      configuredServer.baseUrl,
      'POST',
      `/api/v1/rules/${pendingId}/reject`,
      {}
    );
    assert.equal(appRoute.status, 403, appRoute.text);
    assert.equal(appRoute.json.error.code, 'forbidden');

    await assert.rejects(
      configuredServer.api.db.query(
        `SELECT * FROM ais_reject_layout_template_version($1::uuid, 'app-direct', NULL)`,
        [pendingId]
      ),
      (error: any) => {
        assert.equal(error.code, '42501');
        console.log(`[governance] app direct reject function rejected SQLSTATE ${error.code}: ${error.message}`);
        return true;
      }
    );
    await assert.rejects(
      configuredServer.api.db.query(
        `SELECT * FROM ais_rollback_vocabulary_batch($1::uuid, 'app-direct', NULL)`,
        ['90000000-0000-4000-8000-000000000011']
      ),
      (error: any) => {
        assert.equal(error.code, '42501');
        console.log(`[governance] app direct rollback function rejected SQLSTATE ${error.code}: ${error.message}`);
        return true;
      }
    );
    await assert.rejects(
      configuredServer.api.db.query(
        `UPDATE vocabulary_batches SET status = 'rolled_back', rolled_back_at = now() WHERE id = $1::uuid`,
        ['90000000-0000-4000-8000-000000000011']
      ),
      (error: any) => {
        assert.equal(error.code, '42501');
        return true;
      }
    );
    await assert.rejects(
      configuredServer.api.db.query(
        `UPDATE sources SET title = 'app-must-not-update' WHERE id = $1::uuid`,
        ['10000000-0000-4000-8000-000000000001']
      ),
      (error: any) => {
        assert.equal(error.code, '42501');
        console.log(`[governance] app UPDATE sources rejected SQLSTATE ${error.code}: ${error.message}`);
        return true;
      }
    );
  });
});
