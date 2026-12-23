import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { request, startTestServer } from './helpers.ts';

describe('SQLite persistence across server restart', () => {
  let tempDir: string;

  before(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'ai-studio-p0-core-'));
  });

  after(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('keeps preserved sources, character variants, old costume versions, and isolated instances after reopening', async () => {
    const dbPath = join(tempDir, 'ai-studio-test.db');
    const rawText = '第一行原文\n第二行  保留空白  \n';
    let server = await startTestServer({ dbPath });

    const source = await request(server.baseUrl, 'POST', '/api/v1/sources', {
      title: '重開還原來源',
      category: 'personal_prompt',
      provider: '柏毅',
      authorization_confirmed_by_boyi: true,
      raw_text: rawText
    });
    assert.equal(source.status, 201);

    const character = await request(server.baseUrl, 'POST', '/api/v1/characters', {
      name: '霧島 凛',
      personality: '沉靜',
      story: '古書修復師',
      worldview: '港都舊城區',
      appearance: { label: '預設', fixed_appearance: { hair: '黑長直髮' } }
    });
    const characterId = character.json.id;
    const v2 = await request(server.baseUrl, 'POST', `/api/v1/characters/${characterId}/appearance_variants`, {
      label: '盤髮',
      fixed_appearance: { hair: '後腦低髻' }
    });
    const costume = await request(server.baseUrl, 'POST', '/api/v1/costumes', {
      name: '雨夜卡其風衣',
      character_id: characterId,
      description: 'v1 單排釦'
    });
    const costumeV2 = await request(server.baseUrl, 'POST', `/api/v1/costumes/${costume.json.id}/versions`, {
      description: 'v2 雙排釦'
    });
    const scene = await request(server.baseUrl, 'POST', '/api/v1/scenes', { title: '重開還原場景' });
    const instance = await request(server.baseUrl, 'POST', `/api/v1/scenes/${scene.json.id}/instances`, {
      character_id: characterId,
      appearance_variant_id: v2.json.id,
      costume_version_id: costume.json.latest_version.id,
      action: '推門',
      position: '入口左側',
      panel: '分格#1'
    });
    assert.equal(instance.status, 201);

    const beforeClose = {
      source: (await request(server.baseUrl, 'GET', `/api/v1/sources/${source.json.source.id}`)).json,
      snapshot: (await request(server.baseUrl, 'GET', `/api/v1/source_snapshots/${source.json.snapshot.id}`)).json,
      character: (await request(server.baseUrl, 'GET', `/api/v1/characters/${characterId}`)).json,
      costume: (await request(server.baseUrl, 'GET', `/api/v1/costumes/${costume.json.id}`)).json,
      oldCostumeVersion: (
        await request(server.baseUrl, 'GET', `/api/v1/costume_versions/${costume.json.latest_version.id}`)
      ).json,
      instance: (await request(server.baseUrl, 'GET', `/api/v1/instances/${instance.json.id}`)).json
    };

    await server.close();
    server = await startTestServer({ dbPath });
    try {
      const sourceAfter = await request(server.baseUrl, 'GET', `/api/v1/sources/${source.json.source.id}`);
      assert.equal(sourceAfter.status, 200);
      assert.deepEqual(sourceAfter.json, beforeClose.source);
      const snapshotAfter = await request(
        server.baseUrl,
        'GET',
        `/api/v1/source_snapshots/${source.json.snapshot.id}`
      );
      assert.equal(snapshotAfter.status, 200);
      assert.deepEqual(snapshotAfter.json, beforeClose.snapshot);
      assert.equal(snapshotAfter.json.raw_text, rawText);

      const characterAfter = await request(server.baseUrl, 'GET', `/api/v1/characters/${characterId}`);
      assert.deepEqual(characterAfter.json, beforeClose.character);
      assert.equal(characterAfter.json.appearance_variants.length, 2);

      const costumeAfter = await request(server.baseUrl, 'GET', `/api/v1/costumes/${costume.json.id}`);
      assert.deepEqual(costumeAfter.json, beforeClose.costume);
      assert.equal(costumeAfter.json.latest_version.version_number, 2);
      assert.equal(costumeAfter.json.versions[0].description, 'v1 單排釦');

      const oldVersionAfter = await request(
        server.baseUrl,
        'GET',
        `/api/v1/costume_versions/${costume.json.latest_version.id}`
      );
      assert.deepEqual(oldVersionAfter.json, beforeClose.oldCostumeVersion);

      const instanceAfter = await request(server.baseUrl, 'GET', `/api/v1/instances/${instance.json.id}`);
      assert.deepEqual(instanceAfter.json, beforeClose.instance);
      assert.equal(instanceAfter.json.appearance_variant.version_number, 2);
      assert.equal(instanceAfter.json.costume_version.version_number, 1);
    } finally {
      await server.close();
    }
  });
});
