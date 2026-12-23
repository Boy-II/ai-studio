import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { assertSnakeCaseKeys, request, startTestServer, UUID_REGEX, type TestServer } from './helpers.ts';

interface Fixture {
  character: any;
  variants: any[];
  costume1: any;
  costume2: any;
  scene: any;
}

async function createFixture(baseUrl: string): Promise<Fixture> {
  const char = await request(baseUrl, 'POST', '/api/v1/characters', {
    name: '霧島 凛',
    personality: '沉靜的古書修復師，習慣在雨夜造訪街角咖啡館',
    story: '尋找失落的家族筆記',
    worldview: '近未來港都舊城區',
    appearance: {
      label: '預設披肩長髮',
      fixed_appearance: { hair: '黑長直髮', eyes: '琥珀瞳', mark: '右眼下淚痣' }
    }
  });
  assert.equal(char.status, 201);
  const characterId = char.json.id;

  const v2 = await request(baseUrl, 'POST', `/api/v1/characters/${characterId}/appearance_variants`, {
    label: '雨天盤髮造型',
    fixed_appearance: { hair: '後腦低髻', eyes: '琥珀瞳', mark: '右眼下淚痣' }
  });
  assert.equal(v2.status, 201);
  const v3 = await request(baseUrl, 'POST', `/api/v1/characters/${characterId}/appearance_variants`, {
    label: '微濕瀏海變體',
    fixed_appearance: { hair: '微濕瀏海', eyes: '琥珀瞳', mark: '右眼下淚痣' }
  });
  assert.equal(v3.status, 201);
  const variants = [char.json.appearance_variants[0], v2.json, v3.json];

  const costume1 = await request(baseUrl, 'POST', '/api/v1/costumes', {
    name: '雨夜卡其風衣',
    character_id: characterId,
    label: '初版',
    description: '單排釦＋舊內裡'
  });
  assert.equal(costume1.status, 201);
  const costume1V2 = await request(baseUrl, 'POST', `/api/v1/costumes/${costume1.json.id}/versions`, {
    label: '雙排釦版',
    description: '雙排釦＋深格內裡'
  });
  assert.equal(costume1V2.status, 201);

  const costume2 = await request(baseUrl, 'POST', '/api/v1/costumes', {
    name: '咖啡館圍裙',
    character_id: characterId,
    label: '工作版',
    description: '深藍圍裙＋名牌'
  });
  assert.equal(costume2.status, 201);

  const setDefault = await request(baseUrl, 'PATCH', `/api/v1/characters/${characterId}`, {
    default_costume_version_id: costume1V2.json.id
  });
  assert.equal(setDefault.status, 200);

  const scene = await request(baseUrl, 'POST', '/api/v1/scenes', { title: '雨夜咖啡館 · 八實例隔離' });
  assert.equal(scene.status, 201);

  return {
    character: setDefault.json,
    variants,
    costume1: { ...costume1.json, v1: costume1.json.latest_version, v2: costume1V2.json },
    costume2: { ...costume2.json, v1: costume2.json.latest_version },
    scene: scene.json
  };
}

