import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { after, before, beforeEach, describe, it } from 'node:test';
import { createApi } from '../src/app.ts';
import { request, startTestServer, type TestServer } from './helpers.ts';

const testDir = dirname(fileURLToPath(import.meta.url));
const cServicePath =
  process.env.AI_STUDIO_P0_ANALYSIS_SERVICE ??
  resolve(testDir, '../../../p0-analysis/analysis/src/service.ts');
if (!existsSync(cServicePath)) {
  throw new Error(
    `C 022d83d AnalysisService not found at ${cServicePath}; set AI_STUDIO_P0_ANALYSIS_SERVICE to the p0-analysis/analysis/src/service.ts path`
  );
}
const { AnalysisService } = (await import(pathToFileURL(cServicePath).href)) as {
  AnalysisService: new () => any;
};

interface StubRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: any;
  rawBody: string;
}

interface LoopbackStub {
  url: string;
  requests: StubRequest[];
  setStatus(status: number): void;
  setItemStatus(itemId: string, status: number): void;
  reset(): void;
  close(): Promise<void>;
}

async function startLoopbackStub(kind: 'local' | 'cloud'): Promise<LoopbackStub> {
  let status = 200;
  const itemStatuses = new Map<string, number>();
  const requests: StubRequest[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let parsed: any = null;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        parsed = null;
      }
      requests.push({
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: parsed,
        rawBody
      });
      const itemStatus =
        parsed && typeof parsed.item_id === 'string' ? itemStatuses.get(parsed.item_id) : undefined;
      const responseStatus = itemStatus ?? status;
      const payload = JSON.stringify({ ok: responseStatus >= 200 && responseStatus < 300, stub: kind });
      res.statusCode = responseStatus;
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Content-Length', Buffer.byteLength(payload, 'utf8').toString());
      res.end(payload);
    });
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}/stub-${kind}`,
    requests,
    setStatus(next: number) {
      status = next;
    },
    setItemStatus(itemId: string, next: number) {
      itemStatuses.set(itemId, next);
    },
    reset() {
      requests.length = 0;
      itemStatuses.clear();
    },
    async close() {
      await new Promise<void>((resolveClose, rejectClose) =>
        server.close((error) => (error ? rejectClose(error) : resolveClose()))
      );
    }
  };
}

interface BItem {
  label: string;
  source: any;
  snapshot: any;
  evidence?: { reference: string; allows_redistribution: boolean } | null;
}

function expectedEligibility(source: any): {
  selected_local_endpoint_send_eligible: boolean;
  selected_cloud_endpoint_send_eligible: boolean;
  redistribution_status: 'allowed' | 'denied' | 'not_evaluated';
} {
  const thirdParty = source.third_party_auto_fetched === true;
  const selfConfirmed = thirdParty ? false : source.boyi_authorization_effective === true;
  return {
    selected_local_endpoint_send_eligible: true,
    selected_cloud_endpoint_send_eligible: thirdParty ? true : selfConfirmed,
    redistribution_status: source.redistribution_status
  };
}

function cSourceInput(source: any, snapshot: any): Record<string, any> {
  const captured = snapshot.captured_source;
  const thirdParty = captured.third_party_auto_fetched === true;
  const selfConfirmed = thirdParty ? false : captured.boyi_authorization_effective === true;
  const authorization: Record<string, any> = { self_confirmed: selfConfirmed };
  if (selfConfirmed) authorization.confirmed_by = '柏毅';
  if (captured.redistribution_evidence) {
    authorization.redistribution_evidence = captured.redistribution_evidence;
  }
  return {
    category: source.category,
    provider: source.provider,
    title: source.title,
    ...(source.source_url ? { source_url: source.source_url } : {}),
    acquisition_mode: thirdParty ? 'third_party_auto_scrape' : 'manual',
    authorization
  };
}

async function cBaselineEligibility(source: any, snapshot: any): Promise<{
  selected_local_endpoint_send_eligible: boolean;
  selected_cloud_endpoint_send_eligible: boolean;
  redistribution_status: string;
}> {
  const captured = snapshot.captured_source;
  const service = new AnalysisService();
  const cSource = await service.create_source(cSourceInput(source, snapshot));
  const cSnapshot = await service.create_snapshot({
    source_id: cSource.id,
    content: snapshot.raw_text
  });
  assert.equal(
    cSource.authorization.self_confirmed,
    captured.third_party_auto_fetched ? false : captured.boyi_authorization_effective === true
  );
  if (captured.third_party_auto_fetched) {
    assert.equal(cSource.authorization.self_confirmed, false);
  }
  return {
    selected_local_endpoint_send_eligible: cSnapshot.selected_local_endpoint_send_eligible,
    selected_cloud_endpoint_send_eligible: cSnapshot.selected_cloud_endpoint_send_eligible,
    redistribution_status: cSnapshot.redistribution_status
  };
}

async function createBItem(
  baseUrl: string,
  label: string,
  options: {
    category: 'personal_prompt' | 'official_skill' | 'community_skill';
    confirmed?: boolean;
    thirdParty?: boolean;
    evidence?: { reference: string; allows_redistribution: boolean } | null;
  }
): Promise<BItem> {
  const body: Record<string, unknown> = {
    title: `submission-${label}`,
    category: options.category,
    provider: options.thirdParty ? 'third-party' : '柏毅',
    raw_text: `必要素材-${label}`,
    authorization_confirmed_by_boyi: options.confirmed === true,
    third_party_auto_fetched: options.thirdParty === true
  };
  if (options.evidence !== undefined) {
    body.redistribution_evidence = options.evidence;
  }
  const response = await request(baseUrl, 'POST', '/api/v1/sources', body);
  assert.equal(response.status, 201, `create source ${label}: ${response.text}`);
  return {
    label,
    source: response.json.source,
    snapshot: response.json.snapshot,
    evidence: options.evidence
  };
}

async function insertLegacyFrozenSnapshot(
  server: TestServer,
  label: string,
  source: any,
  capturedSource: Record<string, unknown>,
  rawText: string
): Promise<BItem> {
  const inserted = await server.adminDb.query(
    `INSERT INTO source_snapshots
       (source_id, version_no, raw_title, raw_content, captured_by, metadata, captured_source)
     VALUES (
       $1::uuid,
       (SELECT COALESCE(MAX(version_no), 0) + 1 FROM source_snapshots WHERE source_id = $1::uuid),
       $2, $3, 'test', '{}'::jsonb, $4::jsonb
     )
     RETURNING id`,
    [source.id, source.title, rawText, JSON.stringify(capturedSource)]
  );
  const snapshotResponse = await request(
    server.baseUrl,
    'GET',
    `/api/v1/source_snapshots/${inserted.rows[0].id}`
  );
  assert.equal(snapshotResponse.status, 200, snapshotResponse.text);
  return { label, source, snapshot: snapshotResponse.json };
}

function assertMinimalPayload(payload: any, item: BItem, endpointKind: 'local' | 'cloud', endpointLabel: string): void {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    assert.fail('Payload must be a JSON object');
  }
  assert.deepEqual(Object.keys(payload).sort(), [
    'content',
    'endpoint_kind',
    'endpoint_label',
    'item_id',
    'snapshot_id',
    'source_id',
    'submission_id'
  ]);
  assert.equal(payload.endpoint_kind, endpointKind);
  assert.equal(payload.endpoint_label, endpointLabel);
  assert.equal(payload.source_id, item.source.id);
  assert.equal(payload.snapshot_id, item.snapshot.id);
  assert.equal(payload.content, item.snapshot.raw_text);
  const serialized = JSON.stringify(payload).toLowerCase();
  for (const forbidden of [
    'authorization_confirmed_by_boyi',
    'boyi_authorization_effective',
    'third_party_auto_fetched',
    'redistribution',
    'metadata',
    'api_key',
    'token',
    'password',
    'secret',
    'credential'
  ]) {
    assert.equal(serialized.includes(forbidden), false, `payload must not contain ${forbidden}`);
  }
}

describe('analysis submissions B+C+PG+loopback stub integration', () => {
  let localStub: LoopbackStub;
  let cloudStub: LoopbackStub;
  let server: TestServer;

  before(async () => {
    localStub = await startLoopbackStub('local');
    cloudStub = await startLoopbackStub('cloud');
    server = await startTestServer({
      analysisEndpoints: { local: localStub.url, cloud: cloudStub.url }
    });
  });

  after(async () => {
    await server.close();
    await localStub.close();
    await cloudStub.close();
  });

  beforeEach(() => {
    localStub.reset();
    cloudStub.reset();
    localStub.setStatus(200);
    cloudStub.setStatus(200);
  });

  it('enforces single-item eligibility for all categories, third-party non-inheritance, and C 022d83d baseline', async () => {
    const categories: Array<'personal_prompt' | 'official_skill' | 'community_skill'> = [
      'personal_prompt',
      'official_skill',
      'community_skill'
    ];
    const unconfirmedItems: BItem[] = [];
    const confirmedItems: BItem[] = [];
    for (const category of categories) {
      unconfirmedItems.push(
        await createBItem(server.baseUrl, `unconfirmed-${category}`, { category, confirmed: false })
      );
      confirmedItems.push(
        await createBItem(server.baseUrl, `confirmed-${category}`, { category, confirmed: true })
      );
    }
    const thirdAllowed = await createBItem(server.baseUrl, 'third-party-allowed', {
      category: 'community_skill',
      thirdParty: true,
      confirmed: false,
      evidence: { reference: 'license-allow-001', allows_redistribution: true }
    });
    const thirdDenied = await createBItem(server.baseUrl, 'third-party-denied', {
      category: 'community_skill',
      thirdParty: true,
      confirmed: false,
      evidence: { reference: 'license-deny-001', allows_redistribution: false }
    });
    const thirdNotEvaluated = await createBItem(server.baseUrl, 'third-party-not-evaluated', {
      category: 'community_skill',
      thirdParty: true,
      confirmed: false
    });
    // New writes reject third_party_auto_fetched=true + authorization_confirmed_by_boyi=true.
    const forbiddenNewWrite = await request(server.baseUrl, 'POST', '/api/v1/sources', {
      title: 'submission-forbidden-third-raw-true',
      category: 'personal_prompt',
      provider: 'third-party',
      raw_text: '不得寫入',
      authorization_confirmed_by_boyi: true,
      third_party_auto_fetched: true
    });
    assert.equal(forbiddenNewWrite.status, 422, forbiddenNewWrite.text);
    assert.equal(forbiddenNewWrite.json.error.code, 'authorization_inheritance_forbidden');
    const forbiddenRows = await server.api.db.query(
      "SELECT count(*)::int AS count FROM sources WHERE title = 'submission-forbidden-third-raw-true'"
    );
    assert.equal(forbiddenRows.rows[0].count, 0);

    // Pre-existing frozen snapshot (created before the new-write 422 rule) may
    // contain third-party raw confirmed=true with effective=false; it stays
    // readable and sendable without ever inheriting confirmation.
    const thirdRawTrueBase = await createBItem(server.baseUrl, 'third-party-raw-true-legacy', {
      category: 'personal_prompt',
      thirdParty: true,
      confirmed: false,
      evidence: { reference: 'license-raw-true-denied', allows_redistribution: false }
    });
    const thirdRawTrue = await insertLegacyFrozenSnapshot(
      server,
      'third-party-raw-true-legacy',
      thirdRawTrueBase.source,
      {
        source_id: thirdRawTrueBase.source.id,
        title: thirdRawTrueBase.source.title,
        category: thirdRawTrueBase.source.category,
        provider: thirdRawTrueBase.source.provider,
        source_url: thirdRawTrueBase.source.source_url,
        source_reference: thirdRawTrueBase.source.source_reference,
        authorization_confirmed_by_boyi: true,
        third_party_auto_fetched: true,
        boyi_authorization_effective: false,
        redistribution_authorization_evidence: 'license-raw-true-denied',
        redistribution_allowed: false,
        redistribution_evidence: { reference: 'license-raw-true-denied', allows_redistribution: false },
        redistribution_status: 'denied',
        metadata: {}
      },
      'legacy frozen raw-true content'
    );
    assert.equal(thirdRawTrue.source.authorization_confirmed_by_boyi, false);
    assert.equal(thirdRawTrue.source.third_party_auto_fetched, true);
    assert.equal(thirdRawTrue.source.boyi_authorization_effective, false);
    assert.equal(thirdRawTrue.source.redistribution_status, 'denied');
    assert.equal(thirdRawTrue.snapshot.captured_source.authorization_confirmed_by_boyi, true);
    assert.equal(thirdRawTrue.snapshot.captured_source.third_party_auto_fetched, true);
    assert.equal(thirdRawTrue.snapshot.captured_source.boyi_authorization_effective, false);
    assert.deepEqual(thirdRawTrue.snapshot.captured_source.redistribution_evidence, {
      reference: 'license-raw-true-denied',
      allows_redistribution: false
    });
    assert.equal(thirdRawTrue.snapshot.captured_source.redistribution_status, 'denied');

    // Unconfirmed manual: all 3 categories local allowed, cloud blocked zero call or fallback.
    for (const item of unconfirmedItems) {
      const cEligibility = await cBaselineEligibility(item.source, item.snapshot);
      assert.deepEqual(cEligibility, expectedEligibility(item.source));
      assert.deepEqual(cEligibility, {
        selected_local_endpoint_send_eligible: true,
        selected_cloud_endpoint_send_eligible: false,
        redistribution_status: 'not_evaluated'
      });

      const blocked = await request(server.baseUrl, 'POST', '/api/v1/analysis/submissions', {
        endpoint_kind: 'cloud',
        endpoint_label: 'stub-cloud',
        items: [{ item_id: `${item.label}-cloud`, source_id: item.source.id, snapshot_id: item.snapshot.id }]
      });
      assert.equal(blocked.status, 200, blocked.text);
      assert.equal(blocked.json.sent_count, 0);
      assert.equal(blocked.json.blocked_count, 1);
      assert.equal(blocked.json.failed_count, 0);
      assert.deepEqual(blocked.json.results[0], {
        item_id: `${item.label}-cloud`,
        source_id: item.source.id,
        snapshot_id: item.snapshot.id,
        status: 'blocked',
        endpoint_call_attempted: false,
        eligibility: cEligibility,
        error: 'cloud_endpoint_not_eligible'
      });
      assert.equal(localStub.requests.length, 0, 'blocked cloud must not fall back to local');
      assert.equal(cloudStub.requests.length, 0, 'blocked cloud must make zero cloud calls');

      const localSent = await request(server.baseUrl, 'POST', '/api/v1/analysis/submissions', {
        endpoint_kind: 'local',
        endpoint_label: 'stub-local',
        items: [{ item_id: `${item.label}-local`, source_id: item.source.id, snapshot_id: item.snapshot.id }]
      });
      assert.equal(localSent.status, 200, localSent.text);
      assert.equal(localSent.json.sent_count, 1);
      assert.equal(localSent.json.results[0].status, 'sent');
      assert.equal(localSent.json.results[0].endpoint_call_attempted, true);
      assert.equal(localSent.json.results[0].error, null);
      assert.deepEqual(localSent.json.results[0].eligibility, cEligibility);
      assert.equal(localStub.requests.length, 1);
      assertMinimalPayload(localStub.requests[0]!.body, item, 'local', 'stub-local');
      assert.equal(cloudStub.requests.length, 0);
      localStub.reset();
    }

    // Confirmed manual: all 3 categories local+cloud eligible.
    for (const item of confirmedItems) {
      const cEligibility = await cBaselineEligibility(item.source, item.snapshot);
      assert.deepEqual(cEligibility, {
        selected_local_endpoint_send_eligible: true,
        selected_cloud_endpoint_send_eligible: true,
        redistribution_status: 'not_evaluated'
      });
      const submitted = await request(server.baseUrl, 'POST', '/api/v1/analysis/submissions', {
        endpoint_kind: 'cloud',
        endpoint_label: 'stub-cloud',
        items: [{ item_id: `${item.label}-cloud`, source_id: item.source.id, snapshot_id: item.snapshot.id }]
      });
      assert.equal(submitted.status, 200, submitted.text);
      assert.equal(submitted.json.sent_count, 1);
      assert.equal(submitted.json.results[0].status, 'sent');
      assert.deepEqual(submitted.json.results[0].eligibility, cEligibility);
      assert.equal(cloudStub.requests.length, 1);
      assertMinimalPayload(cloudStub.requests[0]!.body, item, 'cloud', 'stub-cloud');
      assert.equal(localStub.requests.length, 0);
      cloudStub.reset();
    }

    // Third-party: local/cloud eligible, self_confirmed false, no authorization/redistribution in payload.
    for (const [item, expectedStatus] of [
      [thirdAllowed, 'allowed'],
      [thirdDenied, 'denied'],
      [thirdNotEvaluated, 'not_evaluated'],
      [thirdRawTrue, 'denied']
    ] as const) {
      const cEligibility = await cBaselineEligibility(item.source, item.snapshot);
      assert.deepEqual(cEligibility, {
        selected_local_endpoint_send_eligible: true,
        selected_cloud_endpoint_send_eligible: true,
        redistribution_status: expectedStatus
      });
      assert.equal(item.source.redistribution_status, expectedStatus);
      assert.equal(item.snapshot.captured_source.redistribution_status, expectedStatus);
      assert.equal(item.source.redistribution_allowed, expectedStatus === 'allowed');

      const submitted = await request(server.baseUrl, 'POST', '/api/v1/analysis/submissions', {
        endpoint_kind: 'cloud',
        endpoint_label: 'stub-cloud',
        items: [{ item_id: `${item.label}-cloud`, source_id: item.source.id, snapshot_id: item.snapshot.id }]
      });
      assert.equal(submitted.status, 200, submitted.text);
      assert.equal(submitted.json.sent_count, 1);
      assert.deepEqual(submitted.json.results[0].eligibility, cEligibility);
      assert.equal(cloudStub.requests.length, 1);
      assertMinimalPayload(cloudStub.requests[0]!.body, item, 'cloud', 'stub-cloud');
      const payload = cloudStub.requests[0]!.body;
      assert.equal('authorization_confirmed_by_boyi' in payload, false);
      assert.equal('redistribution_evidence' in payload, false);
      cloudStub.reset();
    }
  });

  it('reads and sends legacy frozen third-party snapshots with legacy string evidence and raw confirmed=true/effective=false without inheritance', async () => {
    const base = await createBItem(server.baseUrl, 'legacy-string-base', {
      category: 'community_skill',
      thirdParty: true,
      confirmed: false,
      evidence: { reference: 'new-evidence-denied', allows_redistribution: false }
    });
    const legacy = await insertLegacyFrozenSnapshot(
      server,
      'legacy-string-third-party-raw-true',
      base.source,
      {
        source_id: base.source.id,
        title: base.source.title,
        category: base.source.category,
        provider: base.source.provider,
        source_url: base.source.source_url,
        source_reference: base.source.source_reference,
        authorization_confirmed_by_boyi: true,
        third_party_auto_fetched: true,
        boyi_authorization_effective: false,
        redistribution_authorization_evidence: 'legacy frozen raw evidence',
        redistribution_allowed: true,
        metadata: {}
      },
      'legacy string content'
    );

    const snapshotRead = await request(
      server.baseUrl,
      'GET',
      `/api/v1/source_snapshots/${legacy.snapshot.id}`
    );
    assert.equal(snapshotRead.status, 200, snapshotRead.text);
    assert.equal(snapshotRead.json.captured_source.authorization_confirmed_by_boyi, true);
    assert.equal(snapshotRead.json.captured_source.third_party_auto_fetched, true);
    assert.equal(snapshotRead.json.captured_source.boyi_authorization_effective, false);
    assert.equal(snapshotRead.json.captured_source.redistribution_status, 'not_evaluated');
    assert.equal(snapshotRead.json.captured_source.redistribution_evidence, null);
    assert.equal(snapshotRead.json.captured_source.redistribution_allowed, false);
    assert.equal(
      snapshotRead.json.captured_source.redistribution_authorization_evidence,
      'legacy frozen raw evidence'
    );
    const sourceRead = await request(server.baseUrl, 'GET', `/api/v1/sources/${base.source.id}`);
    assert.equal(sourceRead.status, 200, sourceRead.text);

    const cEligibility = await cBaselineEligibility(base.source, snapshotRead.json);
    assert.deepEqual(cEligibility, {
      selected_local_endpoint_send_eligible: true,
      selected_cloud_endpoint_send_eligible: true,
      redistribution_status: 'not_evaluated'
    });
    // Third-party legacy raw confirmed=true still maps to C self_confirmed=false.
    assert.equal(legacy.source.boyi_authorization_effective, false);

    const submitted = await request(server.baseUrl, 'POST', '/api/v1/analysis/submissions', {
      endpoint_kind: 'cloud',
      endpoint_label: 'stub-cloud',
      items: [
        {
          item_id: 'legacy-string-third-party',
          source_id: legacy.source.id,
          snapshot_id: snapshotRead.json.id
        }
      ]
    });
    assert.equal(submitted.status, 200, submitted.text);
    assert.equal(submitted.json.sent_count, 1);
    assert.equal(submitted.json.blocked_count, 0);
    assert.equal(submitted.json.failed_count, 0);
    assert.deepEqual(submitted.json.results[0].eligibility, cEligibility);
    assert.equal(submitted.json.results[0].status, 'sent');
    assert.equal(cloudStub.requests.length, 1);
    assertMinimalPayload(cloudStub.requests[0]!.body, legacy, 'cloud', 'stub-cloud');
    const payload = cloudStub.requests[0]!.body;
    assert.equal('authorization_confirmed_by_boyi' in payload, false);
    assert.equal('redistribution_evidence' in payload, false);
    assert.equal('redistribution_status' in payload, false);
  });

  it('mixed batch routes eligible items only, keeps unconfirmed blocked with zero calls and no fallback, and matches C baseline per item', async () => {
    const unconfirmed = await createBItem(server.baseUrl, 'mixed-unconfirmed-personal', {
      category: 'personal_prompt',
      confirmed: false
    });
    const confirmed = await createBItem(server.baseUrl, 'mixed-confirmed-official', {
      category: 'official_skill',
      confirmed: true
    });
    const third = await createBItem(server.baseUrl, 'mixed-third-party', {
      category: 'community_skill',
      thirdParty: true,
      confirmed: false,
      evidence: { reference: 'mixed-license', allows_redistribution: true }
    });
    const items = [unconfirmed, confirmed, third];
    const requestItems = items.map((item) => ({
      item_id: item.label,
      source_id: item.source.id,
      snapshot_id: item.snapshot.id
    }));

    const cloudMixed = await request(server.baseUrl, 'POST', '/api/v1/analysis/submissions', {
      endpoint_kind: 'cloud',
      endpoint_label: 'stub-cloud',
      items: requestItems
    });
    assert.equal(cloudMixed.status, 200, cloudMixed.text);
    assert.equal(cloudMixed.json.sent_count, 2);
    assert.equal(cloudMixed.json.blocked_count, 1);
    assert.equal(cloudMixed.json.failed_count, 0);
    assert.deepEqual(
      cloudMixed.json.results.map((r: any) => [r.item_id, r.status, r.endpoint_call_attempted, r.error]),
      [
        [unconfirmed.label, 'blocked', false, 'cloud_endpoint_not_eligible'],
        [confirmed.label, 'sent', true, null],
        [third.label, 'sent', true, null]
      ]
    );
    for (const item of items) {
      assert.deepEqual(
        cloudMixed.json.results.find((r: any) => r.item_id === item.label).eligibility,
        await cBaselineEligibility(item.source, item.snapshot)
      );
    }
    assert.equal(cloudStub.requests.length, 2);
    assert.equal(localStub.requests.length, 0, 'no cloud->local fallback');
    const cloudPayloads = cloudStub.requests.map((r) => r.body);
    assert.deepEqual(
      cloudPayloads.map((p) => p.item_id).sort(),
      [confirmed.label, third.label].sort()
    );
    for (const payload of cloudPayloads) {
      const item = items.find((entry) => entry.label === payload.item_id);
      assert.ok(item);
      assertMinimalPayload(payload, item, 'cloud', 'stub-cloud');
    }
    cloudStub.reset();

    const localMixed = await request(server.baseUrl, 'POST', '/api/v1/analysis/submissions', {
      endpoint_kind: 'local',
      endpoint_label: 'stub-local',
      items: requestItems
    });
    assert.equal(localMixed.status, 200, localMixed.text);
    assert.equal(localMixed.json.sent_count, 3);
    assert.equal(localMixed.json.blocked_count, 0);
    assert.equal(localStub.requests.length, 3);
    assert.equal(cloudStub.requests.length, 0);
    assert.deepEqual(
      localMixed.json.results.map((r: any) => [r.item_id, r.status]),
      items.map((item) => [item.label, 'sent'])
    );
  });

  it('mixed batch isolates one per-item endpoint failure while other items are sent', async () => {
    const a = await createBItem(server.baseUrl, 'partial-failure-a', {
      category: 'personal_prompt',
      confirmed: true
    });
    const b = await createBItem(server.baseUrl, 'partial-failure-b', {
      category: 'official_skill',
      confirmed: true
    });
    const c = await createBItem(server.baseUrl, 'partial-failure-c', {
      category: 'community_skill',
      confirmed: true
    });
    localStub.setItemStatus('partial-failure-b', 500);
    const submitted = await request(server.baseUrl, 'POST', '/api/v1/analysis/submissions', {
      endpoint_kind: 'local',
      endpoint_label: 'stub-local',
      items: [a, b, c].map((item) => ({
        item_id: item.label,
        source_id: item.source.id,
        snapshot_id: item.snapshot.id
      }))
    });
    assert.equal(submitted.status, 200, submitted.text);
    assert.equal(submitted.json.sent_count, 2);
    assert.equal(submitted.json.failed_count, 1);
    assert.equal(submitted.json.blocked_count, 0);
    assert.deepEqual(
      submitted.json.results.map((r: any) => [r.item_id, r.status, r.endpoint_call_attempted, r.error]),
      [
        ['partial-failure-a', 'sent', true, null],
        ['partial-failure-b', 'failed', true, 'endpoint_error'],
        ['partial-failure-c', 'sent', true, null]
      ]
    );
    assert.equal(localStub.requests.length, 3, 'each item is attempted exactly once (no retry)');
    assert.equal(cloudStub.requests.length, 0, 'no fallback to cloud');
    for (const item of [a, b, c]) {
      const payloads = localStub.requests.filter((r) => r.body.item_id === item.label);
      assert.equal(payloads.length, 1);
      assert.equal(payloads[0]!.body.content, item.snapshot.raw_text);
      assertMinimalPayload(payloads[0]!.body, item, 'local', 'stub-local');
    }
    const otherItems = [a, c];
    const failedResult = submitted.json.results.find((r: any) => r.item_id === b.label);
    const failedResultText = JSON.stringify(failedResult);
    for (const other of otherItems) {
      for (const value of [other.label, other.source.id, other.snapshot.id, other.snapshot.raw_text]) {
        assert.equal(
          failedResultText.includes(value),
          false,
          `failed item result must not contain other item data ${value}`
        );
      }
    }
    for (const item of [a, b, c]) {
      assert.equal(submitted.text.includes(item.snapshot.raw_text), false);
    }
    const bPayload = localStub.requests.find((r) => r.body.item_id === b.label)!.body;
    for (const other of otherItems) {
      assert.equal(JSON.stringify(bPayload).includes(other.snapshot.raw_text), false);
      assert.equal(JSON.stringify(bPayload).includes(other.source.id), false);
      assert.equal(JSON.stringify(bPayload).includes(other.snapshot.id), false);
    }
  });

  it('mixed batch with one request-level 404 or 422 item makes zero calls to both endpoints and leaks no item content', async () => {
    const a = await createBItem(server.baseUrl, 'batch-error-a', {
      category: 'personal_prompt',
      confirmed: true
    });
    const b = await createBItem(server.baseUrl, 'batch-error-b', {
      category: 'official_skill',
      confirmed: true
    });
    const c = await createBItem(server.baseUrl, 'batch-error-c', {
      category: 'community_skill',
      confirmed: true
    });
    const items = [a, b, c];
    const requestItems = items.map((item) => ({
      item_id: item.label,
      source_id: item.source.id,
      snapshot_id: item.snapshot.id
    }));

    const missing404 = await request(server.baseUrl, 'POST', '/api/v1/analysis/submissions', {
      endpoint_kind: 'local',
      endpoint_label: 'stub-local',
      items: [
        requestItems[0],
        {
          item_id: 'batch-error-missing',
          source_id: b.source.id,
          snapshot_id: '00000000-0000-4000-8000-000000000000'
        },
        requestItems[2]
      ]
    });
    assert.equal(missing404.status, 404, missing404.text);
    assert.equal(missing404.json.error.code, 'item_not_found');
    assert.equal(localStub.requests.length, 0, '404 in mixed batch must not call local');
    assert.equal(cloudStub.requests.length, 0, '404 in mixed batch must not call cloud');
    for (const item of items) {
      assert.equal(missing404.text.includes(item.snapshot.raw_text), false);
      assert.equal(missing404.text.includes(item.source.id), false);
      assert.equal(missing404.text.includes(item.snapshot.id), false);
    }

    const mismatch422 = await request(server.baseUrl, 'POST', '/api/v1/analysis/submissions', {
      endpoint_kind: 'cloud',
      endpoint_label: 'stub-cloud',
      items: [
        requestItems[0],
        {
          item_id: 'batch-error-mismatch',
          source_id: b.source.id,
          snapshot_id: c.snapshot.id
        },
        requestItems[1]
      ]
    });
    assert.equal(mismatch422.status, 422, mismatch422.text);
    assert.equal(mismatch422.json.error.code, 'snapshot_source_mismatch');
    assert.equal(localStub.requests.length, 0, '422 in mixed batch must not call local');
    assert.equal(cloudStub.requests.length, 0, '422 in mixed batch must not call cloud');
    for (const item of items) {
      assert.equal(mismatch422.text.includes(item.snapshot.raw_text), false);
      assert.equal(mismatch422.text.includes(item.label), false);
    }
    // Only the failing pair's IDs may appear in the error message; unrelated item IDs must not leak.
    assert.equal(mismatch422.text.includes(a.source.id), false);
    assert.equal(mismatch422.text.includes(a.snapshot.id), false);
    assert.equal(mismatch422.text.includes(b.snapshot.id), false);
    assert.equal(mismatch422.text.includes(c.source.id), false);
  });

  it('uses frozen snapshot captured_source after sources evidence changes; status changes do not affect eligibility', async () => {
    const item = await createBItem(server.baseUrl, 'frozen-evidence', {
      category: 'community_skill',
      thirdParty: true,
      confirmed: false,
      evidence: { reference: 'frozen-allow-001', allows_redistribution: true }
    });
    assert.equal(item.source.redistribution_status, 'allowed');
    assert.equal(item.snapshot.captured_source.redistribution_status, 'allowed');

    // Mutate mutable sources row to denied; old snapshot frozen allowed; submission must use frozen snapshot.
    await server.adminDb.query(
      `UPDATE sources SET redistribution_evidence = '{"reference":"later-denied","allows_redistribution":false}'::jsonb
       WHERE id = $1::uuid`,
      [item.source.id]
    );
    const sourceNow = await request(server.baseUrl, 'GET', `/api/v1/sources/${item.source.id}`);
    assert.equal(sourceNow.status, 200);
    assert.equal(sourceNow.json.redistribution_status, 'denied');
    const snapshotNow = await request(
      server.baseUrl,
      'GET',
      `/api/v1/source_snapshots/${item.snapshot.id}`
    );
    assert.equal(snapshotNow.status, 200);
    assert.equal(snapshotNow.json.captured_source.redistribution_status, 'allowed');
    assert.deepEqual(snapshotNow.json.captured_source.redistribution_evidence, {
      reference: 'frozen-allow-001',
      allows_redistribution: true
    });

    const cEligibility = await cBaselineEligibility(item.source, snapshotNow.json);
    assert.deepEqual(cEligibility, {
      selected_local_endpoint_send_eligible: true,
      selected_cloud_endpoint_send_eligible: true,
      redistribution_status: 'allowed'
    });
    const submitted = await request(server.baseUrl, 'POST', '/api/v1/analysis/submissions', {
      endpoint_kind: 'cloud',
      endpoint_label: 'stub-cloud',
      items: [
        { item_id: 'frozen', source_id: item.source.id, snapshot_id: item.snapshot.id }
      ]
    });
    assert.equal(submitted.status, 200, submitted.text);
    assert.equal(submitted.json.sent_count, 1);
    assert.deepEqual(submitted.json.results[0].eligibility, cEligibility);
    assert.equal(cloudStub.requests.length, 1);
    assertMinimalPayload(cloudStub.requests[0]!.body, item, 'cloud', 'stub-cloud');
  });

  it('never sends or serializes source_url/source_reference credentials in submission payloads', async () => {
    const created = await request(server.baseUrl, 'POST', '/api/v1/sources', {
      title: 'submission-credential-url',
      category: 'personal_prompt',
      provider: '柏毅',
      source_url:
        'https://u:p@h/probe?API_KEY=sk-upper-1&%2574oken=dbl-token-1&a=1%3Btoken%3Dsemi-token-1&ok=1#frag-secret-1',
      source_reference:
        'https://u:p@h/ref?%2574oken=dbl-ref-token-1&a=1%3Btoken%3Dsemi-ref-token-1&ok=1#ref-frag-secret-1',
      raw_text: '必要素材-credential-url'
    });
    assert.equal(created.status, 201, created.text);
    assert.equal(created.json.source.source_url, 'https://h/probe?ok=1');
    assert.equal(created.json.source.source_reference, 'https://h/ref?ok=1');
    assert.equal(created.json.snapshot.captured_source.source_url, 'https://h/probe?ok=1');

    const submitted = await request(server.baseUrl, 'POST', '/api/v1/analysis/submissions', {
      endpoint_kind: 'local',
      endpoint_label: 'stub-local',
      items: [
        {
          item_id: 'credential-url-item',
          source_id: created.json.source.id,
          snapshot_id: created.json.snapshot.id
        }
      ]
    });
    assert.equal(submitted.status, 200, submitted.text);
    assert.equal(submitted.json.sent_count, 1);
    assert.equal(localStub.requests.length, 1);
    const rawPayload = localStub.requests[0]!.rawBody;
    for (const secret of [
      'sk-upper-1',
      'dbl-token-1',
      'semi-token-1',
      'frag-secret-1',
      'dbl-ref-token-1',
      'semi-ref-token-1',
      'ref-frag-secret-1',
      'u:p',
      'access_token',
      'token=',
      'api_key'
    ]) {
      assert.equal(rawPayload.includes(secret), false, `submission payload must not contain ${secret}`);
      assert.equal(submitted.text.includes(secret), false, `submission response must not contain ${secret}`);
      assert.equal(created.text.includes(secret), false, `create response must not contain ${secret}`);
    }
    assert.equal('source_url' in localStub.requests[0]!.body, false);
    assert.equal('source_reference' in localStub.requests[0]!.body, false);
    assert.equal(localStub.requests[0]!.body.content, '必要素材-credential-url');
  });

  it('rejects request-level errors before any endpoint call and never redirects or falls back on endpoint failure', async () => {
    const confirmed = await createBItem(server.baseUrl, 'error-confirmed', {
      category: 'personal_prompt',
      confirmed: true
    });
    const other = await createBItem(server.baseUrl, 'error-other', {
      category: 'official_skill',
      confirmed: true
    });
    const itemBody = {
      endpoint_kind: 'local',
      endpoint_label: 'stub-local',
      items: [{ item_id: 'one', source_id: confirmed.source.id, snapshot_id: confirmed.snapshot.id }]
    };

    const credentialTop = await request(server.baseUrl, 'POST', '/api/v1/analysis/submissions', {
      ...itemBody,
      api_key: 'sk-never-send'
    });
    assert.equal(credentialTop.status, 400);
    assert.equal(credentialTop.json.error.code, 'invalid_credentials');

    const credentialItem = await request(server.baseUrl, 'POST', '/api/v1/analysis/submissions', {
      ...itemBody,
      items: [
        {
          item_id: 'one',
          source_id: confirmed.source.id,
          snapshot_id: confirmed.snapshot.id,
          authorization: 'Bearer secret'
        }
      ]
    });
    assert.equal(credentialItem.status, 400);
    assert.equal(credentialItem.json.error.code, 'invalid_credentials');

    const unknownField = await request(server.baseUrl, 'POST', '/api/v1/analysis/submissions', {
      ...itemBody,
      unexpected: true
    });
    assert.equal(unknownField.status, 400);
    assert.equal(unknownField.json.error.code, 'invalid_request');

    const emptyItems = await request(server.baseUrl, 'POST', '/api/v1/analysis/submissions', {
      endpoint_kind: 'local',
      endpoint_label: 'stub-local',
      items: []
    });
    assert.equal(emptyItems.status, 400);
    assert.equal(emptyItems.json.error.code, 'invalid_request');

    const missingSource = await request(server.baseUrl, 'POST', '/api/v1/analysis/submissions', {
      endpoint_kind: 'local',
      endpoint_label: 'stub-local',
      items: [
        {
          item_id: 'missing',
          source_id: '00000000-0000-4000-8000-000000000000',
          snapshot_id: confirmed.snapshot.id
        }
      ]
    });
    assert.equal(missingSource.status, 404);
    assert.equal(missingSource.json.error.code, 'item_not_found');

    const mismatch = await request(server.baseUrl, 'POST', '/api/v1/analysis/submissions', {
      endpoint_kind: 'local',
      endpoint_label: 'stub-local',
      items: [
        { item_id: 'mismatch', source_id: other.source.id, snapshot_id: confirmed.snapshot.id }
      ]
    });
    assert.equal(mismatch.status, 422);
    assert.equal(mismatch.json.error.code, 'snapshot_source_mismatch');

    const legacy = await request(server.baseUrl, 'POST', '/api/v1/analysis/submissions', {
      endpoint_kind: 'local',
      endpoint_label: 'stub-local',
      items: [
        {
          item_id: 'legacy-fixture',
          source_id: '10000000-0000-4000-8000-000000000001',
          snapshot_id: '20000000-0000-4000-8000-000000000001'
        }
      ]
    });
    assert.equal(legacy.status, 409);
    assert.equal(legacy.json.error.code, 'unmappable_legacy');

    assert.equal(localStub.requests.length, 0);
    assert.equal(cloudStub.requests.length, 0);

    // Endpoint failure: failed with endpoint_error, one attempt, no cloud fallback.
    localStub.setStatus(500);
    const failed = await request(server.baseUrl, 'POST', '/api/v1/analysis/submissions', {
      ...itemBody,
      items: [
        { item_id: 'fail-local', source_id: confirmed.source.id, snapshot_id: confirmed.snapshot.id }
      ]
    });
    assert.equal(failed.status, 200, failed.text);
    assert.equal(failed.json.sent_count, 0);
    assert.equal(failed.json.failed_count, 1);
    assert.equal(failed.json.results[0].status, 'failed');
    assert.equal(failed.json.results[0].endpoint_call_attempted, true);
    assert.equal(failed.json.results[0].error, 'endpoint_error');
    assert.equal(localStub.requests.length, 1);
    assert.equal(cloudStub.requests.length, 0, 'failed local must not fall back to cloud');
    localStub.setStatus(200);

    // Loopback-only endpoint configuration guard (no external URL / no credential URL accepted).
    assert.throws(
      () =>
        createApi({
          databaseConfig: server.databaseConfig,
          analysisEndpoints: { cloud: 'https://example.com/collect' }
        }),
      /loopback/
    );
    assert.throws(
      () =>
        createApi({
          databaseConfig: server.databaseConfig,
          analysisEndpoints: { local: 'http://user:pass@127.0.0.1:9999/stub' }
        }),
      /credentials/
    );
  });
});
