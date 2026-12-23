import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { Client } from 'pg';
import { request, startTestServer, testRoles, type TestServer } from './helpers.ts';

async function insertPendingRuleVersion(
  server: TestServer,
  kind: 'model_rule' | 'layout_template'
): Promise<string> {
  const roles = testRoles();
  const admin = new Client({
    host: process.env.AI_STUDIO_TEST_PGHOST as string,
    port: Number(process.env.AI_STUDIO_TEST_PGPORT),
    user: roles.adminRole,
    database: String(server.databaseConfig.database)
  });
  await admin.connect();
  const parentId = randomUUID();
  const versionId = randomUUID();
  try {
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
  } finally {
    await admin.end();
  }
  return versionId;
}

describe('canonical governance routes: vocabulary rollback and rule approve/reject', () => {
  let server: TestServer;

  before(async () => {
    server = await startTestServer();
  });

  after(async () => {
    await server.close();
  });

  it('rolls back vocabulary batch via canonical /vocabulary-batches/{batch_id}/rollback path, idempotently', async () => {
    const batchId = '90000000-0000-4000-8000-000000000011';
    const first = await request(
      server.baseUrl,
      'POST',
      `/api/v1/vocabulary-batches/${batchId}/rollback`,
      { actor: 'governance-tester', reason: 'G blocker 8 canonical path test' }
    );
    assert.equal(first.status, 200, first.text);
    assert.equal(first.json.batch_id, batchId);
    assert.equal(first.json.batch_code, 'B-11');
    assert.equal(first.json.rolled_back_entry_count, 2);
    assert.equal(first.json.already_rolled_back, false);
    assert.match(first.json.rolled_back_at, /^\d{4}-\d{2}-\d{2}T/);
    const batchRow = await server.api.db.query(
      'SELECT status, rolled_back_at, rolled_back_by FROM vocabulary_batches WHERE id = $1::uuid',
      [batchId]
    );
    assert.equal(batchRow.rows[0].status, 'rolled_back');
    assert.equal(batchRow.rows[0].rolled_back_by, 'governance-tester');
    const entries = await server.api.db.query(
      `SELECT id, is_enabled FROM vocabulary_entries
       WHERE batch_id = $1::uuid ORDER BY id`,
      [batchId]
    );
    assert.deepEqual(
      entries.rows.map((row: any) => row.is_enabled),
      [false, false, false]
    );

    const second = await request(
      server.baseUrl,
      'POST',
      `/api/v1/vocabulary-batches/${batchId}/rollback`,
      {}
    );
    assert.equal(second.status, 200, second.text);
    assert.equal(second.json.already_rolled_back, true);
    assert.equal(second.json.rolled_back_entry_count, 0);
    assert.equal(second.json.rolled_back_at, first.json.rolled_back_at);

    const unknown = await request(
      server.baseUrl,
      'POST',
      '/api/v1/vocabulary-batches/00000000-0000-4000-8000-000000000000/rollback',
      {}
    );
    assert.equal(unknown.status, 404);
    assert.equal(unknown.json.error.code, 'not_found');
    assert.ok(Array.isArray(unknown.json.error.details));

    const badBody = await request(
      server.baseUrl,
      'POST',
      `/api/v1/vocabulary-batches/${batchId}/rollback`,
      { unexpected: true }
    );
    assert.equal(badBody.status, 400);
    assert.equal(badBody.json.error.code, 'validation_error');

    // Canonical rollback path only (F underscore and C slash variants are not aliases).
    const fPath = await request(
      server.baseUrl,
      'POST',
      `/api/v1/vocabulary_batches/${batchId}/rollback`,
      {}
    );
    assert.equal(fPath.status, 404);
    const cPath = await request(
      server.baseUrl,
      'POST',
      `/api/v1/vocabulary/batches/${batchId}/rollback`,
      {}
    );
    assert.equal(cPath.status, 404);
  });

  it('approves and rejects model rule/layout template versions via canonical /rules/{rule_id}/approve|reject', async () => {
    const pendingModelId = await insertPendingRuleVersion(server, 'model_rule');
    const approve = await request(
      server.baseUrl,
      'POST',
      `/api/v1/rules/${pendingModelId}/approve`,
      { actor: 'governance-tester', reason: 'approved in test' }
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
        approved_by: 'governance-tester'
      }
    );
    assert.match(approve.json.approved_at, /^\d{4}-\d{2}-\d{2}T/);
    const versionRow = await server.api.db.query(
      'SELECT approval_status, approved_by FROM model_rule_versions WHERE id = $1::uuid',
      [pendingModelId]
    );
    assert.equal(versionRow.rows[0].approval_status, 'approved');
    assert.equal(versionRow.rows[0].approved_by, 'governance-tester');
    const eventRow = await server.api.db.query(
      `SELECT entity_type, from_status, to_status, actor
       FROM rule_approval_events WHERE entity_id = $1::uuid`,
      [pendingModelId]
    );
    assert.deepEqual(eventRow.rows[0], {
      entity_type: 'model_rule_version',
      from_status: 'pending_approval',
      to_status: 'approved',
      actor: 'governance-tester'
    });
    const repeatApprove = await request(
      server.baseUrl,
      'POST',
      `/api/v1/rules/${pendingModelId}/approve`,
      { actor: 'governance-tester' }
    );
    assert.equal(repeatApprove.status, 200, repeatApprove.text);
    assert.equal(repeatApprove.json.approval_status, 'approved');

    const pendingTemplateId = await insertPendingRuleVersion(server, 'layout_template');
    const reject = await request(
      server.baseUrl,
      'POST',
      `/api/v1/rules/${pendingTemplateId}/reject`,
      { actor: 'governance-tester', reason: 'rejected in test' }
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
    const templateRow = await server.api.db.query(
      'SELECT approval_status FROM layout_template_versions WHERE id = $1::uuid',
      [pendingTemplateId]
    );
    assert.equal(templateRow.rows[0].approval_status, 'rejected');

    const approvalOfRejected = await request(
      server.baseUrl,
      'POST',
      `/api/v1/rules/${pendingTemplateId}/approve`,
      { actor: 'governance-tester' }
    );
    assert.equal(approvalOfRejected.status, 409, approvalOfRejected.text);
    assert.equal(approvalOfRejected.json.error.code, 'conflict');

    const rejectionOfApproved = await request(
      server.baseUrl,
      'POST',
      `/api/v1/rules/${pendingModelId}/reject`,
      { actor: 'governance-tester' }
    );
    assert.equal(rejectionOfApproved.status, 409, rejectionOfApproved.text);
    assert.equal(rejectionOfApproved.json.error.code, 'conflict');

    const missingActor = await request(
      server.baseUrl,
      'POST',
      `/api/v1/rules/${pendingModelId}/approve`,
      {}
    );
    assert.equal(missingActor.status, 400);
    assert.equal(missingActor.json.error.code, 'validation_error');

    const unknown = await request(
      server.baseUrl,
      'POST',
      '/api/v1/rules/00000000-0000-4000-8000-000000000000/reject',
      { actor: 'governance-tester' }
    );
    assert.equal(unknown.status, 404);
    assert.equal(unknown.json.error.code, 'not_found');

    // Legacy F /return path is intentionally not part of the canonical B API.
    const legacyReturn = await request(
      server.baseUrl,
      'POST',
      `/api/v1/rules/${pendingModelId}/return`,
      {}
    );
    assert.equal(legacyReturn.status, 404);
    assert.equal(legacyReturn.json.error.code, 'not_found');
  });
});
