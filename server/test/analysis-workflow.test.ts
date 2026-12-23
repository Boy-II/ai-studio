import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import {
  createTestDatabase,
  request,
  startTestServer,
  type TestDatabase,
  type TestServer
} from './helpers.ts';

const TOKEN = 'batch2-governance-token';
const ACTOR = 'Batch2 Reviewer';
const GOVERNANCE_HEADERS = { Authorization: `Bearer ${TOKEN}` };
const UNICODE_CONTENT = '開頭😀原文：角色設定🎨結尾\n第二行：αβγ';
const GOOD_QUOTE = '原文：角色設定🎨';

const CANDIDATE_KEYS = [
  'attempts',
  'batch_id',
  'citation',
  'content',
  'created_at',
  'history',
  'id',
  'kind',
  'model_applicability',
  'name',
  'provenance',
  'rejection',
  'routing',
  'snapshot_id',
  'status',
  'updated_at'
].sort();
const BATCH_KEYS = [
  'batch_code',
  'completed_at',
  'created_at',
  'id',
  'label',
  'mode',
  'rollback',
  'status',
  'updated_at'
].sort();

function authHeaders(): { headers: Record<string, string> } {
  return { headers: { ...GOVERNANCE_HEADERS } };
}

function assertValidationError(response: { status: number; json: any; text: string }): void {
  assert.equal(response.status, 400, response.text);
  assert.equal(response.json.error.code, 'validation_error', response.text);
  assert.equal(typeof response.json.error.message, 'string');
  assert.ok(Array.isArray(response.json.error.details) && response.json.error.details.length > 0);
  for (const detail of response.json.error.details) {
    assert.equal(typeof detail.field, 'string');
    assert.equal(typeof detail.code, 'string');
    assert.equal(typeof detail.message, 'string');
  }
}

function assertConflict(response: { status: number; json: any; text: string }): void {
  assert.equal(response.status, 409, response.text);
  assert.equal(response.json.error.code, 'conflict', response.text);
  assert.ok(Array.isArray(response.json.error.details));
}

function citationFor(content: string, quote: string): { quote: string; locator: { start: number; end: number } } {
  const start = content.indexOf(quote);
  assert.ok(start >= 0, `quote not present: ${quote}`);
  return { quote, locator: { start, end: start + quote.length } };
}

