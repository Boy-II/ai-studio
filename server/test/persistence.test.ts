import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createTestDatabase, request, startTestServer, type TestDatabase } from './helpers.ts';

describe('PostgreSQL persistence across server restart', () => {
  let database: TestDatabase;

  before(async () => {
    database = await createTestDatabase();
  });

  after(async () => {
    // The disposable cluster is removed by test/run-tests.ts after all suites finish.
  });

  it('keeps preserved sources, character variants and old costume versions after reopening', async () => {
    const rawText = '第一行原文\n第二行  保留空白  \n';
    let sourceId = '';
    let snapshotId = '';
    let characterId = '';
    let costumeId = '';
    let costumeV1Id = '';
    let sceneId = '';
    let instanceId = '';
    let beforeClose: {
      source: any;
      snapshot: any;
      character: any;
      costume: any;
      oldCostumeVersion: any;
      scene: any;
      instance: any;
    };

    const first = await startTestServer({ databaseConfig: database.databaseConfig });
    try {
      const source = await request(first.baseUrl, 'POST', '/api/v1/sources', {
        title: '重開還原來源',
        category: 'personal_prompt',
        provider: '柏毅',
        source_reference: '筆記 §3',
        authorization_confirmed_by_boyi: true,
        redistribution_evidence: { reference: 'persist-license-001', allows_redistribution: false },
        raw_text: rawText
      });
      assert.equal(source.status, 201);
      sourceId = source.json.source.id;
      snapshotId = source.json.snapshot.id;

      const character = await request(first.baseUrl, 'POST', '/api/v1/characters', {
        name: '霧島 凛',
        personality: '沉靜',
        story: '古書修復師',
        worldview: '港都舊城區',
        appearance: { label: '預設', fixed_appearance: { hair: '黑長直髮' } }
      });
      assert.equal(character.status, 201);
      characterId = character.json.id;

      const v2 = await request(first.baseUrl, 'POST', `/api/v1/characters/${characterId}/appearance_variants`, {
        label: '盤髮',
        fixed_appearance: { hair: '後腦低髻' }
      });
      assert.equal(v2.status, 201);

      const costume = await request(first.baseUrl, 'POST', '/api/v1/costumes', {
        name: '雨夜卡其風衣',
        character_id: characterId,
        label: '初版',
        description: 'v1 單排釦'
      });
      assert.equal(costume.status, 201);
      costumeId = costume.json.id;
      costumeV1Id = costume.json.latest_version.id;

      const costumeV2 = await request(first.baseUrl, 'POST', `/api/v1/costumes/${costumeId}/versions`, {
        label: '二版',
        description: 'v2 雙排釦'
      });
      assert.equal(costumeV2.status, 201);

      const setDefaultCostume = await request(first.baseUrl, 'PATCH', `/api/v1/characters/${characterId}`, {
        default_costume_version_id: costumeV1Id
      });
      assert.equal(setDefaultCostume.status, 200);

      const scene = await request(first.baseUrl, 'POST', '/api/v1/scenes', { title: '重開場景' });
      assert.equal(scene.status, 201);
      sceneId = scene.json.id;
      const instance = await request(first.baseUrl, 'POST', `/api/v1/scenes/${sceneId}/instances`, {
        character_id: characterId,
        action: '重開動作',
        position: '入口',
        panel: '分格#1'
      });
      assert.equal(instance.status, 201);
      instanceId = instance.json.id;

      beforeClose = {
        source: (await request(first.baseUrl, 'GET', `/api/v1/sources/${sourceId}`)).json,
        snapshot: (await request(first.baseUrl, 'GET', `/api/v1/source_snapshots/${snapshotId}`)).json,
        character: (await request(first.baseUrl, 'GET', `/api/v1/characters/${characterId}`)).json,
        costume: (await request(first.baseUrl, 'GET', `/api/v1/costumes/${costumeId}`)).json,
        oldCostumeVersion: (
          await request(first.baseUrl, 'GET', `/api/v1/costume_versions/${costumeV1Id}`)
        ).json,
        scene: (await request(first.baseUrl, 'GET', `/api/v1/scenes/${sceneId}`)).json,
        instance: (await request(first.baseUrl, 'GET', `/api/v1/instances/${instanceId}`)).json
      };
      assert.equal(beforeClose.source.source_reference, '筆記 §3');
      assert.equal(beforeClose.source.redistribution_status, 'denied');
      assert.equal(beforeClose.source.redistribution_allowed, false);
      assert.deepEqual(beforeClose.source.redistribution_evidence, {
        reference: 'persist-license-001',
        allows_redistribution: false
      });
      assert.equal(beforeClose.snapshot.captured_source.redistribution_status, 'denied');
      assert.equal(beforeClose.character.default_costume_version_id, costumeV1Id);
    } finally {
      await first.close();
    }

    const second = await startTestServer({ databaseConfig: database.databaseConfig });
    try {
      const sourceAfter = await request(second.baseUrl, 'GET', `/api/v1/sources/${sourceId}`);
      assert.equal(sourceAfter.status, 200);
      assert.deepEqual(sourceAfter.json, beforeClose.source);
      const snapshotAfter = await request(second.baseUrl, 'GET', `/api/v1/source_snapshots/${snapshotId}`);
      assert.equal(snapshotAfter.status, 200);
      assert.deepEqual(snapshotAfter.json, beforeClose.snapshot);
      assert.equal(snapshotAfter.json.raw_text, rawText);
      assert.equal(snapshotAfter.json.captured_source.title, '重開還原來源');

      const characterAfter = await request(second.baseUrl, 'GET', `/api/v1/characters/${characterId}`);
      assert.deepEqual(characterAfter.json, beforeClose.character);
      assert.equal(characterAfter.json.appearance_variants.length, 2);
      assert.equal(characterAfter.json.default_costume_version_id, costumeV1Id);

      const costumeAfter = await request(second.baseUrl, 'GET', `/api/v1/costumes/${costumeId}`);
      assert.deepEqual(costumeAfter.json, beforeClose.costume);
      assert.equal(costumeAfter.json.latest_version.version_number, 2);
      assert.equal(costumeAfter.json.versions[0].description, 'v1 單排釦');

      const oldVersionAfter = await request(
        second.baseUrl,
        'GET',
        `/api/v1/costume_versions/${costumeV1Id}`
      );
      assert.deepEqual(oldVersionAfter.json, beforeClose.oldCostumeVersion);

      const sceneAfter = await request(second.baseUrl, 'GET', `/api/v1/scenes/${sceneId}`);
      assert.deepEqual(sceneAfter.json, beforeClose.scene);
      assert.equal(sceneAfter.json.instance_count, 1);
      const instanceAfter = await request(second.baseUrl, 'GET', `/api/v1/instances/${instanceId}`);
      assert.deepEqual(instanceAfter.json, beforeClose.instance);
      assert.equal(instanceAfter.json.action, '重開動作');
      const snapshotCaptured = await second.api.db.query(
        'SELECT captured_source FROM source_snapshots WHERE id = $1::uuid',
        [snapshotId]
      );
      assert.deepEqual(snapshotCaptured.rows[0].captured_source, beforeClose.snapshot.captured_source);
    } finally {
      await second.close();
    }
  });
});
