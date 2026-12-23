import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { request, startTestServer, type TestServer } from './helpers.ts';

async function insertPendingRuleVersion(
  server: TestServer,
  kind: 'model_rule' | 'layout_template'
): Promise<string> {
  // DBA contract: owner role performs test fixtures; app only calls API.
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

describe('canonical governance routes under DBA least-privilege grants', () => {
  let server: TestServer;

  before(async () => {
    server = await startTestServer();
  });

  after(async () => {
    await server.close();
  });

  it('exposes the canonical rollback path and validates body, but ai_studio_app has no vocabulary DML (403, no state change)', async () => {
    const batchId = '90000000-0000-4000-8000-000000000011';

    const badBody = await request(
      server.baseUrl,
      'POST',
      `/api/v1/vocabulary-batches/${batchId}/rollback`,
      { unexpected: true }
    );
    assert.equal(badBody.status, 400, badBody.text);
    assert.equal(badBody.json.error.code, 'validation_error');
    assert.ok(Array.isArray(badBody.json.error.details));

    const denied = await request(
      server.baseUrl,
      'POST',
      `/api/v1/vocabulary-batches/${batchId}/rollback`,
      { actor: 'governance-tester', reason: 'least-privilege probe' }
    );
    assert.equal(denied.status, 403, denied.text);
    assert.equal(denied.json.error.code, 'forbidden');
    assert.equal(denied.json.error.details[0].field, 'batch_id');
    const batchRow = await server.adminDb.query(
      'SELECT status, rolled_back_at FROM vocabulary_batches WHERE id = $1::uuid',
      [batchId]
    );
    assert.equal(batchRow.rows[0].status, 'active');
    assert.equal(batchRow.rows[0].rolled_back_at, null);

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

  it('exposes canonical rules approve/reject paths, validates body, and denies app role per DBA approval split (403); no /return route', async () => {
    const pendingModelId = await insertPendingRuleVersion(server, 'model_rule');
    const pendingTemplateId = await insertPendingRuleVersion(server, 'layout_template');

    const missingActor = await request(
      server.baseUrl,
      'POST',
      `/api/v1/rules/${pendingModelId}/approve`,
      {}
    );
    assert.equal(missingActor.status, 400, missingActor.text);
    assert.equal(missingActor.json.error.code, 'validation_error');

    const approveDenied = await request(
      server.baseUrl,
      'POST',
      `/api/v1/rules/${pendingModelId}/approve`,
      { actor: 'governance-tester', reason: 'should be forbidden for app' }
    );
    assert.equal(approveDenied.status, 403, approveDenied.text);
    assert.equal(approveDenied.json.error.code, 'forbidden');
    assert.equal(approveDenied.json.error.details[0].field, 'rule_id');

    const rejectDenied = await request(
      server.baseUrl,
      'POST',
      `/api/v1/rules/${pendingTemplateId}/reject`,
      { actor: 'governance-tester', reason: 'should be forbidden for app' }
    );
    assert.equal(rejectDenied.status, 403, rejectDenied.text);
    assert.equal(rejectDenied.json.error.code, 'forbidden');
    assert.equal(rejectDenied.json.error.details[0].field, 'rule_id');

    const modelRow = await server.adminDb.query(
      'SELECT approval_status FROM model_rule_versions WHERE id = $1::uuid',
      [pendingModelId]
    );
    assert.equal(modelRow.rows[0].approval_status, 'pending_approval');
    const templateRow = await server.adminDb.query(
      'SELECT approval_status FROM layout_template_versions WHERE id = $1::uuid',
      [pendingTemplateId]
    );
    assert.equal(templateRow.rows[0].approval_status, 'pending_approval');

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