describe('batch 2 analysis workflow with real HTTP and isolated PostgreSQL', () => {
  let db: TestDatabase;
  let server: TestServer;
  let unicodeSnapshotId: string;
  const restart: {
    batchId?: string;
    candidateId?: string;
    vocabularyEntryId?: string;
    ruleId?: string;
    searchQuery?: string;
  } = {};

  async function createSourceSnapshot(
    label: string,
    rawText: string,
    titlePrefix = 'workflow'
  ): Promise<{ sourceId: string; snapshotId: string }> {
    const created = await request(server.baseUrl, 'POST', '/api/v1/sources', {
      title: `${titlePrefix}-${label}-${randomUUID().slice(0, 8)}`,
      category: 'personal_prompt',
      provider: '柏毅',
      source_reference: '批次二測試來源',
      raw_text: rawText
    });
    assert.equal(created.status, 201, created.text);
    return { sourceId: created.json.source.id, snapshotId: created.json.snapshot.id };
  }

  async function createBatch(body: Record<string, unknown>): Promise<any> {
    const response = await request(server.baseUrl, 'POST', '/api/v1/analysis/batches', body);
    assert.equal(response.status, 201, response.text);
    assert.deepEqual(Object.keys(response.json).sort(), BATCH_KEYS);
    return response.json;
  }

  async function createCandidate(body: Record<string, unknown>): Promise<{ response: any; json: any }> {
    const response = await request(server.baseUrl, 'POST', '/api/v1/analysis/candidates', body);
    if (response.status === 201) {
      assert.deepEqual(Object.keys(response.json).sort(), CANDIDATE_KEYS);
    }
    return { response, json: response.json };
  }

  before(async () => {
    db = await createTestDatabase();
    server = await startTestServer({
      databaseConfig: db.databaseConfig,
      governanceDatabaseConfig: db.approverConfig,
      governanceOperators: { [TOKEN]: ACTOR }
    });
    const unicode = await createSourceSnapshot('unicode', UNICODE_CONTENT, 'batch2-unicode');
    unicodeSnapshotId = unicode.snapshotId;
  });

  after(async () => {
    await server.close();
  });

  it('batch lifecycle: create/list/get, open/running -> completed/failed, same-terminal idempotent, cross-terminal 409 zero write, idempotency replay/hash conflict', async () => {
    const label = `批次-${randomUUID().slice(0, 8)}`;
    const manual = await createBatch({ mode: 'manual', label: ` ${label} ` });
    assert.equal(manual.mode, 'manual');
    assert.equal(manual.status, 'open');
    assert.equal(manual.label, label);
    assert.equal(manual.batch_code, label);
    assert.equal(manual.rollback, null);
    assert.equal(manual.completed_at, null);

    const got = await request(server.baseUrl, 'GET', `/api/v1/analysis/batches/${manual.id}`);
    assert.equal(got.status, 200, got.text);
    assert.deepEqual(got.json, manual);
    const listed = await request(server.baseUrl, 'GET', '/api/v1/analysis/batches');
    assert.equal(listed.status, 200, listed.text);
    assert.ok(listed.json.some((row: any) => row.id === manual.id && row.batch_code === label));

    const completed = await request(server.baseUrl, 'POST', `/api/v1/analysis/batches/${manual.id}/complete`);
    assert.equal(completed.status, 200, completed.text);
    assert.equal(completed.json.status, 'completed');
    assert.equal(typeof completed.json.completed_at, 'string');
    const completedReplay = await request(server.baseUrl, 'POST', `/api/v1/analysis/batches/${manual.id}/complete`);
    assert.equal(completedReplay.status, 200, completedReplay.text);
    assert.deepEqual(completedReplay.json, completed.json);
    const failCompleted = await request(server.baseUrl, 'POST', `/api/v1/analysis/batches/${manual.id}/fail`);
    assertConflict(failCompleted);
    const afterConflict = await request(server.baseUrl, 'GET', `/api/v1/analysis/batches/${manual.id}`);
    assert.deepEqual(afterConflict.json, completed.json);

    const running = await createBatch({ mode: 'immediate' });
    assert.equal(running.status, 'running');
    assert.match(running.batch_code, /^B-[0-9a-f]{8}$/);
    const failed = await request(server.baseUrl, 'POST', `/api/v1/analysis/batches/${running.id}/fail`);
    assert.equal(failed.status, 200, failed.text);
    assert.equal(failed.json.status, 'failed');
    assert.equal(failed.json.completed_at, null);
    const failedReplay = await request(server.baseUrl, 'POST', `/api/v1/analysis/batches/${running.id}/fail`);
    assert.equal(failedReplay.status, 200, failedReplay.text);
    assert.deepEqual(failedReplay.json, failed.json);
    const completeFailed = await request(server.baseUrl, 'POST', `/api/v1/analysis/batches/${running.id}/complete`);
    assertConflict(completeFailed);
    assert.deepEqual(
      (await request(server.baseUrl, 'GET', `/api/v1/analysis/batches/${running.id}`)).json,
      failed.json
    );

    const background = await createBatch({ mode: 'background' });
    assert.equal(background.status, 'running');
    assert.equal(
      (await request(server.baseUrl, 'POST', `/api/v1/analysis/batches/${background.id}/complete`)).json.status,
      'completed'
    );

    assertValidationError(
      await request(server.baseUrl, 'POST', '/api/v1/analysis/batches', { mode: 'bogus' })
    );
    assertValidationError(
      await request(server.baseUrl, 'POST', '/api/v1/analysis/batches', { mode: 'manual', actor: 'forged' })
    );
    assert.equal(
      (await request(server.baseUrl, 'POST', '/api/v1/analysis/batches/not-a-uuid/complete')).status,
      400
    );
    assert.equal(
      (await request(server.baseUrl, 'POST', `/api/v1/analysis/batches/${randomUUID()}/complete`)).status,
      404
    );
    assert.equal(
      (await request(server.baseUrl, 'POST', `/api/v1/analysis/batches/${randomUUID()}/fail`)).status,
      404
    );

    const idemKey = `batch-key-${randomUUID()}`;
    const idemLabel = `冪等批次-${randomUUID().slice(0, 8)}`;
    const first = await createBatch({ mode: 'manual', label: idemLabel, idempotency_key: idemKey });
    assert.equal(first.id !== undefined, true);
    assert.equal(first.id.includes(idemKey), false);
    assert.equal(JSON.stringify(first).includes(idemKey), false);
    const replayResponse = await request(server.baseUrl, 'POST', '/api/v1/analysis/batches', {
      mode: 'manual',
      label: idemLabel,
      idempotency_key: idemKey
    });
    assert.equal(replayResponse.status, 201, replayResponse.text);
    assert.deepEqual(replayResponse.json, first);
    const conflictResponse = await request(server.baseUrl, 'POST', '/api/v1/analysis/batches', {
      mode: 'manual',
      label: `${idemLabel}-different`,
      idempotency_key: idemKey
    });
    assertConflict(conflictResponse);
    const afterIdemConflict = await request(server.baseUrl, 'GET', '/api/v1/analysis/batches');
    assert.equal(
      afterIdemConflict.json.filter((row: any) => row.label?.startsWith(idemLabel)).length,
      1
    );

    // Label-derived batch_code is unique (23505 maps to 409 conflict).
    const duplicateLabel = await request(server.baseUrl, 'POST', '/api/v1/analysis/batches', {
      mode: 'manual',
      label: idemLabel
    });
    assertConflict(duplicateLabel);
  });

  it('bad citations are 201 returned_pending with rejection details, zero entries/rules, attempts=1 and history [created, returned_pending]; manual/llm provenance rules and credentials are enforced', async () => {
    const batch = await createBatch({ mode: 'manual' });
    const badCitation = { quote: '錯誤引文', locator: citationFor(UNICODE_CONTENT, GOOD_QUOTE).locator };
    const before = await server.adminDb.query<{ candidates: number; entries: number; rules: number; templates: number }>(
      `SELECT (SELECT count(*)::int FROM analysis_candidates) AS candidates,
              (SELECT count(*)::int FROM vocabulary_entries) AS entries,
              (SELECT count(*)::int FROM model_rule_versions) AS rules,
              (SELECT count(*)::int FROM layout_template_versions) AS templates`
    );
    const created = await createCandidate({
      snapshot_id: unicodeSnapshotId,
      batch_id: batch.id,
      kind: 'vocabulary',
      name: `錯誤引文詞-${randomUUID().slice(0, 8)}`,
      content: '錯引內容',
      model_applicability: ['generic'],
      citation: badCitation,
      provenance: null
    });
    assert.equal(created.response.status, 201, created.response.text);
    assert.equal(created.json.status, 'returned_pending');
    assert.deepEqual(created.json.routing, { target: 'none' });
    assert.equal(created.json.attempts, 1);
    assert.equal(created.json.rejection.code, 'quote_mismatch');
    assert.equal(created.json.rejection.message.length > 0, true);
    assert.deepEqual(created.json.rejection.locator, badCitation.locator);
    assert.equal(created.json.rejection.expected_quote, '錯誤引文');
    assert.equal(typeof created.json.rejection.actual_excerpt, 'string');
    assert.equal(typeof created.json.rejection.first_mismatch_offset, 'number');
    assert.equal(typeof created.json.rejection.source_offset, 'number');
    assert.equal(typeof created.json.rejection.line, 'number');
    assert.equal(typeof created.json.rejection.column, 'number');
    assert.deepEqual(created.json.history.map((event: any) => event.type), ['created', 'returned_pending']);
    assert.deepEqual(created.json.citation, badCitation);
    assert.deepEqual(created.json.provenance, {
      mode: 'manual',
      endpoint_label: null,
      model: null,
      config_version: null,
      called_at: null
    });

    const attemptRows = await server.adminDb.query(
      'SELECT attempt, verified, rejection_code, rejection_detail FROM analysis_citation_attempts WHERE candidate_id = $1::uuid',
      [created.json.id]
    );
    assert.equal(attemptRows.rows.length, 1);
    assert.equal(Number(attemptRows.rows[0].attempt), 1);
    assert.equal(attemptRows.rows[0].verified, false);
    assert.equal(attemptRows.rows[0].rejection_code, 'quote_mismatch');
    assert.equal(attemptRows.rows[0].rejection_detail.expected_quote, '錯誤引文');
    const after = await server.adminDb.query<{ candidates: number; entries: number; rules: number; templates: number }>(
      `SELECT (SELECT count(*)::int FROM analysis_candidates) AS candidates,
              (SELECT count(*)::int FROM vocabulary_entries) AS entries,
              (SELECT count(*)::int FROM model_rule_versions) AS rules,
              (SELECT count(*)::int FROM layout_template_versions) AS templates`
    );
    assert.equal(after.rows[0]?.candidates, (before.rows[0]?.candidates ?? 0) + 1);
    assert.equal(after.rows[0]?.entries, before.rows[0]?.entries);
    assert.equal(after.rows[0]?.rules, before.rows[0]?.rules);
    assert.equal(after.rows[0]?.templates, before.rows[0]?.templates);
    const entryForCandidate = await server.adminDb.query(
      'SELECT count(*)::int AS count FROM vocabulary_entries WHERE candidate_id = $1::uuid',
      [created.json.id]
    );
    assert.equal(entryForCandidate.rows[0].count, 0);

    const missingCitation = await createCandidate({
      snapshot_id: unicodeSnapshotId,
      kind: 'model_rule',
      name: `缺引文規則-${randomUUID().slice(0, 8)}`,
      content: '缺引文內容',
      model_applicability: ['generic'],
      citation: null
    });
    assert.equal(missingCitation.response.status, 201, missingCitation.response.text);
    assert.equal(missingCitation.json.status, 'returned_pending');
    assert.equal(missingCitation.json.rejection.code, 'citation_missing');

    // Manual provenance with LLM fields is rejected 400 with zero writes.
    const countBeforeInvalid = Number(
      (await server.adminDb.query('SELECT count(*)::int AS count FROM analysis_candidates')).rows[0].count
    );
    assertValidationError(
      (
        await createCandidate({
          snapshot_id: unicodeSnapshotId,
          kind: 'vocabulary',
          name: 'manual-bad',
          content: '內容',
          model_applicability: ['generic'],
          citation: citationFor(UNICODE_CONTENT, GOOD_QUOTE),
          provenance: { mode: 'manual', endpoint_label: 'local', model: null, config_version: null, called_at: null }
        })
      ).response
    );
    assertValidationError(
      (
        await createCandidate({
          snapshot_id: unicodeSnapshotId,
          kind: 'vocabulary',
          name: 'llm-missing',
          content: '內容',
          model_applicability: ['generic'],
          citation: citationFor(UNICODE_CONTENT, GOOD_QUOTE),
          provenance: { mode: 'llm', endpoint_label: 'local', model: 'm', config_version: 'v' }
        })
      ).response
    );
    const credentialKey = await createCandidate({
      snapshot_id: unicodeSnapshotId,
      kind: 'vocabulary',
      name: 'credential-key',
      content: '內容',
      model_applicability: ['generic'],
      citation: citationFor(UNICODE_CONTENT, GOOD_QUOTE),
      provenance: { mode: 'manual', api_key: 'sk-secret' }
    });
    assertValidationError(credentialKey.response);
    assert.equal(credentialKey.response.json.error.details[0].field, 'provenance.api_key');
    const credentialValue = await createCandidate({
      snapshot_id: unicodeSnapshotId,
      kind: 'vocabulary',
      name: 'credential-value',
      content: '內容',
      model_applicability: ['generic'],
      citation: citationFor(UNICODE_CONTENT, GOOD_QUOTE),
      provenance: {
        mode: 'llm',
        endpoint_label: 'Bearer secret-token',
        model: 'm',
        config_version: 'v',
        called_at: '2026-12-23T10:00:00Z'
      }
    });
    assertValidationError(credentialValue.response);
    assert.match(credentialValue.response.json.error.details[0].field, /^provenance\./);
    const countAfterInvalid = Number(
      (await server.adminDb.query('SELECT count(*)::int AS count FROM analysis_candidates')).rows[0].count
    );
    assert.equal(countAfterInvalid, countBeforeInvalid);

    // Valid llm provenance stores exactly the canonical five keys.
    const llm = await createCandidate({
      snapshot_id: unicodeSnapshotId,
      kind: 'vocabulary',
      name: `llm詞-${randomUUID().slice(0, 8)}`,
      content: 'LLM 內容',
      model_applicability: ['generic'],
      citation: citationFor(UNICODE_CONTENT, GOOD_QUOTE),
      provenance: {
        mode: 'llm',
        endpoint_label: 'local-stub',
        model: 'muse-test',
        config_version: 'cfg-1',
        called_at: '2026-12-23T10:00:00Z'
      }
    });
    assert.equal(llm.response.status, 201, llm.response.text);
    assert.equal(llm.json.status, 'routed_vocabulary');
    assert.deepEqual(llm.json.provenance, {
      mode: 'llm',
      endpoint_label: 'local-stub',
      model: 'muse-test',
      config_version: 'cfg-1',
      called_at: '2026-12-23T10:00:00Z'
    });
  });

  it('exact UTF-16 citations and omitting batch_id create an implicit manual batch; candidate idempotency scope/hash/replay; duplicate term 409 zero writes', async () => {
    const name = `UTF16詞-${randomUUID().slice(0, 8)}`;
    const body = {
      snapshot_id: unicodeSnapshotId,
      kind: 'vocabulary',
      name,
      content: '角色設定定義',
      model_applicability: ['generic', 'anima'],
      citation: citationFor(UNICODE_CONTENT, GOOD_QUOTE),
      provenance: undefined
    };
    const created = await createCandidate(body);
    assert.equal(created.response.status, 201, created.response.text);
    assert.equal(created.json.status, 'routed_vocabulary');
    assert.equal(created.json.attempts, 1);
    assert.equal(created.json.routing.target, 'vocabulary');
    assert.match(created.json.routing.vocabulary_entry_id, /^[0-9a-f-]{36}$/);
    assert.deepEqual(created.json.history.map((event: any) => event.type), [
      'created',
      'verified',
      'routed_vocabulary'
    ]);
    assert.equal(created.json.rejection, null);
    assert.deepEqual(created.json.model_applicability, ['generic', 'anima']);
    const implicitBatch = await request(
      server.baseUrl,
      'GET',
      `/api/v1/analysis/batches/${created.json.batch_id}`
    );
    assert.equal(implicitBatch.status, 200, implicitBatch.text);
    assert.equal(implicitBatch.json.mode, 'manual');
    assert.equal(implicitBatch.json.status, 'open');
    assert.match(implicitBatch.json.batch_code, /^B-[0-9a-f]{8}$/);
    const entry = await server.adminDb.query<{
      term: string;
      definition: string;
      model_applicability: string[];
      candidate_id: string;
      verification_status: string;
      is_enabled: boolean;
      rolled_back_at: unknown;
    }>(
      `SELECT term, definition, model_applicability, candidate_id, verification_status,
              is_enabled, rolled_back_at
         FROM vocabulary_entries WHERE id = $1::uuid`,
      [created.json.routing.vocabulary_entry_id]
    );
    assert.deepEqual(entry.rows[0], {
      term: name,
      definition: '角色設定定義',
      model_applicability: ['generic', 'anima'],
      candidate_id: created.json.id,
      verification_status: 'verified',
      is_enabled: true,
      rolled_back_at: null
    });
    restart.batchId = created.json.batch_id;
    restart.candidateId = created.json.id;
    restart.vocabularyEntryId = created.json.routing.vocabulary_entry_id;

    // Duplicate term in the same batch: A raises 23505, B maps to 409 and rolls back all writes.
    const beforeDuplicate = await server.adminDb.query<{ candidates: number; attempts: number; events: number }>(
      `SELECT (SELECT count(*)::int FROM analysis_candidates) AS candidates,
              (SELECT count(*)::int FROM analysis_citation_attempts) AS attempts,
              (SELECT count(*)::int FROM analysis_candidate_events) AS events`
    );
    const duplicate = await createCandidate({
      snapshot_id: unicodeSnapshotId,
      batch_id: created.json.batch_id,
      kind: 'vocabulary',
      name,
      content: '重複 term 定義',
      model_applicability: ['generic'],
      citation: citationFor(UNICODE_CONTENT, GOOD_QUOTE)
    });
    assertConflict(duplicate.response);
    const afterDuplicate = await server.adminDb.query<{ candidates: number; attempts: number; events: number }>(
      `SELECT (SELECT count(*)::int FROM analysis_candidates) AS candidates,
              (SELECT count(*)::int FROM analysis_citation_attempts) AS attempts,
              (SELECT count(*)::int FROM analysis_candidate_events) AS events`
    );
    assert.deepEqual(afterDuplicate.rows[0], beforeDuplicate.rows[0]);

    // Idempotency: same key/same canonical request replays 201 identical body;
    // same key/different request conflicts 409; key never echoed.
    const key = `cand-key-${randomUUID()}`;
    const idemName = `冪等詞-${randomUUID().slice(0, 8)}`;
    const idemBody = {
      snapshot_id: unicodeSnapshotId,
      kind: 'vocabulary',
      name: idemName,
      content: '冪等定義',
      model_applicability: ['generic'],
      citation: citationFor(UNICODE_CONTENT, GOOD_QUOTE),
      provenance: null,
      idempotency_key: key
    };
    const first = await createCandidate(idemBody);
    assert.equal(first.response.status, 201, first.response.text);
    assert.equal(first.response.text.includes(key), false);
    const replay = await createCandidate(idemBody);
    assert.equal(replay.response.status, 201, replay.response.text);
    assert.deepEqual(replay.json, first.json);
    const beforeConflict = await server.adminDb.query<{ candidates: number; entries: number; events: number }>(
      `SELECT (SELECT count(*)::int FROM analysis_candidates) AS candidates,
              (SELECT count(*)::int FROM vocabulary_entries) AS entries,
              (SELECT count(*)::int FROM analysis_candidate_events) AS events`
    );
    const different = await createCandidate({
      ...idemBody,
      content: '不同的冪等請求內容'
    });
    assertConflict(different.response);
    const afterConflict = await server.adminDb.query<{ candidates: number; entries: number; events: number }>(
      `SELECT (SELECT count(*)::int FROM analysis_candidates) AS candidates,
              (SELECT count(*)::int FROM vocabulary_entries) AS entries,
              (SELECT count(*)::int FROM analysis_candidate_events) AS events`
    );
    assert.deepEqual(afterConflict.rows[0], beforeConflict.rows[0]);

    const secondSnapshot = await createSourceSnapshot('idem-scope', '第二快照：阿爾法貝塔', 'batch2-idem');
    const sameKeyOtherSnapshot = await createCandidate({
      snapshot_id: secondSnapshot.snapshotId,
      kind: 'vocabulary',
      name: `跨快照冪等詞-${randomUUID().slice(0, 8)}`,
      content: '跨快照定義',
      model_applicability: ['generic'],
      citation: citationFor('第二快照：阿爾法貝塔', '阿爾法貝塔'),
      idempotency_key: key
    });
    assert.equal(sameKeyOtherSnapshot.response.status, 201, sameKeyOtherSnapshot.response.text);
    assert.notEqual(sameKeyOtherSnapshot.json.id, first.json.id);
    assert.equal(sameKeyOtherSnapshot.response.text.includes(key), false);

    // Malformed idempotency key / unknown field.
    assertValidationError(
      (
        await createCandidate({
          ...idemBody,
          idempotency_key: ''
        })
      ).response
    );
    assertValidationError(
      (
        await createCandidate({
          ...idemBody,
          idempotency_key: 'x'.repeat(129)
        })
      ).response
    );
    assertValidationError(
      (
        await createCandidate({
          ...idemBody,
          idempotency_key: `unknown-${randomUUID()}`,
          actor: 'forged'
        })
      ).response
    );
  });

  it('resubmit: failed attempt increments attempts/events only; correction routes exactly once; stale expected_attempts 409 zero write; duplicate route 409 zero write; routed resubmit 409', async () => {
    const uniqueName = `重送詞-${randomUUID().slice(0, 8)}`;
    const created = await createCandidate({
      snapshot_id: unicodeSnapshotId,
      kind: 'vocabulary',
      name: uniqueName,
      content: '重送定義',
      model_applicability: ['generic'],
      citation: { quote: '錯誤引文', locator: citationFor(UNICODE_CONTENT, GOOD_QUOTE).locator }
    });
    assert.equal(created.response.status, 201, created.response.text);
    assert.equal(created.json.status, 'returned_pending');

    const failedResubmit = await request(
      server.baseUrl,
      'POST',
      `/api/v1/analysis/candidates/${created.json.id}/resubmit`,
      { citation: { quote: '仍錯誤', locator: citationFor(UNICODE_CONTENT, GOOD_QUOTE).locator } }
    );
    assert.equal(failedResubmit.status, 200, failedResubmit.text);
    assert.equal(failedResubmit.json.status, 'returned_pending');
    assert.equal(failedResubmit.json.attempts, 2);
    assert.deepEqual(failedResubmit.json.routing, { target: 'none' });
    assert.equal(failedResubmit.json.rejection.code, 'quote_mismatch');
    assert.deepEqual(failedResubmit.json.history.map((event: any) => event.type), [
      'created',
      'returned_pending',
      'resubmitted',
      'returned_pending'
    ]);
    const noEntryYet = await server.adminDb.query(
      'SELECT count(*)::int AS count FROM vocabulary_entries WHERE candidate_id = $1::uuid',
      [created.json.id]
    );
    assert.equal(noEntryYet.rows[0].count, 0);

    const stale = await request(
      server.baseUrl,
      'POST',
      `/api/v1/analysis/candidates/${created.json.id}/resubmit`,
      {
        citation: citationFor(UNICODE_CONTENT, GOOD_QUOTE),
        expected_attempts: 99
      }
    );
    assertConflict(stale);
    const unchanged = await request(
      server.baseUrl,
      'GET',
      `/api/v1/analysis/candidates/${created.json.id}`
    );
    assert.equal(unchanged.status, 200, unchanged.text);
    assert.deepEqual(unchanged.json, failedResubmit.json);

    const corrected = await request(
      server.baseUrl,
      'POST',
      `/api/v1/analysis/candidates/${created.json.id}/resubmit`,
      {
        citation: citationFor(UNICODE_CONTENT, GOOD_QUOTE),
        expected_attempts: 2
      }
    );
    assert.equal(corrected.status, 200, corrected.text);
    assert.equal(corrected.json.status, 'routed_vocabulary');
    assert.equal(corrected.json.attempts, 3);
    assert.equal(corrected.json.rejection, null);
    assert.equal(corrected.json.routing.target, 'vocabulary');
    assert.deepEqual(corrected.json.history.map((event: any) => event.type), [
      'created',
      'returned_pending',
      'resubmitted',
      'returned_pending',
      'resubmitted',
      'verified',
      'routed_vocabulary'
    ]);
    const entries = await server.adminDb.query(
      'SELECT id FROM vocabulary_entries WHERE candidate_id = $1::uuid',
      [created.json.id]
    );
    assert.equal(entries.rows.length, 1);
    assert.equal(entries.rows[0].id, corrected.json.routing.vocabulary_entry_id);
    const attempts = await server.adminDb.query(
      'SELECT attempt, verified FROM analysis_citation_attempts WHERE candidate_id = $1::uuid ORDER BY attempt',
      [created.json.id]
    );
    assert.deepEqual(
      attempts.rows.map((row: any) => [Number(row.attempt), row.verified]),
      [
        [1, false],
        [2, false],
        [3, true]
      ]
    );

    const resubmitRouted = await request(
      server.baseUrl,
      'POST',
      `/api/v1/analysis/candidates/${created.json.id}/resubmit`,
      { citation: citationFor(UNICODE_CONTENT, GOOD_QUOTE) }
    );
    assertConflict(resubmitRouted);
    const stillOne = await server.adminDb.query(
      'SELECT count(*)::int AS count FROM vocabulary_entries WHERE candidate_id = $1::uuid',
      [created.json.id]
    );
    assert.equal(stillOne.rows[0].count, 1);

    // Resubmit conflict due to duplicate term in the same batch must roll back
    // the attempt/event updates as well (zero partial write).
    const batch = await createBatch({ mode: 'manual' });
    const dupName = `重送回滾詞-${randomUUID().slice(0, 8)}`;
    const first = await createCandidate({
      snapshot_id: unicodeSnapshotId,
      batch_id: batch.id,
      kind: 'vocabulary',
      name: dupName,
      content: '第一個',
      model_applicability: ['generic'],
      citation: citationFor(UNICODE_CONTENT, GOOD_QUOTE)
    });
    assert.equal(first.response.status, 201, first.response.text);
    assert.equal(first.json.status, 'routed_vocabulary');
    const second = await createCandidate({
      snapshot_id: unicodeSnapshotId,
      batch_id: batch.id,
      kind: 'vocabulary',
      name: dupName,
      content: '第二個',
      model_applicability: ['generic'],
      citation: { quote: '錯', locator: citationFor(UNICODE_CONTENT, GOOD_QUOTE).locator }
    });
    assert.equal(second.response.status, 201, second.response.text);
    assert.equal(second.json.status, 'returned_pending');
    const beforeDupResubmit = await server.adminDb.query<{ attempts: number; events: number; entries: number }>(
      `SELECT (SELECT count(*)::int FROM analysis_citation_attempts WHERE candidate_id = $1::uuid) AS attempts,
              (SELECT count(*)::int FROM analysis_candidate_events WHERE candidate_id = $1::uuid) AS events,
              (SELECT count(*)::int FROM vocabulary_entries WHERE candidate_id = $1::uuid) AS entries`,
      [second.json.id]
    );
    const dupConflict = await request(
      server.baseUrl,
      'POST',
      `/api/v1/analysis/candidates/${second.json.id}/resubmit`,
      { citation: citationFor(UNICODE_CONTENT, GOOD_QUOTE) }
    );
    assertConflict(dupConflict);
    const afterDupResubmit = await server.adminDb.query<{ attempts: number; events: number; entries: number }>(
      `SELECT (SELECT count(*)::int FROM analysis_citation_attempts WHERE candidate_id = $1::uuid) AS attempts,
              (SELECT count(*)::int FROM analysis_candidate_events WHERE candidate_id = $1::uuid) AS events,
              (SELECT count(*)::int FROM vocabulary_entries WHERE candidate_id = $1::uuid) AS entries`,
      [second.json.id]
    );
    assert.deepEqual(afterDupResubmit.rows[0], beforeDupResubmit.rows[0]);
    const secondNow = await request(
      server.baseUrl,
      'GET',
      `/api/v1/analysis/candidates/${second.json.id}`
    );
    assert.deepEqual(secondNow.json, second.json);
  });

  it('pending list only returns returned_pending and supports candidate filters with validation', async () => {
    const batch = await createBatch({ mode: 'manual' });
    const pending = await createCandidate({
      snapshot_id: unicodeSnapshotId,
      batch_id: batch.id,
      kind: 'layout_template',
      name: `待處理模板-${randomUUID().slice(0, 8)}`,
      content: '待處理內容',
      model_applicability: ['generic'],
      citation: { quote: '錯', locator: { start: 0, end: 1 } }
    });
    assert.equal(pending.json.status, 'returned_pending');
    const routed = await createCandidate({
      snapshot_id: unicodeSnapshotId,
      batch_id: batch.id,
      kind: 'layout_template',
      name: `已路由模板-${randomUUID().slice(0, 8)}`,
      content: '已路由內容',
      model_applicability: ['generic'],
      citation: citationFor(UNICODE_CONTENT, GOOD_QUOTE)
    });
    assert.equal(routed.json.status, 'pending_approval');

    const pendingList = await request(
      server.baseUrl,
      'GET',
      `/api/v1/analysis/pending?batch_id=${batch.id}`
    );
    assert.equal(pendingList.status, 200, pendingList.text);
    assert.ok(Array.isArray(pendingList.json));
    assert.ok(pendingList.json.every((candidate: any) => candidate.status === 'returned_pending'));
    assert.deepEqual(
      pendingList.json.map((candidate: any) => candidate.id),
      [pending.json.id]
    );
    const snapshotPending = await request(
      server.baseUrl,
      'GET',
      `/api/v1/analysis/pending?snapshot_id=${unicodeSnapshotId}`
    );
    assert.equal(snapshotPending.status, 200, snapshotPending.text);
    assert.ok(snapshotPending.json.some((candidate: any) => candidate.id === pending.json.id));
    assert.ok(snapshotPending.json.every((candidate: any) => candidate.status === 'returned_pending'));

    const byStatus = await request(
      server.baseUrl,
      'GET',
      `/api/v1/analysis/candidates?batch_id=${batch.id}&status=pending_approval`
    );
    assert.equal(byStatus.status, 200, byStatus.text);
    assert.deepEqual(
      byStatus.json.map((candidate: any) => candidate.id),
      [routed.json.id]
    );

    assertValidationError(
      await request(server.baseUrl, 'GET', '/api/v1/analysis/candidates?status=bogus')
    );
    assertValidationError(
      await request(server.baseUrl, 'GET', '/api/v1/analysis/candidates?batch_id=bad')
    );
    assertValidationError(
      await request(server.baseUrl, 'GET', '/api/v1/analysis/pending?snapshot_id=bad')
    );
    assert.equal(
      (await request(server.baseUrl, 'GET', `/api/v1/analysis/candidates/${randomUUID()}`)).status,
      404
    );
  });

  it('vocabulary rollback is approver-only, idempotent and vocab-only; rolled_back batch rejects create/resubmit with 409 zero writes; empty batch rollback works', async () => {
    const batch = await createBatch({ mode: 'manual' });
    const routed = await createCandidate({
      snapshot_id: unicodeSnapshotId,
      batch_id: batch.id,
      kind: 'vocabulary',
      name: `回滾詞-${randomUUID().slice(0, 8)}`,
      content: '回滾定義',
      model_applicability: ['generic'],
      citation: citationFor(UNICODE_CONTENT, GOOD_QUOTE)
    });
    assert.equal(routed.json.status, 'routed_vocabulary');
    const entryId = routed.json.routing.vocabulary_entry_id;
    const pending = await createCandidate({
      snapshot_id: unicodeSnapshotId,
      batch_id: batch.id,
      kind: 'vocabulary',
      name: `回滾待處理詞-${randomUUID().slice(0, 8)}`,
      content: '待處理回滾定義',
      model_applicability: ['generic'],
      citation: { quote: '錯', locator: citationFor(UNICODE_CONTENT, GOOD_QUOTE).locator }
    });
    assert.equal(pending.json.status, 'returned_pending');
    const pendingRule = await createCandidate({
      snapshot_id: unicodeSnapshotId,
      batch_id: batch.id,
      kind: 'layout_template',
      name: `回滾批次規則-${randomUUID().slice(0, 8)}`,
      content: '回滾不應影響規則候選',
      model_applicability: ['generic'],
      citation: citationFor(UNICODE_CONTENT, GOOD_QUOTE)
    });
    assert.equal(pendingRule.json.status, 'pending_approval');
    const ruleIdInRollbackBatch = pendingRule.json.routing.rule_id;

    // Missing Authorization fails closed 403; the governance pool/actor are configured.
    const unauthorized = await request(
      server.baseUrl,
      'POST',
      `/api/v1/vocabulary-batches/${batch.id}/rollback`,
      { reason: 'no token' }
    );
    assert.equal(unauthorized.status, 403, unauthorized.text);
    assert.equal(unauthorized.json.error.code, 'forbidden');

    const rolled = await request(
      server.baseUrl,
      'POST',
      `/api/v1/vocabulary-batches/${batch.id}/rollback`,
      { reason: '批次二回滾只動詞彙' },
      authHeaders()
    );
    assert.equal(rolled.status, 200, rolled.text);
    assert.equal(rolled.json.batch_id, batch.id);
    assert.equal(rolled.json.rolled_back_entry_count, 1);
    assert.equal(rolled.json.already_rolled_back, false);
    assert.equal(typeof rolled.json.rolled_back_at, 'string');
    const batchAfter = await request(server.baseUrl, 'GET', `/api/v1/analysis/batches/${batch.id}`);
    assert.equal(batchAfter.status, 200, batchAfter.text);
    assert.equal(batchAfter.json.status, 'open');
    assert.equal(batchAfter.json.rollback.rolled_back_by, ACTOR);
    assert.equal(batchAfter.json.rollback.reason, '批次二回滾只動詞彙');
    assert.deepEqual(batchAfter.json.rollback.vocabulary_entry_ids, [entryId]);
    assert.equal(typeof batchAfter.json.rollback.rolled_back_at, 'string');
    const entryRow = await server.adminDb.query<{ is_enabled: boolean; rolled_back_at: unknown }>(
      'SELECT is_enabled, rolled_back_at FROM vocabulary_entries WHERE id = $1::uuid',
      [entryId]
    );
    assert.equal(entryRow.rows[0]!.is_enabled, false);
    assert.notEqual(entryRow.rows[0]!.rolled_back_at, null);
    const eventCount = await server.adminDb.query(
      "SELECT count(*)::int AS count FROM vocabulary_effective_events WHERE batch_id = $1::uuid AND event_type = 'batch_rolled_back'",
      [batch.id]
    );
    assert.equal(eventCount.rows[0].count, 1);

    const replay = await request(
      server.baseUrl,
      'POST',
      `/api/v1/vocabulary-batches/${batch.id}/rollback`,
      { reason: '再次呼叫' },
      authHeaders()
    );
    assert.equal(replay.status, 200, replay.text);
    assert.equal(replay.json.rolled_back_entry_count, 0);
    assert.equal(replay.json.already_rolled_back, true);
    assert.equal(replay.json.rolled_back_at, rolled.json.rolled_back_at);
    assert.equal(
      (
        await server.adminDb.query(
          "SELECT count(*)::int AS count FROM vocabulary_effective_events WHERE batch_id = $1::uuid AND event_type = 'batch_rolled_back'",
          [batch.id]
        )
      ).rows[0].count,
      1
    );

    // Candidate linked to the routed vocabulary entry keeps its status/routing;
    // rollback only deactivates vocabulary.
    const routedAfter = await request(
      server.baseUrl,
      'GET',
      `/api/v1/analysis/candidates/${routed.json.id}`
    );
    assert.equal(routedAfter.json.status, 'routed_vocabulary');
    assert.equal(routedAfter.json.routing.vocabulary_entry_id, entryId);
    const pendingRuleAfter = await request(
      server.baseUrl,
      'GET',
      `/api/v1/analysis/candidates/${pendingRule.json.id}`
    );
    assert.equal(pendingRuleAfter.json.status, 'pending_approval');
    const ruleAfter = await request(
      server.baseUrl,
      'GET',
      `/api/v1/rules/${ruleIdInRollbackBatch}`
    );
    assert.equal(ruleAfter.status, 200, ruleAfter.text);
    assert.equal(ruleAfter.json.status, 'pending_approval');
    assert.equal(ruleAfter.json.enabled, false);

    const inputAfter = await request(server.baseUrl, 'GET', '/api/v1/output-inputs?model=generic');
    assert.equal(inputAfter.status, 200, inputAfter.text);
    assert.equal(
      inputAfter.json.vocabulary.some((entry: any) => entry.id === entryId),
      false
    );
    assert.ok(
      inputAfter.json.rules.some(
        (rule: any) => rule.id === '81000000-0000-4000-8000-000000000002'
      )
    );

    // Rollback is vocabulary-only: the pending rule candidate can still be
    // approved and then participates in output inputs; candidate sync works.
    const approveInRolledBackBatch = await request(
      server.baseUrl,
      'POST',
      `/api/v1/rules/${ruleIdInRollbackBatch}/approve`,
      { reason: '回滾後仍可核准規則' },
      authHeaders()
    );
    assert.equal(approveInRolledBackBatch.status, 200, approveInRolledBackBatch.text);
    assert.equal(approveInRolledBackBatch.json.approval_status, 'approved');
    const approvedRuleAfterRollback = await request(
      server.baseUrl,
      'GET',
      `/api/v1/output-inputs?model=generic`
    );
    assert.ok(
      approvedRuleAfterRollback.json.rules.some(
        (rule: any) => rule.id === ruleIdInRollbackBatch
      )
    );
    assert.equal(
      approvedRuleAfterRollback.json.vocabulary.some((entry: any) => entry.id === entryId),
      false
    );
    const ruleCandidateAfterApprove = await request(
      server.baseUrl,
      'GET',
      `/api/v1/analysis/candidates/${pendingRule.json.id}`
    );
    assert.equal(ruleCandidateAfterApprove.json.status, 'approved');

    const candidateCountBefore = Number(
      (await server.adminDb.query('SELECT count(*)::int AS count FROM analysis_candidates')).rows[0].count
    );
    const createOnRolledBack = await createCandidate({
      snapshot_id: unicodeSnapshotId,
      batch_id: batch.id,
      kind: 'vocabulary',
      name: `回滾後新候選-${randomUUID().slice(0, 8)}`,
      content: '不應寫入',
      model_applicability: ['generic'],
      citation: citationFor(UNICODE_CONTENT, GOOD_QUOTE)
    });
    assertConflict(createOnRolledBack.response);
    const candidateCountAfter = Number(
      (await server.adminDb.query('SELECT count(*)::int AS count FROM analysis_candidates')).rows[0].count
    );
    assert.equal(candidateCountAfter, candidateCountBefore);

    const pendingBefore = await request(
      server.baseUrl,
      'GET',
      `/api/v1/analysis/candidates/${pending.json.id}`
    );
    const resubmitRolledBack = await request(
      server.baseUrl,
      'POST',
      `/api/v1/analysis/candidates/${pending.json.id}/resubmit`,
      { citation: citationFor(UNICODE_CONTENT, GOOD_QUOTE) }
    );
    assertConflict(resubmitRolledBack);
    const pendingAfter = await request(
      server.baseUrl,
      'GET',
      `/api/v1/analysis/candidates/${pending.json.id}`
    );
    assert.deepEqual(pendingAfter.json, pendingBefore.json);
    const pendingEntryCount = await server.adminDb.query(
      'SELECT count(*)::int AS count FROM vocabulary_entries WHERE candidate_id = $1::uuid',
      [pending.json.id]
    );
    assert.equal(pendingEntryCount.rows[0].count, 0);

    const emptyBatch = await createBatch({ mode: 'manual' });
    const emptyRollback = await request(
      server.baseUrl,
      'POST',
      `/api/v1/vocabulary-batches/${emptyBatch.id}/rollback`,
      { reason: '空批次' },
      authHeaders()
    );
    assert.equal(emptyRollback.status, 200, emptyRollback.text);
    assert.equal(emptyRollback.json.rolled_back_entry_count, 0);
    assert.equal(emptyRollback.json.already_rolled_back, false);
    const emptyBatchAfter = await request(
      server.baseUrl,
      'GET',
      `/api/v1/analysis/batches/${emptyBatch.id}`
    );
    assert.equal(emptyBatchAfter.json.rollback.rolled_back_by, ACTOR);
    assert.deepEqual(emptyBatchAfter.json.rollback.vocabulary_entry_ids, []);
  });

  it('rules API reads analysis_rules_api with legacy compatibility; governance approve/reject sync candidates/idempotency/conflicts; output-inputs isolation and legacy approved retention', async () => {
    // Model rule candidate begins wrong -> resubmit to route a rule version.
    const ruleName = `審核規則-${randomUUID().slice(0, 8)}`;
    const ruleCandidate = await createCandidate({
      snapshot_id: unicodeSnapshotId,
      kind: 'model_rule',
      name: ruleName,
      content: '模型規則內容：先分格再動作',
      model_applicability: ['generic', 'anima'],
      citation: { quote: '錯', locator: citationFor(UNICODE_CONTENT, GOOD_QUOTE).locator }
    });
    assert.equal(ruleCandidate.json.status, 'returned_pending');
    const resubmittedRule = await request(
      server.baseUrl,
      'POST',
      `/api/v1/analysis/candidates/${ruleCandidate.json.id}/resubmit`,
      { citation: citationFor(UNICODE_CONTENT, GOOD_QUOTE) }
    );
    assert.equal(resubmittedRule.status, 200, resubmittedRule.text);
    assert.equal(resubmittedRule.json.status, 'pending_approval');
    assert.equal(resubmittedRule.json.routing.target, 'rule');
    const ruleId = resubmittedRule.json.routing.rule_id;
    const versionRows = await server.adminDb.query(
      'SELECT count(*)::int AS count FROM model_rule_versions WHERE candidate_id = $1::uuid',
      [ruleCandidate.json.id]
    );
    assert.equal(versionRows.rows[0].count, 1);
    assert.equal(
      (
        await request(server.baseUrl, 'GET', `/api/v1/analysis/candidates/${ruleCandidate.json.id}`)
      ).json.routing.rule_id,
      ruleId
    );

    // Layout template pending candidate.
    const templateName = `審核模板-${randomUUID().slice(0, 8)}`;
    const templateCandidate = await createCandidate({
      snapshot_id: unicodeSnapshotId,
      kind: 'layout_template',
      name: templateName,
      content: '版面模板內容',
      model_applicability: ['krea2'],
      citation: citationFor(UNICODE_CONTENT, GOOD_QUOTE)
    });
    assert.equal(templateCandidate.json.status, 'pending_approval');
    const templateId = templateCandidate.json.routing.rule_id;

    const pendingRule = await request(server.baseUrl, 'GET', `/api/v1/rules/${ruleId}`);
    assert.equal(pendingRule.status, 200, pendingRule.text);
    assert.equal(pendingRule.json.id, ruleId);
    assert.equal(pendingRule.json.candidate_id, ruleCandidate.json.id);
    assert.equal(pendingRule.json.snapshot_id, unicodeSnapshotId);
    assert.equal(pendingRule.json.batch_id, ruleCandidate.json.batch_id);
    assert.equal(pendingRule.json.kind, 'model_rule');
    assert.equal(pendingRule.json.name, ruleName);
    assert.equal(pendingRule.json.content, '模型規則內容：先分格再動作');
    assert.deepEqual(pendingRule.json.model_applicability, ['generic', 'anima']);
    assert.equal(pendingRule.json.model_scope, 'all');
    assert.equal(pendingRule.json.status, 'pending_approval');
    assert.equal(pendingRule.json.enabled, false);
    assert.equal(pendingRule.json.approved_by, null);
    assert.equal(pendingRule.json.approved_at, null);
    assert.equal(pendingRule.json.rejected_by, null);
    assert.equal(pendingRule.json.rejected_at, null);
    assert.equal(pendingRule.json.rejection_reason, null);
    assert.equal(typeof pendingRule.json.created_at, 'string');
    assert.equal(typeof pendingRule.json.updated_at, 'string');

    const pendingTemplate = await request(server.baseUrl, 'GET', `/api/v1/rules/${templateId}`);
    assert.equal(pendingTemplate.status, 200, pendingTemplate.text);
    assert.equal(pendingTemplate.json.kind, 'layout_template');
    assert.deepEqual(pendingTemplate.json.model_applicability, ['krea2']);
    assert.equal(pendingTemplate.json.model_scope, 'krea2');
    assert.equal(pendingTemplate.json.status, 'pending_approval');

    // Legacy fixture rules have model_applicability null and keep model_scope.
    const legacyRule = await request(
      server.baseUrl,
      'GET',
      '/api/v1/rules/71000000-0000-4000-8000-000000000002'
    );
    assert.equal(legacyRule.status, 200, legacyRule.text);
    assert.equal(legacyRule.json.candidate_id, null);
    assert.equal(legacyRule.json.snapshot_id, null);
    assert.equal(legacyRule.json.batch_id, null);
    assert.equal(legacyRule.json.model_applicability, null);
    assert.equal(legacyRule.json.model_scope, 'anima');
    assert.equal(legacyRule.json.status, 'approved');
    assert.equal(legacyRule.json.enabled, true);
    assert.equal(
      typeof legacyRule.json.content === 'string' && legacyRule.json.content.length > 0,
      true
    );

    const enabledOnlyBefore = await request(server.baseUrl, 'GET', '/api/v1/rules?enabled_only=true');
    assert.equal(enabledOnlyBefore.status, 200, enabledOnlyBefore.text);
    assert.ok(enabledOnlyBefore.json.every((rule: any) => rule.enabled === true));
    assert.equal(
      enabledOnlyBefore.json.some((rule: any) => rule.id === ruleId || rule.id === templateId),
      false
    );
    const allRules = await request(server.baseUrl, 'GET', '/api/v1/rules');
    assert.equal(allRules.status, 200, allRules.text);
    assert.ok(allRules.json.some((rule: any) => rule.id === ruleId));
    assert.ok(allRules.json.some((rule: any) => rule.id === templateId));
    assert.ok(allRules.json.some((rule: any) => rule.id === '71000000-0000-4000-8000-000000000002'));
    assertValidationError(await request(server.baseUrl, 'GET', '/api/v1/rules?model=bad'));
    assertValidationError(
      await request(server.baseUrl, 'GET', '/api/v1/rules?enabled_only=maybe')
    );
    assert.equal(
      (await request(server.baseUrl, 'GET', `/api/v1/rules/${randomUUID()}`)).status,
      404
    );

    const personaRule = allRules.json.find((rule: any) => rule.id === ruleId);
    const personaTemplate = allRules.json.find((rule: any) => rule.id === templateId);
    assert.equal(personaRule.model_scope, 'all');
    assert.equal(personaTemplate.model_scope, 'krea2');

    const outputsBefore = await request(server.baseUrl, 'GET', '/api/v1/output-inputs');
    assert.equal(outputsBefore.status, 200, outputsBefore.text);
    assert.equal(outputsBefore.json.model_applicability, null);
    assert.equal(
      outputsBefore.json.rules.some((rule: any) => rule.id === ruleId || rule.id === templateId),
      false
    );
    assert.ok(
      outputsBefore.json.rules.some((rule: any) => rule.id === '71000000-0000-4000-8000-000000000002')
    );

    // Approve the model rule via governance route.
    const approved = await request(
      server.baseUrl,
      'POST',
      `/api/v1/rules/${ruleId}/approve`,
      { reason: '核准模型規則' },
      authHeaders()
    );
    assert.equal(approved.status, 200, approved.text);
    assert.deepEqual(approved.json, {
      rule_id: ruleId,
      kind: 'model_rule',
      approval_status: 'approved',
      approved_at: approved.json.approved_at,
      approved_by: ACTOR
    });
    assert.equal(typeof approved.json.approved_at, 'string');
    const ruleApproved = await request(server.baseUrl, 'GET', `/api/v1/rules/${ruleId}`);
    assert.equal(ruleApproved.json.status, 'approved');
    assert.equal(ruleApproved.json.enabled, true);
    assert.equal(ruleApproved.json.approved_by, ACTOR);
    assert.equal(ruleApproved.json.approved_at, approved.json.approved_at);
    const candidateApproved = await request(
      server.baseUrl,
      'GET',
      `/api/v1/analysis/candidates/${ruleCandidate.json.id}`
    );
    assert.equal(candidateApproved.json.status, 'approved');
    assert.equal(candidateApproved.json.attempts, 2);
    assert.equal(candidateApproved.json.rejection, null);
    assert.deepEqual(candidateApproved.json.history.map((event: any) => event.type), [
      'created',
      'returned_pending',
      'resubmitted',
      'verified',
      'routed_rule',
      'approved'
    ]);

    const approveReplay = await request(
      server.baseUrl,
      'POST',
      `/api/v1/rules/${ruleId}/approve`,
      { reason: '重複核准' },
      authHeaders()
    );
    assert.equal(approveReplay.status, 200, approveReplay.text);
    assert.equal(approveReplay.json.approved_at, approved.json.approved_at);
    assert.equal(
      (
        await server.adminDb.query(
          `SELECT count(*)::int AS count FROM analysis_candidate_events
            WHERE candidate_id = $1::uuid AND event_type = 'approved'`,
          [ruleCandidate.json.id]
        )
      ).rows[0].count,
      1
    );
    const rejectApproved = await request(
      server.baseUrl,
      'POST',
      `/api/v1/rules/${ruleId}/reject`,
      { reason: '不可退件' },
      authHeaders()
    );
    assertConflict(rejectApproved);
    assert.equal(
      (await request(server.baseUrl, 'GET', `/api/v1/rules/${ruleId}`)).json.status,
      'approved'
    );
    assert.equal(
      (
        await request(
          server.baseUrl,
          'GET',
          `/api/v1/analysis/candidates/${ruleCandidate.json.id}`
        )
      ).json.status,
      'approved'
    );
    restart.ruleId = ruleId;

    // Reject the layout template candidate; idempotent; no fabricated candidate rejection.
    const rejected = await request(
      server.baseUrl,
      'POST',
      `/api/v1/rules/${templateId}/reject`,
      { reason: '版面不符規格' },
      authHeaders()
    );
    assert.equal(rejected.status, 200, rejected.text);
    assert.equal(rejected.json.approval_status, 'rejected');
    assert.equal(rejected.json.approved_by, null);
    assert.equal(rejected.json.approved_at, null);
    const templateRejected = await request(server.baseUrl, 'GET', `/api/v1/rules/${templateId}`);
    assert.equal(templateRejected.json.status, 'rejected');
    assert.equal(templateRejected.json.enabled, false);
    assert.equal(templateRejected.json.rejected_by, ACTOR);
    assert.equal(typeof templateRejected.json.rejected_at, 'string');
    assert.equal(templateRejected.json.rejection_reason, '版面不符規格');
    const candidateRejected = await request(
      server.baseUrl,
      'GET',
      `/api/v1/analysis/candidates/${templateCandidate.json.id}`
    );
    assert.equal(candidateRejected.json.status, 'rejected');
    assert.equal(candidateRejected.json.rejection, null);
    assert.deepEqual(candidateRejected.json.history.map((event: any) => event.type), [
      'created',
      'verified',
      'routed_rule',
      'rejected'
    ]);
    const rejectReplay = await request(
      server.baseUrl,
      'POST',
      `/api/v1/rules/${templateId}/reject`,
      { reason: '再次退件' },
      authHeaders()
    );
    assert.equal(rejectReplay.status, 200, rejectReplay.text);
    assert.equal(rejectReplay.json.approval_status, 'rejected');
    const templateRejectedReplay = await request(
      server.baseUrl,
      'GET',
      `/api/v1/rules/${templateId}`
    );
    assert.equal(templateRejectedReplay.json.rejected_at, templateRejected.json.rejected_at);
    assert.equal(templateRejectedReplay.json.rejected_by, ACTOR);
    assert.equal(templateRejectedReplay.json.rejection_reason, '版面不符規格');
    assert.equal(
      (
        await server.adminDb.query(
          `SELECT count(*)::int AS count FROM analysis_candidate_events
            WHERE candidate_id = $1::uuid AND event_type = 'rejected'`,
          [templateCandidate.json.id]
        )
      ).rows[0].count,
      1
    );
    const approveRejected = await request(
      server.baseUrl,
      'POST',
      `/api/v1/rules/${templateId}/approve`,
      { reason: '不可核准' },
      authHeaders()
    );
    assertConflict(approveRejected);
    assert.equal(
      (await request(server.baseUrl, 'GET', `/api/v1/rules/${templateId}`)).json.status,
      'rejected'
    );
    assert.equal(
      (
        await request(
          server.baseUrl,
          'GET',
          `/api/v1/analysis/candidates/${templateCandidate.json.id}`
        )
      ).json.status,
      'rejected'
    );

    // Output inputs: approved rule with generic applies to every model; legacy
    // rules use model_scope compatibility; rejected/pending never appear.
    const outputGeneric = await request(server.baseUrl, 'GET', '/api/v1/output-inputs?model=generic');
    assert.equal(outputGeneric.status, 200, outputGeneric.text);
    assert.equal(outputGeneric.json.model_applicability, 'generic');
    assert.ok(outputGeneric.json.rules.some((rule: any) => rule.id === ruleId));
    assert.equal(outputGeneric.json.rules.some((rule: any) => rule.id === templateId), false);
    assert.equal(
      outputGeneric.json.rules.some(
        (rule: any) => rule.id === '71000000-0000-4000-8000-000000000002'
      ),
      false
    );
    assert.ok(
      outputGeneric.json.rules.some(
        (rule: any) => rule.id === '81000000-0000-4000-8000-000000000002'
      )
    );

    const outputAnima = await request(server.baseUrl, 'GET', '/api/v1/output-inputs?model=anima');
    assert.equal(outputAnima.status, 200, outputAnima.text);
    assert.ok(outputAnima.json.rules.some((rule: any) => rule.id === ruleId));
    assert.ok(
      outputAnima.json.rules.some(
        (rule: any) => rule.id === '71000000-0000-4000-8000-000000000002'
      )
    );
    assert.ok(
      outputAnima.json.vocabulary.some((entry: any) => entry.id === restart.vocabularyEntryId)
    );
    const animaLegacy = outputAnima.json.rules.find(
      (rule: any) => rule.id === '71000000-0000-4000-8000-000000000002'
    );
    assert.equal(animaLegacy.model_applicability, null);
    assert.equal(animaLegacy.status, 'approved');
    assert.equal(animaLegacy.enabled, true);

    const outputMoss = await request(server.baseUrl, 'GET', '/api/v1/output-inputs?model=moss');
    assert.equal(outputMoss.status, 200, outputMoss.text);
    assert.ok(outputMoss.json.rules.some((rule: any) => rule.id === ruleId));
    assert.equal(
      outputMoss.json.rules.some(
        (rule: any) => rule.id === '71000000-0000-4000-8000-000000000002'
      ),
      false
    );
    assert.equal(outputMoss.json.rules.some((rule: any) => rule.id === templateId), false);

    const outputAll = await request(server.baseUrl, 'GET', '/api/v1/output-inputs');
    assert.equal(outputAll.json.model_applicability, null);
    assert.ok(outputAll.json.rules.some((rule: any) => rule.id === ruleId));
    assert.ok(
      outputAll.json.rules.some(
        (rule: any) => rule.id === '71000000-0000-4000-8000-000000000002'
      )
    );
    assert.equal(outputAll.json.rules.some((rule: any) => rule.id === templateId), false);
    assert.equal(
      outputAll.json.vocabulary.some((entry: any) => entry.id === templateId),
      false
    );

    assertValidationError(await request(server.baseUrl, 'GET', '/api/v1/output-inputs?model=all'));
    assertValidationError(await request(server.baseUrl, 'GET', '/api/v1/output-inputs?model='));
    assertValidationError(await request(server.baseUrl, 'GET', '/api/v1/output-inputs?model=unknown'));
  });

  it('search endpoint delegates to ais_search_page directly, validates query parameters, supports full/partial tokens, paging beyond total, entity filters and include_inactive after rollback', async () => {
    const queryToken = `搜尋詞彙${randomUUID().slice(0, 6)}`;
    const content = `搜尋原文：${queryToken}，阿爾法貝塔伽瑪。`;
    const searchSnap = await createSourceSnapshot('search', content, `搜索來源-${queryToken}`);
    const searchBatch = await createBatch({ mode: 'manual' });
    const searchCandidate = await createCandidate({
      snapshot_id: searchSnap.snapshotId,
      batch_id: searchBatch.id,
      kind: 'vocabulary',
      name: queryToken,
      content: `${queryToken} 定義`,
      model_applicability: ['generic'],
      citation: citationFor(content, queryToken)
    });
    assert.equal(searchCandidate.json.status, 'routed_vocabulary');
    const vocabEntryId = searchCandidate.json.routing.vocabulary_entry_id;
    restart.searchQuery = queryToken;

    const full = await request(
      server.baseUrl,
      'GET',
      `/api/v1/search?q=${encodeURIComponent(queryToken)}&include_inactive=false`
    );
    assert.equal(full.status, 200, full.text);
    assert.deepEqual(Object.keys(full.json).sort(), ['items', 'limit', 'offset', 'query', 'total'].sort());
    assert.equal(full.json.query, queryToken);
    assert.equal(full.json.limit, 20);
    assert.equal(full.json.offset, 0);
    assert.ok(full.json.total >= 1);
    const fullVocab = full.json.items.find(
      (item: any) => item.entity_type === 'vocabulary_entry' && item.entity_id === vocabEntryId
    );
    assert.ok(fullVocab, `search did not return vocab item: ${JSON.stringify(full.json)}`);
    assert.equal(fullVocab.is_active, true);
    const direct = await server.adminDb.query(
      'SELECT ais_search_page($1::text, $2::text[], $3::integer, $4::integer, $5::boolean) AS page',
      [queryToken, null, 20, 0, false]
    );
    assert.deepEqual(full.json, direct.rows[0].page);

    const partial = await request(
      server.baseUrl,
      'GET',
      `/api/v1/search?q=${encodeURIComponent('阿爾法')}&entity_types=vocabulary_entry,source,source_snapshot`
    );
    assert.equal(partial.status, 200, partial.text);
    assert.ok(partial.json.total >= 1);
    assert.ok(
      partial.json.items.every((item: any) =>
        ['vocabulary_entry', 'source', 'source_snapshot'].includes(item.entity_type)
      )
    );
    const filteredDirect = await server.adminDb.query(
      'SELECT ais_search_page($1::text, $2::text[], $3::integer, $4::integer, $5::boolean) AS page',
      ['阿爾法', ['vocabulary_entry', 'source', 'source_snapshot'], 20, 0, false]
    );
    assert.deepEqual(partial.json, filteredDirect.rows[0].page);

    const limitOne = await request(
      server.baseUrl,
      'GET',
      `/api/v1/search?q=${encodeURIComponent(queryToken)}&limit=1&offset=0`
    );
    assert.equal(limitOne.status, 200, limitOne.text);
    assert.equal(limitOne.json.limit, 1);
    assert.equal(limitOne.json.items.length <= 1, true);
    assert.equal(limitOne.json.total, full.json.total);
    const beyond = await request(
      server.baseUrl,
      'GET',
      `/api/v1/search?q=${encodeURIComponent(queryToken)}&limit=5&offset=9999`
    );
    assert.equal(beyond.status, 200, beyond.text);
    assert.equal(beyond.json.offset, 9999);
    assert.equal(beyond.json.total, full.json.total);
    assert.deepEqual(beyond.json.items, []);

    const emptyTypes = await request(
      server.baseUrl,
      'GET',
      `/api/v1/search?q=${encodeURIComponent(queryToken)}&entity_types=`
    );
    assert.equal(emptyTypes.status, 200, emptyTypes.text);
    assert.equal(emptyTypes.json.total, 0);
    assert.deepEqual(emptyTypes.json.items, []);

    const noMatch = await request(
      server.baseUrl,
      'GET',
      `/api/v1/search?q=${encodeURIComponent(`絕無此詞-${randomUUID()}`)}`
    );
    assert.equal(noMatch.status, 200, noMatch.text);
    assert.equal(noMatch.json.total, 0);
    assert.deepEqual(noMatch.json.items, []);

    // Roll back the vocabulary batch: inactive entry remains persisted and is
    // visible only with include_inactive=true; rules/other state unaffected.
    const rolled = await request(
      server.baseUrl,
      'POST',
      `/api/v1/vocabulary-batches/${searchBatch.id}/rollback`,
      { reason: '搜尋停用測試' },
      authHeaders()
    );
    assert.equal(rolled.status, 200, rolled.text);
    const inactiveDefault = await request(
      server.baseUrl,
      'GET',
      `/api/v1/search?q=${encodeURIComponent(queryToken)}&entity_types=vocabulary_entry`
    );
    assert.equal(inactiveDefault.status, 200, inactiveDefault.text);
    assert.equal(
      inactiveDefault.json.items.some((item: any) => item.entity_id === vocabEntryId),
      false
    );
    const inactiveIncluded = await request(
      server.baseUrl,
      'GET',
      `/api/v1/search?q=${encodeURIComponent(queryToken)}&entity_types=vocabulary_entry&include_inactive=true`
    );
    assert.equal(inactiveIncluded.status, 200, inactiveIncluded.text);
    const inactiveItem = inactiveIncluded.json.items.find(
      (item: any) => item.entity_id === vocabEntryId
    );
    assert.ok(inactiveItem, inactiveIncluded.text);
    assert.equal(inactiveItem.is_active, false);
    const outputAfter = await request(server.baseUrl, 'GET', '/api/v1/output-inputs?model=generic');
    assert.equal(
      outputAfter.json.vocabulary.some((entry: any) => entry.id === vocabEntryId),
      false
    );

    for (const path of [
      '/api/v1/search',
      '/api/v1/search?q=',
      '/api/v1/search?q=%20%20',
      `/api/v1/search?q=${encodeURIComponent(queryToken)}&limit=0`,
      `/api/v1/search?q=${encodeURIComponent(queryToken)}&limit=101`,
      `/api/v1/search?q=${encodeURIComponent(queryToken)}&limit=abc`,
      `/api/v1/search?q=${encodeURIComponent(queryToken)}&offset=-1`,
      `/api/v1/search?q=${encodeURIComponent(queryToken)}&offset=abc`,
      `/api/v1/search?q=${encodeURIComponent(queryToken)}&entity_types=bogus`,
      `/api/v1/search?q=${encodeURIComponent(queryToken)}&include_inactive=maybe`
    ]) {
      assertValidationError(await request(server.baseUrl, 'GET', path));
    }
  });

  it('a new server process and fresh pool read persisted batches, candidates, history/attempts, vocabulary/output, rules and search', async () => {
    assert.ok(restart.batchId && restart.candidateId && restart.vocabularyEntryId && restart.ruleId && restart.searchQuery);
    const beforeBatch = await request(server.baseUrl, 'GET', `/api/v1/analysis/batches/${restart.batchId}`);
    const beforeCandidate = await request(
      server.baseUrl,
      'GET',
      `/api/v1/analysis/candidates/${restart.candidateId}`
    );
    const beforeRule = await request(server.baseUrl, 'GET', `/api/v1/rules/${restart.ruleId}`);
    const beforeOutput = await request(server.baseUrl, 'GET', '/api/v1/output-inputs?model=anima');
    const beforeSearch = await request(
      server.baseUrl,
      'GET',
      `/api/v1/search?q=${encodeURIComponent(restart.searchQuery!)}&entity_types=vocabulary_entry&include_inactive=true`
    );
    assert.equal(beforeBatch.status, 200, beforeBatch.text);
    assert.equal(beforeCandidate.status, 200, beforeCandidate.text);
    assert.equal(beforeRule.status, 200, beforeRule.text);
    assert.equal(beforeOutput.status, 200, beforeOutput.text);
    assert.equal(beforeSearch.status, 200, beforeSearch.text);
    assert.equal(beforeCandidate.json.routing.vocabulary_entry_id, restart.vocabularyEntryId);

    const serverDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    const port = 47000 + (process.pid % 1500);
    const databaseUrl = `postgresql://${encodeURIComponent(String(db.databaseConfig.user))}@/${encodeURIComponent(
      String(db.databaseConfig.database)
    )}?host=${encodeURIComponent(String(db.databaseConfig.host))}&port=${String(db.databaseConfig.port)}`;
    const child: ChildProcess = spawn(process.execPath, ['src/main.ts'], {
      cwd: serverDir,
      env: { ...process.env, DATABASE_URL: databaseUrl, PORT: String(port), HOST: '127.0.0.1' },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let childOutput = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      childOutput += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      childOutput += chunk.toString('utf8');
    });
    try {
      let ready = false;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        try {
          const health = await fetch(`http://127.0.0.1:${port}/api/v1/health`);
          if (health.status === 200) {
            ready = true;
            break;
          }
        } catch {
          // child still starting
        }
        await new Promise((resolveSleep) => setTimeout(resolveSleep, 100));
      }
      assert.ok(ready, `new server process did not become ready: ${childOutput}`);
      const childBatch = await request(`http://127.0.0.1:${port}`, 'GET', `/api/v1/analysis/batches/${restart.batchId}`);
      const childCandidate = await request(
        `http://127.0.0.1:${port}`,
        'GET',
        `/api/v1/analysis/candidates/${restart.candidateId}`
      );
      const childRule = await request(
        `http://127.0.0.1:${port}`,
        'GET',
        `/api/v1/rules/${restart.ruleId}`
      );
      const childOutputResp = await request(
        `http://127.0.0.1:${port}`,
        'GET',
        '/api/v1/output-inputs?model=anima'
      );
      const childSearch = await request(
        `http://127.0.0.1:${port}`,
        'GET',
        `/api/v1/search?q=${encodeURIComponent(restart.searchQuery!)}&entity_types=vocabulary_entry&include_inactive=true`
      );
      assert.equal(childBatch.status, 200, childBatch.text);
      assert.equal(childCandidate.status, 200, childCandidate.text);
      assert.equal(childRule.status, 200, childRule.text);
      assert.equal(childOutputResp.status, 200, childOutputResp.text);
      assert.equal(childSearch.status, 200, childSearch.text);
      assert.deepEqual(childBatch.json, beforeBatch.json);
      assert.deepEqual(childCandidate.json, beforeCandidate.json);
      assert.deepEqual(childRule.json, beforeRule.json);
      assert.deepEqual(childOutputResp.json, beforeOutput.json);
      assert.deepEqual(childSearch.json, beforeSearch.json);
      assert.ok(
        childCandidate.json.history.length >= 3 &&
          childCandidate.json.attempts >= 1 &&
          childOutputResp.json.vocabulary.some((entry: any) => entry.id === restart.vocabularyEntryId)
      );
      // Also open a separate pool in this process (new pool instance) and verify
      // persisted vocabulary/attempt/history rows remain readable by the app role.
      const { Pool } = await import('pg');
      const freshPool = new Pool(db.databaseConfig);
      try {
        const rows = await freshPool.query<{
          attempts: number;
          history_count: number;
          vocab_term: string;
          rule_status: string;
        }>(
          `SELECT c.attempts,
                  (SELECT count(*)::int FROM analysis_candidate_events e WHERE e.candidate_id = c.id) AS history_count,
                  ve.term AS vocab_term,
                  r.status AS rule_status
             FROM analysis_candidates_api c
             JOIN analysis_vocabulary_entries_api ve ON ve.id = c.vocabulary_entry_id
             JOIN analysis_rules_api r ON r.id = $2::uuid
            WHERE c.id = $1::uuid`,
          [restart.candidateId, restart.ruleId]
        );
        assert.equal(rows.rows.length, 1);
        assert.equal(Number(rows.rows[0]!.attempts), beforeCandidate.json.attempts);
        assert.equal(Number(rows.rows[0]!.history_count), beforeCandidate.json.history.length);
        assert.equal(rows.rows[0]!.vocab_term.length > 0, true);
        assert.equal(rows.rows[0]!.rule_status, 'approved');
      } finally {
        await freshPool.end();
      }
    } finally {
      child.kill('SIGTERM');
      await new Promise<void>((resolveExit) => {
        const timeout = setTimeout(() => {
          child.kill('SIGKILL');
          resolveExit();
        }, 3000);
        child.once('exit', () => {
          clearTimeout(timeout);
          resolveExit();
        });
      });
    }
  });
});
