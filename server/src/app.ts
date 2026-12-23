import { createServer, type Server } from 'node:http';
import type { Pool, PoolConfig } from 'pg';
import { createDatabasePool } from './db.ts';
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
  assertLoopbackEndpointUrl,
  submitAnalysis,
  type AnalysisEndpointConfig
} from './services/submissions.ts';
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
import {
  authorizeGovernance,
  decideRuleVersion,
  rollbackVocabularyBatch,
  type GovernanceAuthorizer
} from './services/governance.ts';
import {
  completeAnalysisBatch,
  createAnalysisBatch,
  createAnalysisCandidate,
  failAnalysisBatch,
  getAnalysisBatch,
  getAnalysisCandidate,
  getOutputInputs,
  getRule,
  listAnalysisBatches,
  listAnalysisCandidates,
  listPendingCandidates,
  listRules,
  resubmitAnalysisCandidate,
  searchPage
} from './services/analysis.ts';

export interface ApiApp {
  router: Router;
  /** PostgreSQL pool. Named `db` to keep the app handle explicit in tests and shutdown. */
  db: Pool;
  pool: Pool;
  /** Independent governance approver pool (null when AI_STUDIO_APPROVER_DATABASE_URL unset). */
  governancePool: Pool | null;
  routes: RegisteredRoute[];
  close(): Promise<void>;
}

export interface CreateApiOptions {
  databaseUrl?: string;
  databaseConfig?: PoolConfig;
  pool?: Pool;
  maxBodyBytes?: number;
  analysisEndpoints?: AnalysisEndpointConfig;
  /** Independent approver pool/URL (AI_STUDIO_APPROVER_DATABASE_URL); never falls back to app pool. */
  governanceDatabaseUrl?: string;
  governanceDatabaseConfig?: PoolConfig;
  governancePool?: Pool;
  /** Server-side token -> trusted operator actor map (never supplied by request body). */
  governanceOperators?: Record<string, string>;
}