describe('scene instance isolation (8 same-character instances)', () => {
  let server: TestServer;

  before(async () => {
    server = await startTestServer();
  });

  after(async () => {
    await server.close();
  });

  it('keeps 8 repeated instances of the same character individually isolated and never rewrites the character', async () => {
    const fixture = await createFixture(server.baseUrl);
    const { character, variants, costume1, costume2, scene } = fixture;
    const characterBaseline = await request(server.baseUrl, 'GET', `/api/v1/characters/${character.id}`);
    assert.equal(characterBaseline.status, 200);
    const baselineCharacter = characterBaseline.json;

    const costumes = [costume1.v1, costume1.v2, costume2.v1];
    const created: any[] = [];

    for (let index = 0; index < 8; index += 1) {
      const body: Record<string, unknown> = {
        character_id: character.id,
        action: `動作 #${index + 1}`,
        position: `位置 #${index + 1}`,
        panel: `分格#${index + 1}`
      };
      if (index > 0) {
        body.appearance_variant_id = variants[index % variants.length].id;
        body.costume_version_id = costumes[index % costumes.length].id;
      }
      const response = await request(
        server.baseUrl,
        'POST',
        `/api/v1/scenes/${scene.id}/instances`,
        body
      );
      assert.equal(response.status, 201, `instance ${index + 1} should be created`);
      assertSnakeCaseKeys(response.json);
      assert.match(response.json.id, UUID_REGEX);
      assert.equal(response.json.scene_id, scene.id);
      assert.equal(response.json.character_id, character.id);
      assert.equal(response.json.character_name, '霧島 凛');
      assert.equal(response.json.action, `動作 #${index + 1}`);
      assert.equal(response.json.position, `位置 #${index + 1}`);
      assert.equal(response.json.panel, `分格#${index + 1}`);

      const expectedVariant = index === 0 ? variants[0] : variants[index % variants.length];
      const expectedCostume =
        index === 0 ? costume1.v2 : costumes[index % costumes.length];
      assert.equal(response.json.appearance_variant_id, expectedVariant.id);
      assert.deepEqual(response.json.appearance_variant, expectedVariant);
      assert.equal(response.json.costume_version_id, expectedCostume.id);
      assert.deepEqual(response.json.costume_version, expectedCostume);
      created.push(response.json);
    }

    assert.equal(created.length, 8);
    assert.equal(new Set(created.map((item) => item.id)).size, 8);
    assert.equal(new Set(created.map((item) => item.position)).size, 8);

    const listed = await request(server.baseUrl, 'GET', `/api/v1/scenes/${scene.id}/instances`);
    assert.equal(listed.status, 200);
    assert.equal(listed.json.total, 8);
    assert.deepEqual(listed.json.items, created);
    assert.equal(listed.json.items.length, 8);

    const sceneDetail = await request(server.baseUrl, 'GET', `/api/v1/scenes/${scene.id}`);
    assert.equal(sceneDetail.status, 200);
    assert.equal(sceneDetail.json.instance_count, 8);

    // Update instance #1: variant, costume, action, position, and panel.
    const expected = [...created];
    const updated1 = await request(server.baseUrl, 'PATCH', `/api/v1/instances/${created[0].id}`, {
      appearance_variant_id: variants[1].id,
      costume_version_id: costume2.v1.id,
      action: '推開木門收起透明傘',
      position: '入口左側',
      panel: '分格#8'
    });
    assert.equal(updated1.status, 200);
    assert.equal(updated1.json.id, created[0].id);
    assert.equal(updated1.json.appearance_variant_id, variants[1].id);
    assert.deepEqual(updated1.json.appearance_variant.fixed_appearance, variants[1].fixed_appearance);
    assert.equal(updated1.json.costume_version_id, costume2.v1.id);
    assert.equal(updated1.json.action, '推開木門收起透明傘');
    assert.equal(updated1.json.position, '入口左側');
    assert.equal(updated1.json.panel, '分格#8');
    expected[0] = updated1.json;

    const afterUpdate1 = await request(server.baseUrl, 'GET', `/api/v1/scenes/${scene.id}/instances`);
    assert.deepEqual(afterUpdate1.json.items, expected);
    for (let index = 1; index < 8; index += 1) {
      assert.deepEqual(afterUpdate1.json.items[index], created[index], `instance ${index + 1} must be unchanged`);
    }

    // Update only the action of instance #2.
    const updated2 = await request(server.baseUrl, 'PATCH', `/api/v1/instances/${created[1].id}`, {
      action: '只改動作 #2'
    });
    assert.equal(updated2.status, 200);
    assert.equal(updated2.json.action, '只改動作 #2');
    assert.equal(updated2.json.appearance_variant_id, created[1].appearance_variant_id);
    assert.equal(updated2.json.costume_version_id, created[1].costume_version_id);
    assert.equal(updated2.json.position, created[1].position);
    assert.equal(updated2.json.panel, created[1].panel);
    expected[1] = updated2.json;

    const afterUpdate2 = await request(server.baseUrl, 'GET', `/api/v1/scenes/${scene.id}/instances`);
    assert.deepEqual(afterUpdate2.json.items, expected);

    // The character asset and all immutable versions remain untouched.
    const characterAfterUpdates = await request(server.baseUrl, 'GET', `/api/v1/characters/${character.id}`);
    assert.deepEqual(characterAfterUpdates.json, baselineCharacter);

    // Instance cannot rewrite fixed appearance or character fields.
    const beforeForbidden = await request(server.baseUrl, 'GET', `/api/v1/instances/${created[1].id}`);
    const forbiddenPayloads: Array<{ body: Record<string, unknown>; field: string; code: string }> = [
      { body: { fixed_appearance: { hair: '直接改寫' } }, field: 'fixed_appearance', code: 'immutable_field' },
      {
        body: { appearance_variant: { fixed_appearance: { hair: '直接改寫' } } },
        field: 'appearance_variant',
        code: 'immutable_field'
      },
      { body: { character_id: character.id }, field: 'character_id', code: 'immutable_field' },
      { body: { personality: '改寫人格' }, field: 'personality', code: 'immutable_field' },
      { body: { hair: '不在契約內' }, field: 'hair', code: 'unknown_field' }
    ];
    for (const forbidden of forbiddenPayloads) {
      const response = await request(
        server.baseUrl,
        'PATCH',
        `/api/v1/instances/${created[1].id}`,
        forbidden.body
      );
      assert.equal(response.status, 400, `payload ${forbidden.field} should be rejected`);
      assert.equal(response.json.error.code, 'validation_error');
      assert.equal(response.json.error.details[0].field, forbidden.field);
      assert.equal(response.json.error.details[0].code, forbidden.code);
    }
    const emptyPatch = await request(server.baseUrl, 'PATCH', `/api/v1/instances/${created[1].id}`, {});
    assert.equal(emptyPatch.status, 400);

    const afterForbidden = await request(server.baseUrl, 'GET', `/api/v1/instances/${created[1].id}`);
    assert.deepEqual(afterForbidden.json, beforeForbidden.json);

    // Cross-character variant and costume references are rejected without mutating the instance.
    const charB = await request(server.baseUrl, 'POST', '/api/v1/characters', {
      name: '另一個角色',
      personality: 'p',
      story: 's',
      worldview: 'w',
      appearance: { label: 'v1', fixed_appearance: { hair: '紅髮' } }
    });
    assert.equal(charB.status, 201);
    const variantB = await request(
      server.baseUrl,
      'POST',
      `/api/v1/characters/${charB.json.id}/appearance_variants`,
      { label: 'v2', fixed_appearance: { hair: '金髮' } }
    );
    const costumeB = await request(server.baseUrl, 'POST', '/api/v1/costumes', {
      name: '其他角色服裝',
      character_id: charB.json.id,
      description: '不對外共用'
    });
    assert.equal(costumeB.status, 201);

    const wrongVariantUpdate = await request(
      server.baseUrl,
      'PATCH',
      `/api/v1/instances/${created[1].id}`,
      { appearance_variant_id: variantB.json.id }
    );
    assert.equal(wrongVariantUpdate.status, 400);
    assert.equal(wrongVariantUpdate.json.error.details[0].field, 'appearance_variant_id');
    assert.equal(wrongVariantUpdate.json.error.details[0].code, 'invalid_reference');

    const wrongCostumeUpdate = await request(
      server.baseUrl,
      'PATCH',
      `/api/v1/instances/${created[1].id}`,
      { costume_version_id: costumeB.json.latest_version.id }
    );
    assert.equal(wrongCostumeUpdate.status, 400);
    assert.equal(wrongCostumeUpdate.json.error.details[0].field, 'costume_version_id');
    assert.equal(wrongCostumeUpdate.json.error.details[0].code, 'invalid_reference');

    const wrongVariantCreate = await request(
      server.baseUrl,
      'POST',
      `/api/v1/scenes/${scene.id}/instances`,
      { character_id: character.id, appearance_variant_id: variantB.json.id }
    );
    assert.equal(wrongVariantCreate.status, 400);
    assert.equal(wrongVariantCreate.json.error.details[0].code, 'invalid_reference');

    const afterWrongRefs = await request(server.baseUrl, 'GET', `/api/v1/instances/${created[1].id}`);
    assert.deepEqual(afterWrongRefs.json, beforeForbidden.json);

    // Delete instance #3 only; the other instances remain untouched.
    const deleteResponse = await request(server.baseUrl, 'DELETE', `/api/v1/instances/${created[2].id}`);
    assert.equal(deleteResponse.status, 204);
    assert.equal(deleteResponse.text, '');

    const deletedFetch = await request(server.baseUrl, 'GET', `/api/v1/instances/${created[2].id}`);
    assert.equal(deletedFetch.status, 404);

    const expectedAfterDelete = expected.filter((item) => item.id !== created[2].id);
    const afterDelete = await request(server.baseUrl, 'GET', `/api/v1/scenes/${scene.id}/instances`);
    assert.equal(afterDelete.json.total, 7);
    assert.deepEqual(afterDelete.json.items, expectedAfterDelete);

    const sceneAfterDelete = await request(server.baseUrl, 'GET', `/api/v1/scenes/${scene.id}`);
    assert.equal(sceneAfterDelete.json.instance_count, 7);

    const characterAfterDelete = await request(server.baseUrl, 'GET', `/api/v1/characters/${character.id}`);
    assert.deepEqual(characterAfterDelete.json, baselineCharacter);

    // No 7-person cap: adding more instances of the same character still works.
    const extraA = await request(server.baseUrl, 'POST', `/api/v1/scenes/${scene.id}/instances`, {
      character_id: character.id,
      appearance_variant_id: variants[2].id,
      costume_version_id: costume1.v1.id,
      action: '第九實例',
      position: '窗邊',
      panel: '分格#9'
    });
    const extraB = await request(server.baseUrl, 'POST', `/api/v1/scenes/${scene.id}/instances`, {
      character_id: character.id,
      action: '第十實例',
      position: '吧台',
      panel: '分格#10'
    });
    assert.equal(extraA.status, 201);
    assert.equal(extraB.status, 201);
    const afterExtras = await request(server.baseUrl, 'GET', `/api/v1/scenes/${scene.id}/instances`);
    assert.equal(afterExtras.json.total, 9);
    assert.equal(new Set(afterExtras.json.items.map((item: any) => item.id)).size, 9);
    assert.deepEqual(afterExtras.json.items.slice(0, 7), expectedAfterDelete);
  });

  it('resolves defaults on create and supports resetting mutable selections to defaults or null', async () => {
    const fixture = await createFixture(server.baseUrl);
    const { character, variants, costume1, scene } = fixture;

    const defaulted = await request(server.baseUrl, 'POST', `/api/v1/scenes/${scene.id}/instances`, {
      character_id: character.id
    });
    assert.equal(defaulted.status, 201);
    assert.equal(defaulted.json.appearance_variant_id, variants[0].id);
    assert.equal(defaulted.json.costume_version_id, costume1.v2.id);
    assert.equal(defaulted.json.action, '');
    assert.equal(defaulted.json.position, '');
    assert.equal(defaulted.json.panel, '');

    const explicitNull = await request(server.baseUrl, 'POST', `/api/v1/scenes/${scene.id}/instances`, {
      character_id: character.id,
      appearance_variant_id: variants[2].id,
      costume_version_id: null,
      action: '無服裝實例',
      position: '門口',
      panel: '分格#2'
    });
    assert.equal(explicitNull.status, 201);
    assert.equal(explicitNull.json.appearance_variant_id, variants[2].id);
    assert.equal(explicitNull.json.costume_version_id, null);
    assert.equal(explicitNull.json.costume_version, null);

    const selected = await request(
      server.baseUrl,
      'PATCH',
      `/api/v1/instances/${defaulted.json.id}`,
      {
        appearance_variant_id: variants[1].id,
        costume_version_id: costume1.v1.id,
        action: '改選',
        position: '入口左側',
        panel: '分格#1'
      }
    );
    assert.equal(selected.status, 200);
    assert.equal(selected.json.appearance_variant_id, variants[1].id);
    assert.equal(selected.json.costume_version_id, costume1.v1.id);
    assert.equal(selected.json.appearance_variant.version_number, 2);
    assert.equal(selected.json.costume_version.version_number, 1);

    const reset = await request(
      server.baseUrl,
      'PATCH',
      `/api/v1/instances/${defaulted.json.id}`,
      {
        appearance_variant_id: null,
        costume_version_id: null,
        action: '清除選取',
        position: '',
        panel: ''
      }
    );
    assert.equal(reset.status, 200);
    assert.equal(reset.json.appearance_variant_id, variants[0].id);
    assert.equal(reset.json.costume_version_id, null);
    assert.equal(reset.json.costume_version, null);
    assert.equal(reset.json.action, '清除選取');

    const sibling = await request(server.baseUrl, 'GET', `/api/v1/instances/${explicitNull.json.id}`);
    assert.deepEqual(sibling.json, explicitNull.json);
  });
});
