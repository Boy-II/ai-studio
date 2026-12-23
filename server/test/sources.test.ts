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

  it('sanitizes source_url and source_reference credentials before persistence and never serializes raw secrets', async () => {
    const sensitiveUrl = 'https://u:p@h/x?api_key=sk-1&token=t&ok=1#access_token=z';
    const sensitiveReference = 'https://u:p@h/ref?api_key=sk-1&token=t&ok=1#access_token=z';
    const created = await request(server.baseUrl, 'POST', '/api/v1/sources', {
      title: '含假憑證 URL 的來源',
      category: 'personal_prompt',
      provider: '柏毅',
      source_url: sensitiveUrl,
      source_reference: sensitiveReference,
      raw_text: '清洗前後原文不變'
    });
    assert.equal(created.status, 201, created.text);
    const { source, snapshot } = created.json;
    assert.equal(source.source_url, 'https://h/x?ok=1');
    assert.equal(source.source_reference, 'https://h/ref?ok=1');
    assert.equal(snapshot.captured_source.source_url, 'https://h/x?ok=1');
    assert.equal(snapshot.captured_source.source_reference, 'https://h/ref?ok=1');

    const assertNoSecrets = (text: string, label: string): void => {
      for (const secret of ['sk-1', 'u:p', 'access_token', 'token=t', 'token=', 'api_key']) {
        assert.equal(text.includes(secret), false, `${label} must not contain ${secret}`);
      }
    };
    assertNoSecrets(created.text, 'POST /sources response');
    assertNoSecrets(JSON.stringify(source), 'source response');
    assertNoSecrets(JSON.stringify(snapshot), 'snapshot response');

    const sourceRow = await server.api.db.query(
      'SELECT source_url, source_reference FROM sources WHERE id = $1::uuid',
      [source.id]
    );
    assert.equal(sourceRow.rows[0].source_url, 'https://h/x?ok=1');
    assert.equal(sourceRow.rows[0].source_reference, 'https://h/ref?ok=1');
    const snapshotRow = await server.api.db.query(
      'SELECT captured_source::text AS captured FROM source_snapshots WHERE id = $1::uuid',
      [snapshot.id]
    );
    assertNoSecrets(snapshotRow.rows[0].captured, 'stored captured_source');
    const storedCaptured = JSON.parse(snapshotRow.rows[0].captured);
    assert.equal(storedCaptured.source_url, 'https://h/x?ok=1');
    assert.equal(storedCaptured.source_reference, 'https://h/ref?ok=1');

    const fetchedSource = await request(server.baseUrl, 'GET', `/api/v1/sources/${source.id}`);
    assert.equal(fetchedSource.status, 200);
    assert.equal(fetchedSource.json.source_url, 'https://h/x?ok=1');
    assert.equal(fetchedSource.json.source_reference, 'https://h/ref?ok=1');
    assertNoSecrets(fetchedSource.text, 'GET /sources/{id}');

    const fetchedSnapshot = await request(
      server.baseUrl,
      'GET',
      `/api/v1/source_snapshots/${snapshot.id}`
    );
    assert.equal(fetchedSnapshot.status, 200);
    assert.equal(fetchedSnapshot.json.captured_source.source_url, 'https://h/x?ok=1');
    assert.equal(fetchedSnapshot.json.captured_source.source_reference, 'https://h/ref?ok=1');
    assertNoSecrets(fetchedSnapshot.text, 'GET /source_snapshots/{id}');

    const snapshotList = await request(
      server.baseUrl,
      'GET',
      `/api/v1/sources/${source.id}/snapshots`
    );
    assert.equal(snapshotList.status, 200);
    assertNoSecrets(snapshotList.text, 'GET /sources/{id}/snapshots');
    assert.equal(snapshotList.json.items[0].captured_source.source_url, 'https://h/x?ok=1');

    const listed = await request(server.baseUrl, 'GET', '/api/v1/sources?limit=500');
    assert.equal(listed.status, 200);
    assertNoSecrets(listed.text, 'GET /sources list');
    assert.equal(
      listed.json.items.find((item: any) => item.id === source.id).source_url,
      'https://h/x?ok=1'
    );

    // Plain non-URL source_reference stays byte-for-byte unchanged.
    const plain = await request(server.baseUrl, 'POST', '/api/v1/sources', {
      title: '一般來源參考字串',
      category: 'official_skill',
      provider: '柏毅',
      source_reference: 'MOSS 官方海報排版說明 §14',
      raw_text: '原文'
    });
    assert.equal(plain.status, 201, plain.text);
    assert.equal(plain.json.source.source_reference, 'MOSS 官方海報排版說明 §14');
  });

  it('N2 probe: strips extended/encoded/semicolon credentials from URLs and embedded references, preserving safe params', async () => {
    const rawUrl =
      'https://u:p@h/probe?API_KEY=sk-upper-1&ToKeN=tenant-token-1&access=access-val-1' +
      '&sid=sid-val-1&PHPSESSID=php-sess-1&jwt=jwt-val-1&pwd=pwd-val-1&bearer=bearer-val-1' +
      '&X-Amz-Credential=amz-cred-1&X-Amz-Signature=amz-sig-1&%74oken=enc-token-1' +
      '&%2574oken=dbl-token-1&a=1%3Btoken%3Dsemi-token-1&token=dup-1&token=dup-2' +
      '&encodedok=%6f%6b&safe_encoded_key%31=1&slash=x/y&backslash=x%5Cy&space=a%20b' +
      '&weird!key=1&colon=a:b&longvalue=' +
      'a'.repeat(70) +
      '&' +
      'k'.repeat(40) +
      '=1&safe_ok=1&ok=1&ok=2&x=1#frag-secret-1';
    const rawReference =
      'https://u:p@h/ref?%2574oken=dbl-ref-token-1&a=1%3Btoken%3Dsemi-ref-token-1' +
      '&safe_ok=1&ok=1&ok=2&x=1#ref-frag-secret-1';
    const created = await request(server.baseUrl, 'POST', '/api/v1/sources', {
      title: 'N2 探針 URL',
      category: 'personal_prompt',
      provider: '柏毅',
      source_url: rawUrl,
      source_reference: rawReference,
      raw_text: 'N2 探針原文'
    });
    assert.equal(created.status, 201, created.text);
    const { source, snapshot } = created.json;
    assert.equal(source.source_url, 'https://h/probe?safe_ok=1&ok=1&ok=2&x=1');
    assert.equal(source.source_reference, 'https://h/ref?safe_ok=1&ok=1&ok=2&x=1');
    assert.equal(snapshot.captured_source.source_url, 'https://h/probe?safe_ok=1&ok=1&ok=2&x=1');
    assert.equal(snapshot.captured_source.source_reference, 'https://h/ref?safe_ok=1&ok=1&ok=2&x=1');

    const secrets = [
      'u:p',
      'sk-upper-1',
      'tenant-token-1',
      'access-val-1',
      'sid-val-1',
      'php-sess-1',
      'jwt-val-1',
      'pwd-val-1',
      'bearer-val-1',
      'amz-cred-1',
      'amz-sig-1',
      'enc-token-1',
      'dbl-token-1',
      'semi-token-1',
      'dup-1',
      'dup-2',
      'encodedok',
      'safe_encoded_key',
      'weird!key',
      'colon=',
      'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      'frag-secret-1',
      'dbl-ref-token-1',
      'semi-ref-token-1',
      'ref-frag-secret-1',
      'api_key',
      'PHPSESSID',
      'X-Amz-Credential',
      'X-Amz-Signature'
    ];
    const assertNoSecrets = (text: string, label: string): void => {
      for (const secret of secrets) {
        assert.equal(text.includes(secret), false, `${label} must not contain ${secret}`);
      }
    };
    assertNoSecrets(created.text, 'N2 POST response');
    const sourceRow = await server.api.db.query(
      'SELECT source_url, source_reference FROM sources WHERE id = $1::uuid',
      [source.id]
    );
    assert.equal(sourceRow.rows[0].source_url, 'https://h/probe?safe_ok=1&ok=1&ok=2&x=1');
    assert.equal(sourceRow.rows[0].source_reference, 'https://h/ref?safe_ok=1&ok=1&ok=2&x=1');
    const snapshotRow = await server.api.db.query(
      'SELECT captured_source::text AS captured FROM source_snapshots WHERE id = $1::uuid',
      [snapshot.id]
    );
    assertNoSecrets(snapshotRow.rows[0].captured, 'N2 stored captured_source');
    const fetched = await request(server.baseUrl, 'GET', `/api/v1/sources/${source.id}`);
    assert.equal(fetched.status, 200);
    assertNoSecrets(fetched.text, 'N2 GET source');
    const snap = await request(server.baseUrl, 'GET', `/api/v1/source_snapshots/${snapshot.id}`);
    assert.equal(snap.status, 200);
    assertNoSecrets(snap.text, 'N2 GET snapshot');
    const snapList = await request(
      server.baseUrl,
      'GET',
      `/api/v1/sources/${source.id}/snapshots`
    );
    assert.equal(snapList.status, 200);
    assertNoSecrets(snapList.text, 'N2 GET snapshot list');
    const list = await request(server.baseUrl, 'GET', '/api/v1/sources?limit=500');
    assert.equal(list.status, 200);
    assertNoSecrets(list.text, 'N2 GET source list');

    const embedded = await request(server.baseUrl, 'POST', '/api/v1/sources', {
      title: 'N2 內嵌 URL 參考',
      category: 'official_skill',
      provider: '柏毅',
      source_reference: '參見 https://u:p@h/ref?token=embedded-secret-1&ok=1#embedded-frag-1',
      raw_text: '內嵌參考原文'
    });
    assert.equal(embedded.status, 201, embedded.text);
    assert.equal(embedded.json.source.source_reference, '參見 https://h/ref?ok=1');
    assert.equal(
      embedded.json.snapshot.captured_source.source_reference,
      '參見 https://h/ref?ok=1'
    );
    for (const secret of ['u:p', 'embedded-secret-1', 'token=', 'embedded-frag-1']) {
      assert.equal(embedded.text.includes(secret), false);
    }
    assert.equal(
      (await server.api.db.query('SELECT count(*)::int AS count FROM sources WHERE title = $1', [
        'N2 內嵌 URL 參考'
      ])).rows[0].count,
      1
    );

    for (const normalRef of ['MOSS 官方海報排版說明 §14', '筆記 §3 / 2026']) {
      const plain = await request(server.baseUrl, 'POST', '/api/v1/sources', {
        title: `N2 正常參考 ${normalRef}`,
        category: 'personal_prompt',
        provider: '柏毅',
        source_reference: normalRef,
        raw_text: '正常參考原文'
      });
      assert.equal(plain.status, 201, plain.text);
      assert.equal(plain.json.source.source_reference, normalRef);
      assert.equal(plain.json.snapshot.captured_source.source_reference, normalRef);
    }
  });

  it('N2 probe: rejects non-http(s) schemes and plain-reference credential patterns with 400 invalid_url and writes nothing', async () => {
    const before = await server.api.db.query(
      `SELECT
         (SELECT count(*)::int FROM sources) AS sources,
         (SELECT count(*)::int FROM source_snapshots) AS snapshots`
    );
    const badUrls = [
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'ftp://u:p@h/file?token=ftp-secret-1',
      'foo://bar/baz?x=1',
      'foo:bar',
      'mailto:user@example.com',
      'javascript:alert(1)//',
      'https://u:p@'
    ];
    for (const [index, value] of badUrls.entries()) {
      const title = `N2 bad-url-${index}`;
      const response = await request(server.baseUrl, 'POST', '/api/v1/sources', {
        title,
        category: 'personal_prompt',
        provider: '柏毅',
        source_url: value,
        raw_text: '不應寫入'
      });
      assert.equal(response.status, 400, `${value}: ${response.text}`);
      assert.equal(response.json.error.code, 'validation_error');
      assert.equal(response.json.error.details[0].field, 'source_url');
      assert.equal(response.json.error.details[0].code, 'invalid_url');
      assert.equal(response.text.includes('ftp-secret-1'), false);
    }

    const badReferences = [
      'token=abc',
      'Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
      'www.h.com/?token=x',
      'token%3Dabc',
      'token%253Dabc',
      'a=1;token=x',
      'x=1&PHPSESSID=php-sess-9',
      'X-Amz-Credential=amz-cred-9',
      'access=access-9',
      'jwt=jwt-9',
      'pwd=pwd-9',
      '?sid=sid-9',
      'see javascript:alert(1)',
      'see https://u:p@',
      'Bearer bare-token',
      'sk-live-abc123',
      'a=1;ok=2',
      'ref ?foo=bar',
      'ref value%20space',
      'ref <script>',
      'ref \\slash',
      'ok=1/x=1'
    ];
    for (const [index, value] of badReferences.entries()) {
      const title = `N2 bad-ref-${index}`;
      const response = await request(server.baseUrl, 'POST', '/api/v1/sources', {
        title,
        category: 'personal_prompt',
        provider: '柏毅',
        source_reference: value,
        raw_text: '不應寫入'
      });
      assert.equal(response.status, 400, `${value}: ${response.text}`);
      assert.equal(response.json.error.code, 'validation_error');
      assert.equal(response.json.error.details[0].field, 'source_reference');
      assert.equal(response.json.error.details[0].code, 'invalid_url');
      for (const secret of ['bearer', 'token=', 'token%3D', 'amz-cred-9', 'php-sess-9']) {
        assert.equal(response.text.includes(secret), false, `${value} response leaked ${secret}`);
      }
    }

    const after = await server.api.db.query(
      `SELECT
         (SELECT count(*)::int FROM sources) AS sources,
         (SELECT count(*)::int FROM source_snapshots) AS snapshots`
    );
    assert.deepEqual(after.rows[0], before.rows[0]);
    const badRows = await server.api.db.query(
      "SELECT count(*)::int AS count FROM sources WHERE title LIKE 'N2 bad-%'"
    );
    assert.equal(badRows.rows[0].count, 0);
  });

  it('R1: accepts and preserves Traditional-Chinese fullwidth punctuation in plain source_reference over HTTP+PG, rejects credential/scheme/ASCII meta probes', async () => {
    const positiveReferences = [
      '《原神》官方角色頁 §3',
      '第3集，官方網站',
      '「角色設定集」p.12',
      '作者：某某',
      '角色設定（初版）',
      '《原神》：角色設定；「初版」！—…・（測試）'
    ];
    for (const [index, reference] of positiveReferences.entries()) {
      const title = `R1 全形標點正例 ${index}`;
      const rawText = `R1 原文 ${index}：保留全形標點`;
      const created = await request(server.baseUrl, 'POST', '/api/v1/sources', {
        title,
        category: 'official_skill',
        provider: '柏毅',
        source_reference: reference,
        raw_text: rawText
      });
      assert.equal(created.status, 201, `${reference}: ${created.text}`);
      assert.equal(created.json.source.source_reference, reference);
      assert.equal(created.json.snapshot.captured_source.source_reference, reference);
      const sourceRow = await server.api.db.query(
        'SELECT source_reference FROM sources WHERE id = $1::uuid',
        [created.json.source.id]
      );
      assert.equal(sourceRow.rows[0].source_reference, reference);
      const snapshotRow = await server.api.db.query(
        'SELECT captured_source::text AS captured FROM source_snapshots WHERE id = $1::uuid',
        [created.json.snapshot.id]
      );
      assert.equal(JSON.parse(snapshotRow.rows[0].captured).source_reference, reference);
      const fetchedSource = await request(
        server.baseUrl,
        'GET',
        `/api/v1/sources/${created.json.source.id}`
      );
      assert.equal(fetchedSource.status, 200);
      assert.equal(fetchedSource.json.source_reference, reference);
      const fetchedSnapshot = await request(
        server.baseUrl,
        'GET',
        `/api/v1/source_snapshots/${created.json.snapshot.id}`
      );
      assert.equal(fetchedSnapshot.status, 200);
      assert.equal(fetchedSnapshot.json.captured_source.source_reference, reference);
      assert.equal(fetchedSnapshot.json.raw_text, rawText);
    }

    const beforeBad = await server.api.db.query(
      `SELECT
         (SELECT count(*)::int FROM sources) AS sources,
         (SELECT count(*)::int FROM source_snapshots) AS snapshots`
    );
    const badReferences = [
      'token=abc',
      'Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
      'sk-proj-abc123',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'www.h.com/?token=x',
      '角色=設定',
      '角色?設定',
      '角色&設定',
      '角色%20設定',
      '角色<設定>',
      '角色；token=abc',
      '角色＝設定',
      '角色？設定',
      '角色＆設定',
      '角色％20設定',
      '角色＜設定＞',
      '角色＞設定'
    ];
    for (const [index, reference] of badReferences.entries()) {
      const title = `R1 安全反例 ${index}`;
      const response = await request(server.baseUrl, 'POST', '/api/v1/sources', {
        title,
        category: 'official_skill',
        provider: '柏毅',
        source_reference: reference,
        raw_text: '不應寫入'
      });
      assert.equal(response.status, 400, `${reference}: ${response.text}`);
      assert.equal(response.json.error.code, 'validation_error');
      assert.equal(response.json.error.details[0].field, 'source_reference');
      assert.equal(response.json.error.details[0].code, 'invalid_url');
    }
    const afterBad = await server.api.db.query(
      `SELECT
         (SELECT count(*)::int FROM sources) AS sources,
         (SELECT count(*)::int FROM source_snapshots) AS snapshots`
    );
    assert.deepEqual(afterBad.rows[0], beforeBad.rows[0]);
    const badRows = await server.api.db.query(
      "SELECT count(*)::int AS count FROM sources WHERE title LIKE 'R1 安全反例 %'"
    );
    assert.equal(badRows.rows[0].count, 0);
  });

  it('R1-B1: NFKC/decoded scheme guards reject fullwidth-colon/letter and fullwidth-meta probes, and embedded URL match stops at fullwidth punctuation', async () => {
    const before = await server.api.db.query(
      `SELECT
         (SELECT count(*)::int FROM sources) AS sources,
         (SELECT count(*)::int FROM source_snapshots) AS snapshots`
    );
    const blockedReferences = [
      'javascript：alert(1)',
      'javascript:alert(1)',
      'data：text/html',
      'data:text/html',
      'file：///etc/passwd',
      'file:///etc/passwd',
      'vbscript：x',
      'vbscript:x',
      'https：//evil.example/p？x',
      'https：//evil.example/p',
      'ｊａｖａｓｃｒｉｐｔ:alert(1)',
      'ｈｔｔｐｓ：//evil.example/p',
      'token＝abc',
      'sk-proj-abc123',
      '角色＆設定',
      '角色％20設定',
      '角色＜設定＞',
      '角色＝設定',
      '角色？設定',
      '角色＞設定',
      '角色＜設定',
      'see https：//evil.example/p'
    ];
    for (const [index, reference] of blockedReferences.entries()) {
      const title = `R1-B1 安全反例 ${index}`;
      const response = await request(server.baseUrl, 'POST', '/api/v1/sources', {
        title,
        category: 'official_skill',
        provider: '柏毅',
        source_reference: reference,
        raw_text: '不應寫入'
      });
      assert.equal(response.status, 400, `${reference}: ${response.text}`);
      assert.equal(response.json.error.code, 'validation_error');
      assert.equal(response.json.error.details[0].field, 'source_reference');
      assert.equal(response.json.error.details[0].code, 'invalid_url');
    }
    const after = await server.api.db.query(
      `SELECT
         (SELECT count(*)::int FROM sources) AS sources,
         (SELECT count(*)::int FROM source_snapshots) AS snapshots`
    );
    assert.deepEqual(after.rows[0], before.rows[0]);
    const badRows = await server.api.db.query(
      "SELECT count(*)::int AS count FROM sources WHERE title LIKE 'R1-B1 安全反例 %'"
    );
    assert.equal(badRows.rows[0].count, 0);

    // No generic ASCII-scheme-prefix rejection: Chinese/ASCII labels such as
    // Note: §3 / Note：§3 / MOSS：官方 remain safe plain references and are not
    // interpreted as schemes (only dangerous schemes/uncleaned URLs are blocked).
    for (const allowedLabel of ['Note: §3', 'Note：§3', 'MOSS：官方']) {
      const title = `R1-B1 安全標籤 ${allowedLabel}`;
      const labelResponse = await request(server.baseUrl, 'POST', '/api/v1/sources', {
        title,
        category: 'official_skill',
        provider: '柏毅',
        source_reference: allowedLabel,
        raw_text: '安全標籤原文'
      });
      assert.equal(labelResponse.status, 201, `${allowedLabel}: ${labelResponse.text}`);
      assert.equal(labelResponse.json.source.source_reference, allowedLabel);
      assert.equal(labelResponse.json.snapshot.captured_source.source_reference, allowedLabel);
      const fetchedLabel = await request(
        server.baseUrl,
        'GET',
        `/api/v1/source_snapshots/${labelResponse.json.snapshot.id}`
      );
      assert.equal(fetchedLabel.status, 200);
      assert.equal(fetchedLabel.json.captured_source.source_reference, allowedLabel);
    }

    const embeddedReference = '參見 https://u:p@h/ref?token=seg-token-1&ok=1，後續《說明》';
    const embeddedExpected = '參見 https://h/ref?ok=1，後續《說明》';
    const embedded = await request(server.baseUrl, 'POST', '/api/v1/sources', {
      title: 'R1-B1 內嵌 URL 全形標點邊界',
      category: 'official_skill',
      provider: '柏毅',
      source_reference: embeddedReference,
      raw_text: '內嵌 URL 邊界原文'
    });
    assert.equal(embedded.status, 201, embedded.text);
    assert.equal(embedded.json.source.source_reference, embeddedExpected);
    assert.equal(embedded.json.snapshot.captured_source.source_reference, embeddedExpected);
    const embeddedRow = await server.api.db.query(
      `SELECT s.source_reference AS source_ref,
              ss.captured_source->>'source_reference' AS captured_ref
       FROM sources s JOIN source_snapshots ss ON ss.source_id = s.id
       WHERE s.id = $1::uuid AND ss.id = $2::uuid`,
      [embedded.json.source.id, embedded.json.snapshot.id]
    );
    assert.equal(embeddedRow.rows[0].source_ref, embeddedExpected);
    assert.equal(embeddedRow.rows[0].captured_ref, embeddedExpected);
    const embeddedSource = await request(
      server.baseUrl,
      'GET',
      `/api/v1/sources/${embedded.json.source.id}`
    );
    assert.equal(embeddedSource.status, 200);
    assert.equal(embeddedSource.json.source_reference, embeddedExpected);
    const embeddedSnapshot = await request(
      server.baseUrl,
      'GET',
      `/api/v1/source_snapshots/${embedded.json.snapshot.id}`
    );
    assert.equal(embeddedSnapshot.status, 200);
    assert.equal(embeddedSnapshot.json.captured_source.source_reference, embeddedExpected);
    assert.equal(embedded.text.includes('seg-token-1'), false);
    assert.equal(embedded.text.includes('u:p'), false);
  });

  it('rejects unparseable source_url or URL-like source_reference with 400 and writes nothing', async () => {
    const before = await server.api.db.query(
      `SELECT
         (SELECT count(*)::int FROM sources) AS sources,
         (SELECT count(*)::int FROM source_snapshots) AS snapshots`
    );
    const badUrl = await request(server.baseUrl, 'POST', '/api/v1/sources', {
      title: '無法解析 URL',
      category: 'personal_prompt',
      provider: '柏毅',
      source_url: 'not a valid url',
      raw_text: '原文'
    });
    assert.equal(badUrl.status, 400, badUrl.text);
    assert.equal(badUrl.json.error.code, 'validation_error');
    assert.equal(badUrl.json.error.details[0].field, 'source_url');
    assert.equal(badUrl.json.error.details[0].code, 'invalid_url');

    const badReference = await request(server.baseUrl, 'POST', '/api/v1/sources', {
      title: '無法解析參考 URL',
      category: 'personal_prompt',
      provider: '柏毅',
      source_reference: 'https://u:p@',
      raw_text: '原文'
    });
    assert.equal(badReference.status, 400, badReference.text);
    assert.equal(badReference.json.error.code, 'validation_error');
    assert.equal(badReference.json.error.details[0].field, 'source_reference');
    assert.equal(badReference.json.error.details[0].code, 'invalid_url');

    const after = await server.api.db.query(
      `SELECT
         (SELECT count(*)::int FROM sources) AS sources,
         (SELECT count(*)::int FROM source_snapshots) AS snapshots`
    );
    assert.deepEqual(after.rows[0], before.rows[0]);
    const badRows = await server.api.db.query(
      "SELECT count(*)::int AS count FROM sources WHERE title IN ('無法解析 URL', '無法解析參考 URL')"
    );
    assert.equal(badRows.rows[0].count, 0);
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

  it('serializes concurrent appendSnapshot per source with advisory lock and does not block other sources', async () => {
    const createdA = await request(server.baseUrl, 'POST', '/api/v1/sources', {
      title: '併發快照來源 A',
      category: 'personal_prompt',
      provider: '柏毅',
      raw_text: 'A 初始原文'
    });
    assert.equal(createdA.status, 201, createdA.text);
    const sourceA = createdA.json.source.id;

    const createdB = await request(server.baseUrl, 'POST', '/api/v1/sources', {
      title: '併發快照來源 B',
      category: 'personal_prompt',
      provider: '柏毅',
      raw_text: 'B 初始原文'
    });
    assert.equal(createdB.status, 201, createdB.text);
    const sourceB = createdB.json.source.id;

    // Same source: 5 parallel appends must serialize with unique contiguous versions.
    const parallel = await Promise.all(
      Array.from({ length: 5 }, (_, index) =>
        request(server.baseUrl, 'POST', `/api/v1/sources/${sourceA}/snapshots`, {
          raw_text: `A 併發內容 ${index}`
        })
      )
    );
    assert.deepEqual(
      parallel.map((r) => r.status),
      [201, 201, 201, 201, 201]
    );
    const numbers = parallel.map((r) => r.json.snapshot_number).sort((a, b) => a - b);
    assert.deepEqual(numbers, [2, 3, 4, 5, 6]);
    const rowsA = await server.api.db.query(
      'SELECT version_no FROM source_snapshots WHERE source_id = $1::uuid ORDER BY version_no',
      [sourceA]
    );
    assert.deepEqual(rowsA.rows.map((row: any) => row.version_no), [1, 2, 3, 4, 5, 6]);

    // Cross-source: hold the source-A advisory lock in a transaction; append to A
    // waits, while append to B still completes promptly.
    const lockClient = await server.adminDb.connect();
    try {
      await lockClient.query('BEGIN');
      await lockClient.query('SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))', [
        sourceA
      ]);
      let aSettled = false;
      const pendingA = request(server.baseUrl, 'POST', `/api/v1/sources/${sourceA}/snapshots`, {
        raw_text: 'A 被鎖住等待'
      }).then((response) => {
        aSettled = true;
        return response;
      });
      await new Promise((resolve) => setTimeout(resolve, 150));
      assert.equal(aSettled, false, 'source A append must wait for same-source advisory lock');

      const bPromise = request(server.baseUrl, 'POST', `/api/v1/sources/${sourceB}/snapshots`, {
        raw_text: 'B 不應被 A 阻塞'
      });
      const bResult = await Promise.race([
        bPromise,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('append to source B was blocked by source A lock')), 3000)
        )
      ]);
      assert.equal(bResult.status, 201, bResult.text);
      assert.equal(bResult.json.snapshot_number, 2);
      assert.equal(aSettled, false, 'source A append must still be waiting until lock release');

      await lockClient.query('ROLLBACK');
      const aResult = await pendingA;
      assert.equal(aResult.status, 201, aResult.text);
      assert.equal(aResult.json.snapshot_number, 7);
    } finally {
      await lockClient.release();
    }
  });

  it('rejects third-party authorization inheritance with 422 and tracks third-party false plus redistribution evidence', async () => {
    const beforeCounts = await server.api.db.query(
      `SELECT
         (SELECT count(*)::int FROM sources) AS sources,
         (SELECT count(*)::int FROM source_snapshots) AS snapshots`
    );

    const forbidden = await request(server.baseUrl, 'POST', '/api/v1/sources', {
      title: '第三方不得繼承本人確認',
      category: 'community_skill',
      provider: '第三方網站',
      authorization_confirmed_by_boyi: true,
      third_party_auto_fetched: true,
      raw_text: '第三方內容不得繼承授權'
    });
    assert.equal(forbidden.status, 422, forbidden.text);
    assert.equal(forbidden.json.error.code, 'authorization_inheritance_forbidden');
    assert.equal(typeof forbidden.json.error.message, 'string');
    assert.ok(forbidden.json.error.message.length > 0);
    assert.equal(forbidden.json.error.details[0].field, 'authorization_confirmed_by_boyi');
    assert.equal(forbidden.json.error.details[0].code, 'authorization_inheritance_forbidden');
    assert.equal('source' in forbidden.json, false, '422 must not return a created source');
    assert.equal('snapshot' in forbidden.json, false, '422 must not return a created snapshot');
    const afterCounts = await server.api.db.query(
      `SELECT
         (SELECT count(*)::int FROM sources) AS sources,
         (SELECT count(*)::int FROM source_snapshots) AS snapshots`
    );
    assert.deepEqual(afterCounts.rows[0], beforeCounts.rows[0], '422 must write neither source nor snapshot rows');
    const forbiddenSourceRows = await server.api.db.query(
      "SELECT count(*)::int AS count FROM sources WHERE title = '第三方不得繼承本人確認'"
    );
    assert.equal(forbiddenSourceRows.rows[0].count, 0);

    // Nested C-style authorization.self_confirmed is not an accepted B alias; it is
    // rejected as an unknown field and also writes nothing.
    const nestedAlias = await request(server.baseUrl, 'POST', '/api/v1/sources', {
      title: '第三方巢狀別名不得繼承',
      category: 'community_skill',
      provider: '第三方網站',
      third_party_auto_fetched: true,
      authorization: { self_confirmed: true },
      raw_text: '第三方內容'
    });
    assert.equal(nestedAlias.status, 400, nestedAlias.text);
    assert.equal(nestedAlias.json.error.code, 'validation_error');
    assert.equal(nestedAlias.json.error.details[0].field, 'authorization');
    assert.equal(nestedAlias.json.error.details[0].code, 'unknown_field');
    const aliasSourceRows = await server.api.db.query(
      "SELECT count(*)::int AS count FROM sources WHERE title = '第三方巢狀別名不得繼承'"
    );
    assert.equal(aliasSourceRows.rows[0].count, 0);

    const thirdParty = await request(server.baseUrl, 'POST', '/api/v1/sources', {
      title: '第三方自動抓取來源',
      category: 'community_skill',
      provider: '第三方網站',
      authorization_confirmed_by_boyi: false,
      third_party_auto_fetched: true,
      raw_text: '第三方內容'
    });
    assert.equal(thirdParty.status, 201, thirdParty.text);
    assert.equal(thirdParty.json.source.authorization_confirmed_by_boyi, false);
    assert.equal(thirdParty.json.source.third_party_auto_fetched, true);
    assert.equal(thirdParty.json.source.boyi_authorization_effective, false);
    assert.equal(thirdParty.json.snapshot.captured_source.authorization_confirmed_by_boyi, false);
    assert.equal(thirdParty.json.snapshot.captured_source.third_party_auto_fetched, true);
    assert.equal(thirdParty.json.snapshot.captured_source.boyi_authorization_effective, false);
    assert.equal(thirdParty.json.source.redistribution_allowed, false);
    assert.equal(thirdParty.json.source.redistribution_status, 'not_evaluated');
    const thirdPartyRow = await server.api.db.query(
      'SELECT provenance_type, personal_authorized FROM sources WHERE id = $1::uuid',
      [thirdParty.json.source.id]
    );
    assert.equal(thirdPartyRow.rows[0].provenance_type, 'third_party_auto_crawl');
    assert.equal(thirdPartyRow.rows[0].personal_authorized, false);

    // There is no source update route, and appending a snapshot cannot set or
    // inherit authorization flags; both paths stay fail-closed.
    for (const method of ['PATCH', 'PUT']) {
      const mutation = await request(
        server.baseUrl,
        method,
        `/api/v1/sources/${thirdParty.json.source.id}`,
        {
          third_party_auto_fetched: true,
          authorization_confirmed_by_boyi: true
        }
      );
      assert.equal(mutation.status, 405, mutation.text);
      assert.equal(mutation.json.error.code, 'method_not_allowed');
    }
    const snapshotMutation = await request(
      server.baseUrl,
      'POST',
      `/api/v1/sources/${thirdParty.json.source.id}/snapshots`,
      { raw_text: '下一版', authorization_confirmed_by_boyi: true }
    );
    assert.equal(snapshotMutation.status, 400, snapshotMutation.text);
    assert.equal(snapshotMutation.json.error.code, 'validation_error');
    assert.equal(snapshotMutation.json.error.details[0].field, 'authorization_confirmed_by_boyi');
    assert.equal(snapshotMutation.json.error.details[0].code, 'unknown_field');
    const unchangedSource = await request(
      server.baseUrl,
      'GET',
      `/api/v1/sources/${thirdParty.json.source.id}`
    );
    assert.equal(unchangedSource.status, 200);
    assert.equal(unchangedSource.json.snapshot_count, 1);
    assert.equal(unchangedSource.json.authorization_confirmed_by_boyi, false);
    assert.equal(unchangedSource.json.boyi_authorization_effective, false);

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
      redistribution_evidence: { reference: '授權信 2026-12-01 #A-7', allows_redistribution: true },
      raw_text: '可再散布原文'
    });
    assert.equal(redistribution.status, 201);
    assert.equal(redistribution.json.source.redistribution_allowed, true);
    assert.equal(redistribution.json.source.redistribution_status, 'allowed');
    assert.deepEqual(redistribution.json.source.redistribution_evidence, {
      reference: '授權信 2026-12-01 #A-7',
      allows_redistribution: true
    });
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
      server.adminDb.query('UPDATE source_snapshots SET raw_content = $1 WHERE id = $2::uuid', [
        '竄改',
        snapshotId
      ]),
      /immutable/
    );
    await assert.rejects(
      server.adminDb.query('DELETE FROM source_snapshots WHERE id = $1::uuid', [snapshotId]),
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

    await server.adminDb.query(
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

    const incompleteInsert = await server.adminDb.query(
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

  it('supports canonical redistribution evidence three states and rejects legacy string writes', async () => {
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
    const storedNullEvidence = await server.api.db.query(
      'SELECT redistribution_evidence FROM sources WHERE id = $1::uuid',
      [notEvaluated.json.source.id]
    );
    assert.deepEqual(storedNullEvidence.rows[0].redistribution_evidence, {});

    const legacyWrite = await request(server.baseUrl, 'POST', '/api/v1/sources', {
      title: '舊字串 evidence',
      category: 'personal_prompt',
      provider: '柏毅',
      redistribution_authorization_evidence: 'legacy ref-001',
      raw_text: 'legacy 原文'
    });
    assert.equal(legacyWrite.status, 400);
    assert.equal(legacyWrite.json.error.code, 'validation_error');
    assert.equal(legacyWrite.json.error.details[0].field, 'redistribution_authorization_evidence');
    assert.equal(legacyWrite.json.error.details[0].code, 'legacy_field_not_writable');
    const legacyWriteCount = await server.api.db.query(
      "SELECT count(*)::int AS count FROM sources WHERE title = '舊字串 evidence'"
    );
    assert.equal(legacyWriteCount.rows[0].count, 0);

    const malformedMissingBool = await request(server.baseUrl, 'POST', '/api/v1/sources', {
      title: 'malformed missing bool',
      category: 'personal_prompt',
      provider: '柏毅',
      redistribution_evidence: { reference: 'missing-bool' },
      raw_text: 'x'
    });
    assert.equal(malformedMissingBool.status, 400);
    assert.equal(malformedMissingBool.json.error.code, 'validation_error');
    assert.equal(malformedMissingBool.json.error.details[0].field, 'redistribution_evidence.allows_redistribution');

    const malformedUnknownKey = await request(server.baseUrl, 'POST', '/api/v1/sources', {
      title: 'malformed unknown key',
      category: 'personal_prompt',
      provider: '柏毅',
      redistribution_evidence: { reference: 'x', allows_redistribution: true, extra: 1 },
      raw_text: 'x'
    });
    assert.equal(malformedUnknownKey.status, 400);
    assert.equal(malformedUnknownKey.json.error.code, 'validation_error');
    assert.equal(malformedUnknownKey.json.error.details[0].code, 'unknown_field');

    const malformedWrongType = await request(server.baseUrl, 'POST', '/api/v1/sources', {
      title: 'malformed wrong type',
      category: 'personal_prompt',
      provider: '柏毅',
      redistribution_evidence: { reference: 'x', allows_redistribution: 'true' },
      raw_text: 'x'
    });
    assert.equal(malformedWrongType.status, 400);
    assert.equal(malformedWrongType.json.error.code, 'validation_error');
    assert.equal(malformedWrongType.json.error.details[0].field, 'redistribution_evidence.allows_redistribution');

    const malformedEmptyRef = await request(server.baseUrl, 'POST', '/api/v1/sources', {
      title: 'malformed empty ref',
      category: 'personal_prompt',
      provider: '柏毅',
      redistribution_evidence: { reference: '   ', allows_redistribution: true },
      raw_text: 'x'
    });
    assert.equal(malformedEmptyRef.status, 400);
    assert.equal(malformedEmptyRef.json.error.code, 'validation_error');

    const failedInsertCounts = await server.api.db.query(
      `SELECT count(*)::int AS count FROM sources
       WHERE title IN ('malformed missing bool', 'malformed unknown key', 'malformed wrong type', 'malformed empty ref')`
    );
    assert.equal(failedInsertCounts.rows[0].count, 0);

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

  it('fails closed on legacy/malformed stored evidence and old captured_source shapes without rewriting', async () => {
    const created = await request(server.baseUrl, 'POST', '/api/v1/sources', {
      title: 'fail-closed source',
      category: 'community_skill',
      provider: '第三方',
      third_party_auto_fetched: true,
      redistribution_evidence: { reference: 'deny-initial', allows_redistribution: false },
      raw_text: 'fail-closed 原文'
    });
    assert.equal(created.status, 201);
    const sourceId = created.json.source.id;
    const initialSnapshot = created.json.snapshot;
    assert.equal(initialSnapshot.captured_source.redistribution_status, 'denied');

    const fixtureSource = await request(
      server.baseUrl,
      'GET',
      '/api/v1/sources/10000000-0000-4000-8000-000000000001'
    );
    assert.equal(fixtureSource.status, 200);
    assert.equal(fixtureSource.json.redistribution_status, 'not_evaluated');
    assert.equal(fixtureSource.json.redistribution_evidence, null);
    assert.equal(fixtureSource.json.redistribution_allowed, false);

    // Legacy JSON string in sources.redistribution_evidence -> fail closed not_evaluated,
    // original string retained only in legacy display field; old snapshot stays frozen.
    await server.adminDb.query(
      "UPDATE sources SET redistribution_evidence = '\"legacy raw evidence\"'::jsonb WHERE id = $1::uuid",
      [sourceId]
    );
    const legacySource = await request(server.baseUrl, 'GET', `/api/v1/sources/${sourceId}`);
    assert.equal(legacySource.status, 200);
    assert.equal(legacySource.json.redistribution_status, 'not_evaluated');
    assert.equal(legacySource.json.redistribution_evidence, null);
    assert.equal(legacySource.json.redistribution_allowed, false);
    assert.equal(legacySource.json.redistribution_authorization_evidence, 'legacy raw evidence');
    const frozenSnapshot = await request(
      server.baseUrl,
      'GET',
      `/api/v1/source_snapshots/${initialSnapshot.id}`
    );
    assert.equal(frozenSnapshot.status, 200);
    assert.deepEqual(frozenSnapshot.json, initialSnapshot);
    assert.equal(frozenSnapshot.json.captured_source.redistribution_status, 'denied');

    // New snapshot from a legacy-string source freezes fail-closed values + legacy raw text.
    const afterLegacy = await request(
      server.baseUrl,
      'POST',
      `/api/v1/sources/${sourceId}/snapshots`,
      { raw_text: 'legacy-era snapshot' }
    );
    assert.equal(afterLegacy.status, 201);
    assert.equal(afterLegacy.json.captured_source.redistribution_status, 'not_evaluated');
    assert.equal(afterLegacy.json.captured_source.redistribution_evidence, null);
    assert.equal(afterLegacy.json.captured_source.redistribution_allowed, false);
    assert.equal(
      afterLegacy.json.captured_source.redistribution_authorization_evidence,
      'legacy raw evidence'
    );

    // Sources updated to canonical allowed must not rewrite an already-frozen snapshot.
    await server.adminDb.query(
      `UPDATE sources SET redistribution_evidence = '{"reference":"later-allowed","allows_redistribution":true}'::jsonb
       WHERE id = $1::uuid`,
      [sourceId]
    );
    const sourceNowAllowed = await request(server.baseUrl, 'GET', `/api/v1/sources/${sourceId}`);
    assert.equal(sourceNowAllowed.json.redistribution_status, 'allowed');
    const legacyEraSnapshot = await request(
      server.baseUrl,
      'GET',
      `/api/v1/source_snapshots/${afterLegacy.json.id}`
    );
    assert.deepEqual(legacyEraSnapshot.json, afterLegacy.json);

    // JSON null / malformed stored values all fail closed (no throw/409/inference).
    const malformedValues = [
      'null',
      '[]',
      '42',
      'true',
      '{"reference":"missing-bool"}',
      '{"reference":"x","allows_redistribution":true,"extra":1}',
      '{"reference":"","allows_redistribution":true}',
      '{"reference":"x","allows_redistribution":"true"}'
    ];
    for (const json of malformedValues) {
      await server.adminDb.query(
        `UPDATE sources SET redistribution_evidence = $1::jsonb WHERE id = $2::uuid`,
        [json, sourceId]
      );
      const response = await request(server.baseUrl, 'GET', `/api/v1/sources/${sourceId}`);
      assert.equal(response.status, 200, `json ${json} should not fail: ${response.text}`);
      assert.equal(response.json.redistribution_status, 'not_evaluated');
      assert.equal(response.json.redistribution_evidence, null);
      assert.equal(response.json.redistribution_allowed, false);
    }

    // Old 30075d9-shaped captured_source (no new evidence/status keys) with legacy string +
    // old redistribution_allowed=true is normalized fail-closed on read and NOT rewritten.
    const oldShapeCaptured = {
      source_id: sourceId,
      title: 'old-shape snapshot',
      category: 'community_skill',
      provider: '第三方',
      source_url: null,
      source_reference: null,
      authorization_confirmed_by_boyi: true,
      third_party_auto_fetched: true,
      boyi_authorization_effective: false,
      redistribution_authorization_evidence: 'legacy frozen raw',
      redistribution_allowed: true,
      metadata: {}
    };
    const oldInsert = await server.adminDb.query(
      `INSERT INTO source_snapshots
         (source_id, version_no, raw_title, raw_content, captured_by, metadata, captured_source)
       VALUES ($1::uuid, 99, 'old', 'old-shape content', 'test', '{}'::jsonb, $2::jsonb)
       RETURNING id, captured_source::text AS captured_text`,
      [sourceId, JSON.stringify(oldShapeCaptured)]
    );
    const oldSnapshotId = oldInsert.rows[0].id;
    const storedBefore = oldInsert.rows[0].captured_text;
    const oldRead = await request(server.baseUrl, 'GET', `/api/v1/source_snapshots/${oldSnapshotId}`);
    assert.equal(oldRead.status, 200, oldRead.text);
    assert.equal(oldRead.json.captured_source.authorization_confirmed_by_boyi, true);
    assert.equal(oldRead.json.captured_source.third_party_auto_fetched, true);
    assert.equal(oldRead.json.captured_source.boyi_authorization_effective, false);
    assert.equal(oldRead.json.captured_source.redistribution_status, 'not_evaluated');
    assert.equal(oldRead.json.captured_source.redistribution_evidence, null);
    assert.equal(oldRead.json.captured_source.redistribution_allowed, false);
    assert.equal(
      oldRead.json.captured_source.redistribution_authorization_evidence,
      'legacy frozen raw'
    );
    const storedAfter = await server.api.db.query(
      'SELECT captured_source::text AS captured_text FROM source_snapshots WHERE id = $1::uuid',
      [oldSnapshotId]
    );
    assert.equal(storedAfter.rows[0].captured_text, storedBefore);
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