export function createApi(options: CreateApiOptions = {}): ApiApp {
  const analysisEndpoints: AnalysisEndpointConfig = {};
  if (options.analysisEndpoints?.local) {
    analysisEndpoints.local = assertLoopbackEndpointUrl(options.analysisEndpoints.local, 'local');
  }
  if (options.analysisEndpoints?.cloud) {
    analysisEndpoints.cloud = assertLoopbackEndpointUrl(options.analysisEndpoints.cloud, 'cloud');
  }
  let pool: Pool;
  if (options.pool) {
    pool = options.pool;
  } else if (options.databaseUrl) {
    pool = createDatabasePool({ connectionString: options.databaseUrl });
  } else if (options.databaseConfig) {
    pool = createDatabasePool(options.databaseConfig);
  } else {
    throw new Error(
      'PostgreSQL connection is required: pass databaseUrl, databaseConfig or pool (SQLite has been removed).'
    );
  }
  let governancePool: Pool | null = null;
  if (options.governancePool) {
    governancePool = options.governancePool;
  } else if (options.governanceDatabaseUrl) {
    governancePool = createDatabasePool({ connectionString: options.governanceDatabaseUrl });
  } else if (options.governanceDatabaseConfig) {
    governancePool = createDatabasePool(options.governanceDatabaseConfig);
  }
  const governance: GovernanceAuthorizer = {
    pool: governancePool,
    operators: options.governanceOperators ?? {}
  };
  const router = new Router(options.maxBodyBytes);

  router.add('GET', '/api/v1/health', async ({ res }) => {
    await pool.query('SELECT 1');
    sendJson(res, 200, { status: 'ok' });
  });

  router.add('POST', '/api/v1/sources', async ({ res, body }) => {
    sendJson(res, 201, await createSource(pool, body));
  });
  router.add('GET', '/api/v1/sources', async ({ res, query }) => {
    sendJson(res, 200, await listSources(pool, query));
  });
  router.add('GET', '/api/v1/sources/{source_id}', async ({ res, params }) => {
    const sourceId = validateUuidPathParam(params.source_id as string, 'source_id');
    sendJson(res, 200, await getSource(pool, sourceId));
  });
  router.add('POST', '/api/v1/sources/{source_id}/snapshots', async ({ res, params, body }) => {
    const sourceId = validateUuidPathParam(params.source_id as string, 'source_id');
    sendJson(res, 201, await appendSnapshot(pool, sourceId, body));
  });
  router.add('GET', '/api/v1/sources/{source_id}/snapshots', async ({ res, params, query }) => {
    const sourceId = validateUuidPathParam(params.source_id as string, 'source_id');
    sendJson(res, 200, await listSourceSnapshots(pool, sourceId, query));
  });
  router.add('GET', '/api/v1/source_snapshots/{snapshot_id}', async ({ res, params }) => {
    const snapshotId = validateUuidPathParam(params.snapshot_id as string, 'snapshot_id');
    sendJson(res, 200, await getSourceSnapshot(pool, snapshotId));
  });

  router.add('POST', '/api/v1/characters', async ({ res, body }) => {
    sendJson(res, 201, await createCharacter(pool, body));
  });
  router.add('GET', '/api/v1/characters', async ({ res, query }) => {
    sendJson(res, 200, await listCharacters(pool, query));
  });
  router.add('GET', '/api/v1/characters/{character_id}', async ({ res, params }) => {
    const characterId = validateUuidPathParam(params.character_id as string, 'character_id');
    sendJson(res, 200, await getCharacter(pool, characterId));
  });
  router.add('PATCH', '/api/v1/characters/{character_id}', async ({ res, params, body }) => {
    const characterId = validateUuidPathParam(params.character_id as string, 'character_id');
    sendJson(res, 200, await updateCharacter(pool, characterId, body));
  });
  router.add('POST', '/api/v1/characters/{character_id}/appearance_variants', async ({ res, params, body }) => {
    const characterId = validateUuidPathParam(params.character_id as string, 'character_id');
    sendJson(res, 201, await createAppearanceVariant(pool, characterId, body));
  });
  router.add('GET', '/api/v1/characters/{character_id}/appearance_variants', async ({ res, params, query }) => {
    const characterId = validateUuidPathParam(params.character_id as string, 'character_id');
    sendJson(res, 200, await listAppearanceVariants(pool, characterId, query));
  });
  router.add('GET', '/api/v1/appearance_variants/{variant_id}', async ({ res, params }) => {
    const variantId = validateUuidPathParam(params.variant_id as string, 'variant_id');
    sendJson(res, 200, await getAppearanceVariant(pool, variantId));
  });

  router.add('POST', '/api/v1/costumes', async ({ res, body }) => {
    sendJson(res, 201, await createCostume(pool, body));
  });
  router.add('GET', '/api/v1/costumes', async ({ res, query }) => {
    sendJson(res, 200, await listCostumes(pool, query));
  });
  router.add('GET', '/api/v1/costumes/{costume_id}', async ({ res, params }) => {
    const costumeId = validateUuidPathParam(params.costume_id as string, 'costume_id');
    sendJson(res, 200, await getCostume(pool, costumeId));
  });
  router.add('POST', '/api/v1/costumes/{costume_id}/versions', async ({ res, params, body }) => {
    const costumeId = validateUuidPathParam(params.costume_id as string, 'costume_id');
    sendJson(res, 201, await createCostumeVersion(pool, costumeId, body));
  });
  router.add('GET', '/api/v1/costumes/{costume_id}/versions', async ({ res, params, query }) => {
    const costumeId = validateUuidPathParam(params.costume_id as string, 'costume_id');
    sendJson(res, 200, await listCostumeVersions(pool, costumeId, query));
  });
  router.add('GET', '/api/v1/costume_versions/{version_id}', async ({ res, params }) => {
    const versionId = validateUuidPathParam(params.version_id as string, 'version_id');
    sendJson(res, 200, await getCostumeVersion(pool, versionId));
  });

  router.add('POST', '/api/v1/analysis/submissions', async ({ res, body }) => {
    sendJson(res, 200, await submitAnalysis(pool, body, analysisEndpoints));
  });

  router.add('POST', '/api/v1/analysis/batches', async ({ res, body }) => {
    sendJson(res, 201, await createAnalysisBatch(pool, body));
  });
  router.add('GET', '/api/v1/analysis/batches', async ({ res }) => {
    sendJson(res, 200, await listAnalysisBatches(pool));
  });
  router.add('GET', '/api/v1/analysis/batches/{batch_id}', async ({ res, params }) => {
    sendJson(res, 200, await getAnalysisBatch(pool, params.batch_id as string));
  });
  router.add('POST', '/api/v1/analysis/batches/{batch_id}/complete', async ({ res, params }) => {
    sendJson(res, 200, await completeAnalysisBatch(pool, params.batch_id as string));
  });
  router.add('POST', '/api/v1/analysis/batches/{batch_id}/fail', async ({ res, params }) => {
    sendJson(res, 200, await failAnalysisBatch(pool, params.batch_id as string));
  });
  router.add('POST', '/api/v1/analysis/candidates', async ({ res, body }) => {
    sendJson(res, 201, await createAnalysisCandidate(pool, body));
  });
  router.add('GET', '/api/v1/analysis/candidates', async ({ res, query }) => {
    sendJson(res, 200, await listAnalysisCandidates(pool, query));
  });
  router.add('GET', '/api/v1/analysis/pending', async ({ res, query }) => {
    sendJson(res, 200, await listPendingCandidates(pool, query));
  });
  router.add('GET', '/api/v1/analysis/candidates/{candidate_id}', async ({ res, params }) => {
    sendJson(res, 200, await getAnalysisCandidate(pool, params.candidate_id as string));
  });
  router.add(
    'POST',
    '/api/v1/analysis/candidates/{candidate_id}/resubmit',
    async ({ res, params, body }) => {
      sendJson(res, 200, await resubmitAnalysisCandidate(pool, params.candidate_id as string, body));
    }
  );
  router.add('GET', '/api/v1/search', async ({ res, query }) => {
    sendJson(res, 200, await searchPage(pool, query));
  });
  router.add('GET', '/api/v1/output-inputs', async ({ res, query }) => {
    sendJson(res, 200, await getOutputInputs(pool, query));
  });
  router.add('GET', '/api/v1/rules', async ({ res, query }) => {
    sendJson(res, 200, await listRules(pool, query));
  });
  router.add('GET', '/api/v1/rules/{rule_id}', async ({ res, params }) => {
    sendJson(res, 200, await getRule(pool, params.rule_id as string));
  });

  router.add('POST', '/api/v1/vocabulary-batches/{batch_id}/rollback', async ({ req, res, params, body }) => {
    const batchId = validateUuidPathParam(params.batch_id as string, 'batch_id');
    const authorized = await authorizeGovernance(req, governance, 'approver_database_url');
    sendJson(
      res,
      200,
      await rollbackVocabularyBatch(authorized.pool, batchId, body, authorized.actor)
    );
  });
  router.add('POST', '/api/v1/rules/{rule_id}/approve', async ({ req, res, params, body }) => {
    const ruleId = validateUuidPathParam(params.rule_id as string, 'rule_id');
    const authorized = await authorizeGovernance(req, governance, 'approver_database_url');
    sendJson(
      res,
      200,
      await decideRuleVersion(authorized.pool, ruleId, body, 'approve', authorized.actor)
    );
  });
  router.add('POST', '/api/v1/rules/{rule_id}/reject', async ({ req, res, params, body }) => {
    const ruleId = validateUuidPathParam(params.rule_id as string, 'rule_id');
    const authorized = await authorizeGovernance(req, governance, 'approver_database_url');
    sendJson(
      res,
      200,
      await decideRuleVersion(authorized.pool, ruleId, body, 'reject', authorized.actor)
    );
  });

  router.add('POST', '/api/v1/scenes', async ({ res, body }) => {
    sendJson(res, 201, await createScene(pool, body));
  });
  router.add('GET', '/api/v1/scenes', async ({ res, query }) => {
    sendJson(res, 200, await listScenes(pool, query));
  });
  router.add('GET', '/api/v1/scenes/{scene_id}', async ({ res, params }) => {
    const sceneId = validateUuidPathParam(params.scene_id as string, 'scene_id');
    sendJson(res, 200, await getScene(pool, sceneId));
  });
  router.add('POST', '/api/v1/scenes/{scene_id}/instances', async ({ res, params, body }) => {
    const sceneId = validateUuidPathParam(params.scene_id as string, 'scene_id');
    sendJson(res, 201, await createSceneInstance(pool, sceneId, body));
  });
  router.add('GET', '/api/v1/scenes/{scene_id}/instances', async ({ res, params, query }) => {
    const sceneId = validateUuidPathParam(params.scene_id as string, 'scene_id');
    sendJson(res, 200, await listSceneInstances(pool, sceneId, query));
  });
  router.add('GET', '/api/v1/instances/{instance_id}', async ({ res, params }) => {
    const instanceId = validateUuidPathParam(params.instance_id as string, 'instance_id');
    sendJson(res, 200, await getSceneInstance(pool, instanceId));
  });
  router.add('PATCH', '/api/v1/instances/{instance_id}', async ({ res, params, body }) => {
    const instanceId = validateUuidPathParam(params.instance_id as string, 'instance_id');
    sendJson(res, 200, await updateSceneInstance(pool, instanceId, body));
  });
  router.add('DELETE', '/api/v1/instances/{instance_id}', async ({ res, params }) => {
    const instanceId = validateUuidPathParam(params.instance_id as string, 'instance_id');
    await deleteSceneInstance(pool, instanceId);
    sendNoContent(res);
  });

  return {
    router,
    db: pool,
    pool,
    governancePool,
    routes: router.registeredRoutes(),
    async close() {
      await pool.end();
      if (governancePool && governancePool !== pool) {
        await governancePool.end();
      }
    }
  };
}

export function createHttpServer(api: ApiApp): Server {
  return createServer((req, res) => {
    void api.router.handle(req, res);
  });
}
