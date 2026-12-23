import { createServer, type Server } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from './db.ts';
import { Router, sendJson, sendNoContent, type RegisteredRoute } from './http.ts';
import { validateUuidPathParam } from './validation.ts';
import {
  appendSnapshot,
  createSource,
  getSource,
  getSourceSnapshot,
  listSourceSnapshots,
  listSources
} from './services/sources.ts';
import {
  createAppearanceVariant,
  createCharacter,
  getAppearanceVariant,
  getCharacter,
  listAppearanceVariants,
  listCharacters,
  updateCharacter
} from './services/characters.ts';
import {
  createCostume,
  createCostumeVersion,
  getCostume,
  getCostumeVersion,
  listCostumes,
  listCostumeVersions
} from './services/costumes.ts';
import {
  createScene,
  createSceneInstance,
  deleteSceneInstance,
  getScene,
  getSceneInstance,
  listSceneInstances,
  listScenes,
  updateSceneInstance
} from './services/instances.ts';

export interface ApiApp {
  router: Router;
  db: DatabaseSync;
  routes: RegisteredRoute[];
  close(): void;
}

export interface CreateApiOptions {
  dbPath?: string;
  database?: DatabaseSync;
  maxBodyBytes?: number;
}

export function createApi(options: CreateApiOptions = {}): ApiApp {
  const db = options.database ?? openDatabase(options.dbPath ?? ':memory:');
  const router = new Router(options.maxBodyBytes);

  router.add('GET', '/api/v1/health', ({ res }) => {
    sendJson(res, 200, { status: 'ok' });
  });

  router.add('POST', '/api/v1/sources', ({ res, body }) => {
    const created = createSource(db, body);
    sendJson(res, 201, created);
  });
  router.add('GET', '/api/v1/sources', ({ res, query }) => {
    sendJson(res, 200, listSources(db, query));
  });
  router.add('GET', '/api/v1/sources/{source_id}', ({ res, params }) => {
    const sourceId = validateUuidPathParam(params.source_id as string, 'source_id');
    sendJson(res, 200, getSource(db, sourceId));
  });
  router.add('POST', '/api/v1/sources/{source_id}/snapshots', ({ res, params, body }) => {
    const sourceId = validateUuidPathParam(params.source_id as string, 'source_id');
    sendJson(res, 201, appendSnapshot(db, sourceId, body));
  });
  router.add('GET', '/api/v1/sources/{source_id}/snapshots', ({ res, params, query }) => {
    const sourceId = validateUuidPathParam(params.source_id as string, 'source_id');
    sendJson(res, 200, listSourceSnapshots(db, sourceId, query));
  });
  router.add('GET', '/api/v1/source_snapshots/{snapshot_id}', ({ res, params }) => {
    const snapshotId = validateUuidPathParam(params.snapshot_id as string, 'snapshot_id');
    sendJson(res, 200, getSourceSnapshot(db, snapshotId));
  });

  router.add('POST', '/api/v1/characters', ({ res, body }) => {
    sendJson(res, 201, createCharacter(db, body));
  });
  router.add('GET', '/api/v1/characters', ({ res, query }) => {
    sendJson(res, 200, listCharacters(db, query));
  });
  router.add('GET', '/api/v1/characters/{character_id}', ({ res, params }) => {
    const characterId = validateUuidPathParam(params.character_id as string, 'character_id');
    sendJson(res, 200, getCharacter(db, characterId));
  });
  router.add('PATCH', '/api/v1/characters/{character_id}', ({ res, params, body }) => {
    const characterId = validateUuidPathParam(params.character_id as string, 'character_id');
    sendJson(res, 200, updateCharacter(db, characterId, body));
  });
  router.add('POST', '/api/v1/characters/{character_id}/appearance_variants', ({ res, params, body }) => {
    const characterId = validateUuidPathParam(params.character_id as string, 'character_id');
    sendJson(res, 201, createAppearanceVariant(db, characterId, body));
  });
  router.add('GET', '/api/v1/characters/{character_id}/appearance_variants', ({ res, params, query }) => {
    const characterId = validateUuidPathParam(params.character_id as string, 'character_id');
    sendJson(res, 200, listAppearanceVariants(db, characterId, query));
  });
  router.add('GET', '/api/v1/appearance_variants/{variant_id}', ({ res, params }) => {
    const variantId = validateUuidPathParam(params.variant_id as string, 'variant_id');
    sendJson(res, 200, getAppearanceVariant(db, variantId));
  });

  router.add('POST', '/api/v1/costumes', ({ res, body }) => {
    sendJson(res, 201, createCostume(db, body));
  });
  router.add('GET', '/api/v1/costumes', ({ res, query }) => {
    sendJson(res, 200, listCostumes(db, query));
  });
  router.add('GET', '/api/v1/costumes/{costume_id}', ({ res, params }) => {
    const costumeId = validateUuidPathParam(params.costume_id as string, 'costume_id');
    sendJson(res, 200, getCostume(db, costumeId));
  });
  router.add('POST', '/api/v1/costumes/{costume_id}/versions', ({ res, params, body }) => {
    const costumeId = validateUuidPathParam(params.costume_id as string, 'costume_id');
    sendJson(res, 201, createCostumeVersion(db, costumeId, body));
  });
  router.add('GET', '/api/v1/costumes/{costume_id}/versions', ({ res, params, query }) => {
    const costumeId = validateUuidPathParam(params.costume_id as string, 'costume_id');
    sendJson(res, 200, listCostumeVersions(db, costumeId, query));
  });
  router.add('GET', '/api/v1/costume_versions/{version_id}', ({ res, params }) => {
    const versionId = validateUuidPathParam(params.version_id as string, 'version_id');
    sendJson(res, 200, getCostumeVersion(db, versionId));
  });

  router.add('POST', '/api/v1/scenes', ({ res, body }) => {
    sendJson(res, 201, createScene(db, body));
  });
  router.add('GET', '/api/v1/scenes', ({ res, query }) => {
    sendJson(res, 200, listScenes(db, query));
  });
  router.add('GET', '/api/v1/scenes/{scene_id}', ({ res, params }) => {
    const sceneId = validateUuidPathParam(params.scene_id as string, 'scene_id');
    sendJson(res, 200, getScene(db, sceneId));
  });
  router.add('POST', '/api/v1/scenes/{scene_id}/instances', ({ res, params, body }) => {
    const sceneId = validateUuidPathParam(params.scene_id as string, 'scene_id');
    sendJson(res, 201, createSceneInstance(db, sceneId, body));
  });
  router.add('GET', '/api/v1/scenes/{scene_id}/instances', ({ res, params, query }) => {
    const sceneId = validateUuidPathParam(params.scene_id as string, 'scene_id');
    sendJson(res, 200, listSceneInstances(db, sceneId, query));
  });
  router.add('GET', '/api/v1/instances/{instance_id}', ({ res, params }) => {
    const instanceId = validateUuidPathParam(params.instance_id as string, 'instance_id');
    sendJson(res, 200, getSceneInstance(db, instanceId));
  });
  router.add('PATCH', '/api/v1/instances/{instance_id}', ({ res, params, body }) => {
    const instanceId = validateUuidPathParam(params.instance_id as string, 'instance_id');
    sendJson(res, 200, updateSceneInstance(db, instanceId, body));
  });
  router.add('DELETE', '/api/v1/instances/{instance_id}', ({ res, params }) => {
    const instanceId = validateUuidPathParam(params.instance_id as string, 'instance_id');
    deleteSceneInstance(db, instanceId);
    sendNoContent(res);
  });

  return {
    router,
    db,
    routes: router.registeredRoutes(),
    close() {
      db.close();
    }
  };
}

export function createHttpServer(api: ApiApp): Server {
  return createServer((req, res) => {
    void api.router.handle(req, res);
  });
}
