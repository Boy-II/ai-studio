import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { assertSnakeCaseKeys, request, startTestServer, UUID_REGEX, type TestServer } from './helpers.ts';

describe('source preservation API', () => {
  let server: TestServer;

  before(async () => {
    server = await startTestServer();
  });

  after(async () => {
    await server.close();
  });

  it('preserves exact raw text in an immutable first snapshot with hash and captured source metadata', async () => {
    const rawText = '  第 14 行：「單一文字塊建議【不超過 5 行，最小字高 16px】...」\n第二行 🎨\r\n  ';
    const created = await request(server.baseUrl, 'POST', '/api/v1/sources', {
      title: 'MOSS 官方海報排版說明',
      category: 'official_skill',
      provider: '柏毅',
      source_url: 'https://example.invalid/moss/layout',
      source_reference: 'MOSS 官方海報排版說明 §14',
      authorization_confirmed_by_boyi: true,
      third_party_auto_fetched: false,
      metadata: { imported_from: 'manual_paste', tags: ['排版', 'MOSS'] },
      raw_text: rawText
    });

    assert.equal(created.status, 201);
    assertSnakeCaseKeys(created.json);
    const { source, snapshot } = created.json;
    assert.match(source.id, UUID_REGEX);
    assert.equal(source.snapshot_count, 1);
    assert.equal(source.category, 'official_skill');
    assert.equal(source.authorization_confirmed_by_boyi, true);
    assert.equal(source.third_party_auto_fetched, false);
    assert.equal(source.boyi_authorization_effective, true);
    assert.equal(source.redistribution_allowed, false);
    assert.deepEqual(source.metadata, { imported_from: 'manual_paste', tags: ['排版', 'MOSS'] });

    assert.match(snapshot.id, UUID_REGEX);
    assert.equal(snapshot.source_id, source.id);
    assert.equal(snapshot.snapshot_number, 1);
    assert.equal(snapshot.raw_text, rawText);
    assert.equal(
      snapshot.content_sha256,
      createHash('sha256').update(Buffer.from(rawText, 'utf8')).digest('hex')
    );
    assert.equal(snapshot.byte_length, Buffer.byteLength(rawText, 'utf8'));
    assert.equal(snapshot.captured_source.source_id, source.id);
    assert.equal(snapshot.captured_source.title, 'MOSS 官方海報排版說明');
    assert.equal(snapshot.captured_source.boyi_authorization_effective, true);

    const fetched = await request(server.baseUrl, 'GET', `/api/v1/source_snapshots/${snapshot.id}`);
    assert.equal(fetched.status, 200);
    assert.deepEqual(fetched.json, snapshot);

    const fetchedSource = await request(server.baseUrl, 'GET', `/api/v1/sources/${source.id}`);
    assert.equal(fetchedSource.status, 200);
    assert.equal(fetchedSource.json.id, source.id);
    assert.equal(fetchedSource.json.snapshot_count, 1);
  });

  it('appends new snapshots without changing earlier immutable snapshots', async () => {
    const firstText = '版本一原文\n保留空白   ';
    const created = await request(server.baseUrl, 'POST', '/api/v1/sources', {
      title: '第二批來源',
      category: 'community_skill',
      provider: '柏毅',
      raw_text: firstText
    });
    assert.equal(created.status, 201);
    const firstSnapshot = created.json.snapshot;
    const sourceId = created.json.source.id;

    const secondText = '版本二原文（修正錯字）';
    const appended = await request(server.baseUrl, 'POST', `/api/v1/sources/${sourceId}/snapshots`, {
      raw_text: secondText
    });
    assert.equal(appended.status, 201);
    assert.equal(appended.json.snapshot_number, 2);
    assert.equal(appended.json.raw_text, secondText);
    assert.notEqual(appended.json.id, firstSnapshot.id);

    const original = await request(server.baseUrl, 'GET', `/api/v1/source_snapshots/${firstSnapshot.id}`);
    assert.equal(original.status, 200);
    assert.deepEqual(original.json, firstSnapshot);

    const list = await request(server.baseUrl, 'GET', `/api/v1/sources/${sourceId}/snapshots`);
    assert.equal(list.status, 200);
    assert.equal(list.json.total, 2);
    assert.deepEqual(list.json.items.map((item: any) => item.snapshot_number), [1, 2]);
    assert.deepEqual(list.json.items.map((item: any) => item.raw_text), [firstText, secondText]);

    const source = await request(server.baseUrl, 'GET', `/api/v1/sources/${sourceId}`);
    assert.equal(source.json.snapshot_count, 2);

    const filtered = await request(server.baseUrl, 'GET', '/api/v1/sources?category=community_skill');
    assert.equal(filtered.status, 200);
    assert.equal(filtered.json.items.some((item: any) => item.id === sourceId), true);
    assert.equal(filtered.json.items.every((item: any) => item.category === 'community_skill'), true);
  });

  it('never inherits boyi authorization for third-party auto-fetched material and tracks redistribution evidence', async () => {
    const thirdParty = await request(server.baseUrl, 'POST', '/api/v1/sources', {
      title: '第三方自動抓取來源',
      category: 'community_skill',
      provider: '第三方網站',
      authorization_confirmed_by_boyi: true,
      third_party_auto_fetched: true,
      raw_text: '第三方內容'
    });
    assert.equal(thirdParty.status, 201);
    assert.equal(thirdParty.json.source.authorization_confirmed_by_boyi, true);
    assert.equal(thirdParty.json.source.third_party_auto_fetched, true);
    assert.equal(thirdParty.json.source.boyi_authorization_effective, false);
    assert.equal(thirdParty.json.snapshot.captured_source.boyi_authorization_effective, false);
    assert.equal(thirdParty.json.source.redistribution_allowed, false);
    const thirdPartyRow = await server.api.db.query(
      'SELECT provenance_type, personal_authorized FROM sources WHERE id = $1::uuid',
      [thirdParty.json.source.id]
    );
    assert.equal(thirdPartyRow.rows[0].provenance_type, 'third_party_auto_crawl');
    assert.equal(thirdPartyRow.rows[0].personal_authorized, false);

    const defaulted = await request(server.baseUrl, 'POST', '/api/v1/sources', {
      title: '預設未確認授權',
      category: 'personal_prompt',
      provider: '柏毅',
      raw_text: '未勾選確認的原文'
    });
    assert.equal(defaulted.status, 201);
    assert.equal(defaulted.json.source.authorization_confirmed_by_boyi, false);
    assert.equal(defaulted.json.source.boyi_authorization_effective, false);
    assert.equal(defaulted.json.source.third_party_auto_fetched, false);
    const defaultedRow = await server.api.db.query(
      'SELECT personal_authorized FROM sources WHERE id = $1::uuid',
      [defaulted.json.source.id]
    );
    assert.equal(defaultedRow.rows[0].personal_authorized, false);

    const redistribution = await request(server.baseUrl, 'POST', '/api/v1/sources', {
      title: '另有再散布授權證據',
      category: 'official_skill',
      provider: '柏毅',
      redistribution_authorization_evidence: '授權信 2026-12-01 #A-7',
      raw_text: '可再散布原文'
    });
    assert.equal(redistribution.status, 201);
    assert.equal(redistribution.json.source.redistribution_allowed, true);
  });

  it('rejects mutation of source snapshots at the API and database layers', async () => {
    const created = await request(server.baseUrl, 'POST', '/api/v1/sources', {
      title: '不可變測試',
      category: 'personal_prompt',
      provider: '柏毅',
      raw_text: '原始文字不得改寫'
    });
    const snapshotId = created.json.snapshot.id;

    for (const method of ['PATCH', 'PUT', 'DELETE']) {
      const response = await request(
        server.baseUrl,
        method,
        `/api/v1/source_snapshots/${snapshotId}`,
        method === 'DELETE' ? undefined : { raw_text: '竄改' }
      );
      assert.equal(response.status, 405, `${method} should return 405`);
      assert.equal(response.json.error.code, 'method_not_allowed');
      assert.equal(response.headers.get('allow'), 'GET');
    }

    await assert.rejects(
      server.api.db.query('UPDATE source_snapshots SET raw_content = $1 WHERE id = $2::uuid', [
        '竄改',
        snapshotId
      ]),
      /immutable/
    );
    await assert.rejects(
      server.api.db.query('DELETE FROM source_snapshots WHERE id = $1::uuid', [snapshotId]),
      /immutable/
    );

    const still = await request(server.baseUrl, 'GET', `/api/v1/source_snapshots/${snapshotId}`);
    assert.equal(still.json.raw_text, '原始文字不得改寫');
  });

  it('persists complete captured_source once, keeps it frozen after source updates, and rejects incomplete/legacy objects', async () => {
    const created = await request(server.baseUrl, 'POST', '/api/v1/sources', {
      title: '凍結來源',
      category: 'official_skill',
      provider: '柏毅',
      source_url: 'https://example.invalid/frozen',
      source_reference: '凍結來源 §1',
      authorization_confirmed_by_boyi: true,
      metadata: { imported_from: 'manual_paste' },
      raw_text: '凍結原文'
    });
    assert.equal(created.status, 201);
    const sourceId = created.json.source.id;
    const snapshot = created.json.snapshot;
    assert.equal(snapshot.captured_source.source_reference, '凍結來源 §1');
    assert.equal(snapshot.captured_source.boyi_authorization_effective, true);
    assert.deepEqual(snapshot.captured_source.metadata, { imported_from: 'manual_paste' });

    const stored = await server.api.db.query(
      'SELECT captured_source FROM source_snapshots WHERE id = $1::uuid',
      [snapshot.id]
    );
    assert.deepEqual(stored.rows[0].captured_source, snapshot.captured_source);
    const sourceRow = await server.api.db.query(
      'SELECT source_reference FROM sources WHERE id = $1::uuid',
      [sourceId]
    );
    assert.equal(sourceRow.rows[0].source_reference, '凍結來源 §1');

    await server.api.db.query(
      "UPDATE sources SET title = '已改來源標題', provider = '已改提供者' WHERE id = $1::uuid",
      [sourceId]
    );
    const snapshotAfterSourceUpdate = await request(server.baseUrl, 'GET', `/api/v1/source_snapshots/${snapshot.id}`);
    assert.equal(snapshotAfterSourceUpdate.status, 200);
    assert.deepEqual(snapshotAfterSourceUpdate.json, snapshot);
    assert.equal(snapshotAfterSourceUpdate.json.captured_source.title, '凍結來源');
    assert.equal((await request(server.baseUrl, 'GET', `/api/v1/sources/${sourceId}`)).json.title, '已改來源標題');

    const rejectsInputCapturedSource = await request(
      server.baseUrl,
      'POST',
      `/api/v1/sources/${sourceId}/snapshots`,
      { raw_text: '下一版', captured_source: { title: '不完整' } }
    );
    assert.equal(rejectsInputCapturedSource.status, 400);
    assert.equal(rejectsInputCapturedSource.json.error.code, 'validation_error');
    assert.equal(rejectsInputCapturedSource.json.error.details[0].code, 'unknown_field');

    const incompleteInsert = await server.api.db.query(
      `INSERT INTO source_snapshots (source_id, version_no, raw_title, raw_content, captured_by, metadata, captured_source)
       VALUES ($1::uuid, 2, 't', 'incomplete probe', 'test', '{}'::jsonb, '{"title":"only"}'::jsonb)
       RETURNING id`,
      [sourceId]
    );
    const incompleteGet = await request(
      server.baseUrl,
      'GET',
      `/api/v1/source_snapshots/${incompleteInsert.rows[0].id}`
    );
    assert.equal(incompleteGet.status, 409);
    assert.equal(incompleteGet.json.error.code, 'unmappable_value');

    const legacyGet = await request(
      server.baseUrl,
      'GET',
      '/api/v1/source_snapshots/20000000-0000-4000-8000-000000000001'
    );
    assert.equal(legacyGet.status, 409);
    assert.equal(legacyGet.json.error.code, 'unmappable_value');
    assert.equal(legacyGet.json.error.details[0].field, 'captured_source');
  });

  it('computes byte_length with PostgreSQL octet_length for Traditional Chinese and emoji', async () => {
    const rawText = '雨夜咖啡館🎨';
    const created = await request(server.baseUrl, 'POST', '/api/v1/sources', {
      title: '繁中 emoji 位元組',
      category: 'personal_prompt',
      provider: '柏毅',
      raw_text: rawText
    });
    assert.equal(created.status, 201);
    const snapshot = created.json.snapshot;
    assert.equal(snapshot.raw_text, rawText);
    assert.equal(snapshot.byte_length, Buffer.byteLength(rawText, 'utf8'));
    assert.equal(snapshot.byte_length, 19);
    assert.notEqual(snapshot.byte_length, Array.from(rawText).length);
    const computed = await server.api.db.query(
      `SELECT octet_length(raw_content)::int AS bytes, char_length(raw_content)::int AS chars
       FROM source_snapshots WHERE id = $1::uuid`,
      [snapshot.id]
    );
    assert.equal(computed.rows[0].bytes, snapshot.byte_length);
    assert.equal(computed.rows[0].chars, 6);
    assert.notEqual(computed.rows[0].bytes, computed.rows[0].chars);
  });

  it('supports canonical redistribution evidence three states and legacy string compatibility', async () => {
    const denied = await request(server.baseUrl, 'POST', '/api/v1/sources', {
      title: '再散布 denied',
      category: 'community_skill',
      provider: '第三方',
      third_party_auto_fetched: true,
      redistribution_evidence: { reference: 'license-deny-001', allows_redistribution: false },
      raw_text: 'denied 原文'
    });
    assert.equal(denied.status, 201);
    assert.equal(denied.json.source.redistribution_status, 'denied');
    assert.equal(denied.json.source.redistribution_allowed, false);
    assert.deepEqual(denied.json.source.redistribution_evidence, {
      reference: 'license-deny-001',
      allows_redistribution: false
    });
    assert.equal(denied.json.source.redistribution_authorization_evidence, 'license-deny-001');
    assert.equal(denied.json.snapshot.captured_source.redistribution_status, 'denied');
    assert.equal(denied.json.snapshot.captured_source.redistribution_allowed, false);
    assert.equal(denied.json.snapshot.captured_source.boyi_authorization_effective, false);

    const allowed = await request(server.baseUrl, 'POST', '/api/v1/sources', {
      title: '再散布 allowed',
      category: 'official_skill',
      provider: '柏毅',
      redistribution_evidence: { reference: 'license-allow-001', allows_redistribution: true },
      raw_text: 'allowed 原文'
    });
    assert.equal(allowed.status, 201);
    assert.equal(allowed.json.source.redistribution_status, 'allowed');
    assert.equal(allowed.json.source.redistribution_allowed, true);
    assert.deepEqual(allowed.json.source.redistribution_evidence, {
      reference: 'license-allow-001',
      allows_redistribution: true
    });

    const notEvaluated = await request(server.baseUrl, 'POST', '/api/v1/sources', {
      title: '再散布 not_evaluated',
      category: 'personal_prompt',
      provider: '柏毅',
      redistribution_evidence: null,
      raw_text: 'not_evaluated 原文'
    });
    assert.equal(notEvaluated.status, 201);
    assert.equal(notEvaluated.json.source.redistribution_status, 'not_evaluated');
    assert.equal(notEvaluated.json.source.redistribution_allowed, false);
    assert.equal(notEvaluated.json.source.redistribution_evidence, null);
    assert.equal(notEvaluated.json.source.redistribution_authorization_evidence, null);

    const legacy = await request(server.baseUrl, 'POST', '/api/v1/sources', {
      title: '舊字串 evidence',
      category: 'personal_prompt',
      provider: '柏毅',
      redistribution_authorization_evidence: 'legacy ref-001',
      raw_text: 'legacy 原文'
    });
    assert.equal(legacy.status, 201);
    assert.equal(legacy.json.source.redistribution_status, 'allowed');
    assert.equal(legacy.json.source.redistribution_allowed, true);
    assert.deepEqual(legacy.json.source.redistribution_evidence, {
      reference: 'legacy ref-001',
      allows_redistribution: true
    });
    assert.equal(legacy.json.source.redistribution_authorization_evidence, 'legacy ref-001');

    const malformedMissingBool = await request(server.baseUrl, 'POST', '/api/v1/sources', {
      title: 'malformed evidence',
      category: 'personal_prompt',
      provider: '柏毅',
      redistribution_evidence: { reference: 'missing-bool' },
      raw_text: 'x'
    });
    assert.equal(malformedMissingBool.status, 400);
    assert.equal(malformedMissingBool.json.error.code, 'validation_error');
    assert.equal(malformedMissingBool.json.error.details[0].field, 'redistribution_evidence.allows_redistribution');

    const bothForms = await request(server.baseUrl, 'POST', '/api/v1/sources', {
      title: 'both evidence forms',
      category: 'personal_prompt',
      provider: '柏毅',
      redistribution_evidence: { reference: 'a', allows_redistribution: true },
      redistribution_authorization_evidence: 'legacy a',
      raw_text: 'x'
    });
    assert.equal(bothForms.status, 400);
    assert.equal(bothForms.json.error.code, 'validation_error');
    assert.equal(bothForms.json.error.details[0].code, 'conflict');
  });

  it('validates source input and malformed JSON', async () => {
    const invalidCategory = await request(server.baseUrl, 'POST', '/api/v1/sources', {
      title: 'x',
      category: 'unknown_kind',
      provider: '柏毅',
      raw_text: 'abc'
    });
    assert.equal(invalidCategory.status, 400);
    assert.equal(invalidCategory.json.error.code, 'validation_error');
    assert.equal(invalidCategory.json.error.details[0].field, 'category');

    const missingText = await request(server.baseUrl, 'POST', '/api/v1/sources', {
      title: 'x',
      category: 'personal_prompt',
      provider: '柏毅'
    });
    assert.equal(missingText.status, 400);
    assert.equal(missingText.json.error.details[0].field, 'raw_text');

    const unknownKey = await request(server.baseUrl, 'POST', '/api/v1/sources', {
      title: 'x',
      category: 'personal_prompt',
      provider: '柏毅',
      raw_text: 'abc',
      unexpected_field: true
    });
    assert.equal(unknownKey.status, 400);
    assert.equal(unknownKey.json.error.details[0].code, 'unknown_field');

    const malformed = await request(server.baseUrl, 'POST', '/api/v1/sources', undefined, {
      rawBody: '{"title": '
    });
    assert.equal(malformed.status, 400);
    assert.equal(malformed.json.error.code, 'invalid_json');

    const badId = await request(server.baseUrl, 'GET', '/api/v1/sources/not-a-uuid');
    assert.equal(badId.status, 400);
    assert.equal(badId.json.error.details[0].code, 'invalid_uuid');

    const missing = await request(server.baseUrl, 'GET', '/api/v1/sources/00000000-0000-4000-8000-000000000000');
    assert.equal(missing.status, 404);
    assert.equal(missing.json.error.code, 'not_found');
  });
});
