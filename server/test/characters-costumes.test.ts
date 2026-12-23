import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { assertSnakeCaseKeys, request, startTestServer, UUID_REGEX, type TestServer } from './helpers.ts';

describe('characters, appearance variants, and versioned costumes API', () => {
  let server: TestServer;

  before(async () => {
    server = await startTestServer();
  });

  after(async () => {
    await server.close();
  });

  it('creates a complete character with baseline appearance v1 and structured relationships', async () => {
    const other = await request(server.baseUrl, 'POST', '/api/v1/characters', {
      name: '店長 佐藤',
      personality: '溫和但精明',
      story: '經營街角咖啡館十年',
      worldview: '近未來港都舊城區',
      appearance: {
        label: '預設短髮',
        fixed_appearance: { hair: '灰白短髮', eyes: '深棕瞳' }
      }
    });
    assert.equal(other.status, 201);
    const otherId = other.json.id;

    const created = await request(server.baseUrl, 'POST', '/api/v1/characters', {
      name: '霧島 凛',
      personality: '沉靜的古書修復師，習慣在雨夜造訪街角咖啡館',
      story: '在舊城區修復受潮古籍，尋找失落的家族筆記',
      worldview: '近未來港都舊城區',
      relationships: [
        {
          related_character_id: otherId,
          related_character_name: '店長 佐藤',
          relationship: '常客與情報交換對象'
        }
      ],
      appearance: {
        label: '預設披肩長髮',
        description: '角色預設固定外觀',
        fixed_appearance: {
          hair: '黑長直髮',
          eyes: '琥珀瞳',
          mark: '右眼下淚痣'
        }
      }
    });
    assert.equal(created.status, 201);
    assertSnakeCaseKeys(created.json);

    const character = created.json;
    assert.match(character.id, UUID_REGEX);
    assert.equal(character.name, '霧島 凛');
    assert.equal(character.personality, '沉靜的古書修復師，習慣在雨夜造訪街角咖啡館');
    assert.equal(character.default_costume_version_id, null);
    assert.deepEqual(character.relationships, [
      {
        related_character_id: otherId,
        related_character_name: '店長 佐藤',
        relationship: '常客與情報交換對象'
      }
    ]);
    assert.equal(character.appearance_variants.length, 1);
    const v1 = character.appearance_variants[0];
    assert.match(v1.id, UUID_REGEX);
    assert.equal(character.default_appearance_variant_id, v1.id);
    assert.equal(v1.version_number, 1);
    assert.equal(v1.is_default, true);
    assert.equal(v1.label, '預設披肩長髮');
    assert.deepEqual(v1.fixed_appearance, {
      hair: '黑長直髮',
      eyes: '琥珀瞳',
      mark: '右眼下淚痣'
    });

    const fetched = await request(server.baseUrl, 'GET', `/api/v1/characters/${character.id}`);
    assert.equal(fetched.status, 200);
    assert.deepEqual(fetched.json, character);

    const list = await request(server.baseUrl, 'GET', '/api/v1/characters');
    assert.equal(list.status, 200);
    assert.equal(list.json.total, 2);
    assert.equal(list.json.items.some((item: any) => item.id === character.id), true);

    const missingTarget = await request(server.baseUrl, 'POST', '/api/v1/characters', {
      name: '錯誤關係',
      personality: 'p',
      story: 's',
      worldview: 'w',
      relationships: [
        {
          related_character_id: '00000000-0000-4000-8000-000000000000',
          related_character_name: '不存在',
          relationship: '無'
        }
      ],
      appearance: { label: 'v1', fixed_appearance: { hair: '黑' } }
    });
    assert.equal(missingTarget.status, 400);
    assert.equal(missingTarget.json.error.details[0].code, 'invalid_reference');
  });

  it('appends immutable appearance variants while preserving original character and v1', async () => {
    const created = await request(server.baseUrl, 'POST', '/api/v1/characters', {
      name: '霧島 凛',
      personality: '沉靜',
      story: '古書修復師',
      worldview: '近未來港都',
      appearance: {
        label: '預設披肩長髮',
        fixed_appearance: { hair: '黑長直髮', eyes: '琥珀瞳' }
      }
    });
    const characterId = created.json.id;
    const originalCharacter = created.json;
    const v1 = created.json.appearance_variants[0];

    const v2 = await request(server.baseUrl, 'POST', `/api/v1/characters/${characterId}/appearance_variants`, {
      label: '雨天盤髮造型',
      description: '後腦低髻盤髮露出頸線',
      fixed_appearance: { hair: '後腦低髻', eyes: '琥珀瞳', neck: '露出頸線' }
    });
    assert.equal(v2.status, 201);
    assert.equal(v2.json.version_number, 2);
    assert.equal(v2.json.is_default, false);
    assert.equal(v2.json.character_id, characterId);

    const v3 = await request(server.baseUrl, 'POST', `/api/v1/characters/${characterId}/appearance_variants`, {
      label: '微濕瀏海變體',
      fixed_appearance: { hair: '微濕瀏海', eyes: '琥珀瞳' }
    });
    assert.equal(v3.status, 201);
    assert.equal(v3.json.version_number, 3);
    assert.equal(v3.json.description, '');

    const fetched = await request(server.baseUrl, 'GET', `/api/v1/characters/${characterId}`);
    assert.equal(fetched.status, 200);
    assert.deepEqual(fetched.json.appearance_variants[0], v1);
    assert.deepEqual(fetched.json.appearance_variants.map((v: any) => v.version_number), [1, 2, 3]);
    assert.equal(fetched.json.personality, originalCharacter.personality);
    assert.equal(fetched.json.default_appearance_variant_id, v1.id);

    const variants = await request(
      server.baseUrl,
      'GET',
      `/api/v1/characters/${characterId}/appearance_variants`
    );
    assert.equal(variants.status, 200);
    assert.equal(variants.json.total, 3);

    const fetchedV1 = await request(server.baseUrl, 'GET', `/api/v1/appearance_variants/${v1.id}`);
    assert.equal(fetchedV1.status, 200);
    assert.deepEqual(fetchedV1.json, v1);

    for (const method of ['PATCH', 'PUT', 'DELETE']) {
      const response = await request(
        server.baseUrl,
        method,
        `/api/v1/appearance_variants/${v1.id}`,
        method === 'DELETE' ? undefined : { label: '改寫' }
      );
      assert.equal(response.status, 405);
      assert.equal(response.json.error.code, 'method_not_allowed');
    }
    assert.throws(() => {
      server.api.db
        .prepare('UPDATE appearance_variants SET label = ? WHERE id = ?')
        .run('改寫', v1.id);
    }, /appearance_variants_are_immutable/);
    assert.throws(() => {
      server.api.db.prepare('DELETE FROM appearance_variants WHERE id = ?').run(v1.id);
    }, /appearance_variants_are_immutable/);

    const forbiddenPatch = await request(server.baseUrl, 'PATCH', `/api/v1/characters/${characterId}`, {
      fixed_appearance: { hair: '直接覆寫' }
    });
    assert.equal(forbiddenPatch.status, 400);
    assert.equal(forbiddenPatch.json.error.code, 'validation_error');
    assert.equal(forbiddenPatch.json.error.details[0].field, 'fixed_appearance');
    assert.equal(forbiddenPatch.json.error.details[0].code, 'immutable_field');

    const forbiddenDefault = await request(server.baseUrl, 'PATCH', `/api/v1/characters/${characterId}`, {
      default_appearance_variant_id: v2.json.id
    });
    assert.equal(forbiddenDefault.status, 400);
    assert.equal(forbiddenDefault.json.error.details[0].code, 'immutable_field');

    const allowedPatch = await request(server.baseUrl, 'PATCH', `/api/v1/characters/${characterId}`, {
      personality: '更沉的古書修復師'
    });
    assert.equal(allowedPatch.status, 200);
    assert.equal(allowedPatch.json.personality, '更沉的古書修復師');
    assert.deepEqual(allowedPatch.json.appearance_variants[0], v1);
    assert.deepEqual(allowedPatch.json.appearance_variants, fetched.json.appearance_variants);
  });

  it('versions independent costumes while keeping every old version retrievable', async () => {
    const character = await request(server.baseUrl, 'POST', '/api/v1/characters', {
      name: '霧島 凛',
      personality: '沉靜',
      story: '故事',
      worldview: '世界觀',
      appearance: { label: 'v1', fixed_appearance: { hair: '黑長直髮' } }
    });
    const characterId = character.json.id;

    const costume = await request(server.baseUrl, 'POST', '/api/v1/costumes', {
      name: '雨夜卡其風衣',
      character_id: characterId,
      label: '初版',
      description: '單排釦＋舊內裡',
      status: 'should_not_exist'
    });
    assert.equal(costume.status, 400);
    assert.equal(costume.json.error.details[0].code, 'unknown_field');

    const created = await request(server.baseUrl, 'POST', '/api/v1/costumes', {
      name: '雨夜卡其風衣',
      character_id: characterId,
      label: '初版',
      description: '單排釦＋舊內裡'
    });
    assert.equal(created.status, 201);
    assertSnakeCaseKeys(created.json);
    const costumeId = created.json.id;
    assert.match(costumeId, UUID_REGEX);
    assert.equal(created.json.latest_version.version_number, 1);
    assert.equal(created.json.latest_version.description, '單排釦＋舊內裡');
    const v1 = created.json.latest_version;
    assert.equal(v1.costume_name, '雨夜卡其風衣');

    const v2 = await request(server.baseUrl, 'POST', `/api/v1/costumes/${costumeId}/versions`, {
      label: '雙排釦版',
      description: '雙排釦＋深格內裡'
    });
    assert.equal(v2.status, 201);
    assert.equal(v2.json.version_number, 2);
    assert.equal(v2.json.label, '雙排釦版');
    assert.equal(v2.json.description, '雙排釦＋深格內裡');

    const v3 = await request(server.baseUrl, 'POST', `/api/v1/costumes/${costumeId}/versions`, {
      description: '第三版：防水表布'
    });
    assert.equal(v3.status, 201);
    assert.equal(v3.json.version_number, 3);
    assert.equal(v3.json.label, null);

    const fetched = await request(server.baseUrl, 'GET', `/api/v1/costumes/${costumeId}`);
    assert.equal(fetched.status, 200);
    assert.equal(fetched.json.versions.length, 3);
    assert.deepEqual(fetched.json.versions.map((v: any) => v.version_number), [1, 2, 3]);
    assert.deepEqual(fetched.json.latest_version, v3.json);
    assert.deepEqual(fetched.json.versions[0], v1);

    const oldV1 = await request(server.baseUrl, 'GET', `/api/v1/costume_versions/${v1.id}`);
    assert.equal(oldV1.status, 200);
    assert.deepEqual(oldV1.json, v1);
    assert.equal(oldV1.json.description, '單排釦＋舊內裡');

    const versions = await request(server.baseUrl, 'GET', `/api/v1/costumes/${costumeId}/versions`);
    assert.equal(versions.status, 200);
    assert.equal(versions.json.total, 3);
    assert.deepEqual(versions.json.items[0], v1);

    for (const method of ['PATCH', 'PUT', 'DELETE']) {
      const response = await request(
        server.baseUrl,
        method,
        `/api/v1/costume_versions/${v1.id}`,
        method === 'DELETE' ? undefined : { description: '覆寫舊版' }
      );
      assert.equal(response.status, 405);
      assert.equal(response.json.error.code, 'method_not_allowed');
    }
    assert.throws(() => {
      server.api.db
        .prepare('UPDATE costume_versions SET description = ? WHERE id = ?')
        .run('覆寫舊版', v1.id);
    }, /costume_versions_are_immutable/);
    assert.throws(() => {
      server.api.db.prepare('DELETE FROM costume_versions WHERE id = ?').run(v1.id);
    }, /costume_versions_are_immutable/);

    const defaultCostume = await request(server.baseUrl, 'PATCH', `/api/v1/characters/${characterId}`, {
      default_costume_version_id: v2.json.id
    });
    assert.equal(defaultCostume.status, 200);
    assert.equal(defaultCostume.json.default_costume_version_id, v2.json.id);

    const wrongCharacter = await request(server.baseUrl, 'PATCH', `/api/v1/characters/${characterId}`, {
      default_costume_version_id: '00000000-0000-4000-8000-000000000000'
    });
    assert.equal(wrongCharacter.status, 400);
    assert.equal(wrongCharacter.json.error.details[0].code, 'invalid_reference');
  });
});
