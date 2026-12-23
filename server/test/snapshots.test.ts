import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { request, startTestServer, type TestServer } from './helpers.ts';

describe('recipe snapshots stay frozen when scene/default costume rows change', () => {
  let server: TestServer;

  before(async () => {
    server = await startTestServer();
  });

  after(async () => {
    await server.close();
  });

  it('keeps recipe_snapshots.instances and recipe_snapshot_asset_versions unchanged', async () => {
    const character = await request(server.baseUrl, 'POST', '/api/v1/characters', {
      name: '快照角色',
      personality: 'p',
      story: 's',
      worldview: 'w',
      appearance: { label: 'v1', fixed_appearance: { hair: '黑髮' } }
    });
    assert.equal(character.status, 201);
    const characterId = character.json.id;
    const variant = character.json.appearance_variants[0];
    const costume = await request(server.baseUrl, 'POST', '/api/v1/costumes', {
      name: '快照服裝',
      character_id: characterId,
      label: 'v1',
      description: '快照前版本'
    });
    assert.equal(costume.status, 201);
    const costumeVersionId = costume.json.latest_version.id;
    const setDefault = await request(server.baseUrl, 'PATCH', `/api/v1/characters/${characterId}`, {
      default_costume_version_id: costumeVersionId
    });
    assert.equal(setDefault.status, 200);
    const scene = await request(server.baseUrl, 'POST', '/api/v1/scenes', { title: '快照場景' });
    assert.equal(scene.status, 201);
    const instance = await request(server.baseUrl, 'POST', `/api/v1/scenes/${scene.json.id}/instances`, {
      character_id: characterId,
      action: '快照前動作',
      position: '窗邊',
      panel: '分格#1'
    });
    assert.equal(instance.status, 201);

    const recipe = await server.adminDb.query("INSERT INTO recipes (title) VALUES ('快照配方') RETURNING id");
    const recipeId = recipe.rows[0].id;
    const frozenInstances = [
      {
        instance_id: instance.json.id,
        character_id: characterId,
        appearance_variant_id: variant.id,
        costume_version_id: costumeVersionId,
        action: '快照前動作',
        panel_index: 0
      }
    ];
    const snapshot = await server.adminDb.query(
      `INSERT INTO recipe_snapshots
         (recipe_id, version_no, title, instances, layout, prompt_text, snapshot_metadata)
       VALUES ($1::uuid, 1, '快照 v1', $2::jsonb, '{}'::jsonb, 'frozen prompt', '{}'::jsonb)
       RETURNING id`,
      [recipeId, JSON.stringify(frozenInstances)]
    );
    const snapshotId = snapshot.rows[0].id;
    await server.adminDb.query(
      `INSERT INTO recipe_snapshot_asset_versions (snapshot_id, asset_version_id, role)
       VALUES ($1::uuid, '30000000-0000-4000-8000-000000000002', 'character')`,
      [snapshotId]
    );

    const readSnapshot = async (): Promise<{ instances: unknown; pinned: Array<Record<string, unknown>> }> => {
      // recipes/recipe_snapshots are not in ai_studio_app's 14-table least-privilege
      // grant; test-only introspection uses the admin pool.
      const row = await server.adminDb.query(
        'SELECT instances FROM recipe_snapshots WHERE id = $1::uuid',
        [snapshotId]
      );
      const pinned = await server.adminDb.query(
        `SELECT asset_version_id, role FROM recipe_snapshot_asset_versions
         WHERE snapshot_id = $1::uuid ORDER BY asset_version_id, role`,
        [snapshotId]
      );
      return { instances: row.rows[0].instances, pinned: pinned.rows };
    };
    const before = await readSnapshot();

    const patched = await request(server.baseUrl, 'PATCH', `/api/v1/instances/${instance.json.id}`, {
      action: '快照後改動',
      appearance_variant_id: null,
      costume_version_id: null
    });
    assert.equal(patched.status, 200);
    const clearedDefault = await request(server.baseUrl, 'PATCH', `/api/v1/characters/${characterId}`, {
      default_costume_version_id: null
    });
    assert.equal(clearedDefault.status, 200);
    const deleted = await request(server.baseUrl, 'DELETE', `/api/v1/instances/${instance.json.id}`);
    assert.equal(deleted.status, 204);
    const newInstance = await request(server.baseUrl, 'POST', `/api/v1/scenes/${scene.json.id}/instances`, {
      character_id: characterId,
      action: '新實例',
      position: '吧台',
      panel: '分格#2'
    });
    assert.equal(newInstance.status, 201);

    const after = await readSnapshot();
    assert.deepEqual(after, before);
    assert.deepEqual(after.instances, frozenInstances);
    assert.equal(after.pinned.length, 1);
  });
});
