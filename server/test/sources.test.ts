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

    assert.throws(() => {
      server.api.db
        .prepare('UPDATE source_snapshots SET raw_text = ? WHERE id = ?')
        .run('竄改', snapshotId);
    }, /source_snapshots_are_immutable/);
    assert.throws(() => {
      server.api.db.prepare('DELETE FROM source_snapshots WHERE id = ?').run(snapshotId);
    }, /source_snapshots_are_immutable/);

    const still = await request(server.baseUrl, 'GET', `/api/v1/source_snapshots/${snapshotId}`);
    assert.equal(still.json.raw_text, '原始文字不得改寫');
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
