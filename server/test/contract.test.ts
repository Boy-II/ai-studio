import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { parse } from 'yaml';
import { request, startTestServer, type TestServer } from './helpers.ts';

const CONTRACT_PATH = fileURLToPath(new URL('../../contracts/openapi.v1.yaml', import.meta.url));
const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'] as const;

function resolveRef(document: any, ref: string): unknown {
  assert.match(ref, /^#\//, `Only local refs are supported: ${ref}`);
  const parts = ref
    .slice(2)
    .split('/')
    .map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~'));
  let current: any = document;
  for (const part of parts) {
    assert.notEqual(current, undefined, `Broken $ref: ${ref}`);
    current = current[part];
  }
  assert.notEqual(current, undefined, `Broken $ref: ${ref}`);
  return current;
}

function collectRefs(node: unknown, refs: string[] = []): string[] {
  if (Array.isArray(node)) {
    for (const item of node) collectRefs(item, refs);
    return refs;
  }
  if (typeof node === 'object' && node !== null) {
    for (const [key, value] of Object.entries(node)) {
      if (key === '$ref' && typeof value === 'string') refs.push(value);
      collectRefs(value, refs);
    }
  }
  return refs;
}

function assertSchemaPropertiesSnakeCase(node: unknown, path = 'contract'): void {
  if (Array.isArray(node)) {
    node.forEach((item, index) => assertSchemaPropertiesSnakeCase(item, `${path}[${index}]`));
    return;
  }
  if (typeof node !== 'object' || node === null) return;
  for (const [key, value] of Object.entries(node)) {
    if (key === 'properties' && typeof value === 'object' && value !== null) {
      for (const propertyName of Object.keys(value)) {
        assert.match(
          propertyName,
          /^[a-z][a-z0-9_]*$/,
          `Schema property '${propertyName}' at ${path} must be snake_case`
        );
      }
    }
    assertSchemaPropertiesSnakeCase(value, `${path}.${key}`);
  }
}

describe('OpenAPI contract', () => {
  const document = parse(readFileSync(CONTRACT_PATH, 'utf8'));
  let server: TestServer;

  before(async () => {
    server = await startTestServer();
  });

  after(async () => {
    await server.close();
  });

  it('is OpenAPI 3.1 and all internal $ref targets resolve', () => {
    assert.equal(document.openapi, '3.1.0');
    assert.equal(document.info.title, 'AI Studio P0 Core API');
    assert.equal(typeof document.info.version, 'string');
    const refs = collectRefs(document);
    assert.ok(refs.length > 30);
    for (const ref of refs) {
      assert.doesNotThrow(() => resolveRef(document, ref), `Unresolved ref ${ref}`);
    }
  });

  it('matches every implemented route and method exactly, with snake_case paths under /api/v1', () => {
    const contractRoutes: string[] = [];
    for (const [path, pathItem] of Object.entries<any>(document.paths)) {
      assert.ok(path.startsWith('/api/v1/'), `Path must be under /api/v1: ${path}`);
      assert.match(
        path,
        /^\/api\/v1(?:\/[a-z0-9_{}-]+)*$/,
        `Path must use lowercase snake/kebab segments: ${path}`
      );
      for (const match of path.matchAll(/\{([^}]+)\}/g)) {
        assert.match(match[1] as string, /^[a-z][a-z0-9_]*$/, `Path parameter must be snake_case: ${path}`);
      }
      for (const method of HTTP_METHODS) {
        if (pathItem[method]) {
          contractRoutes.push(`${method.toUpperCase()} ${path}`);
          const operation = pathItem[method];
          assert.equal(typeof operation.operationId, 'string', `operationId missing for ${method} ${path}`);
          assert.ok(operation.responses && Object.keys(operation.responses).length > 0);
        }
      }
    }
    const implementedRoutes = server.api.routes.map((route) => `${route.method} ${route.path}`);
    assert.deepEqual([...contractRoutes].sort(), [...implementedRoutes].sort());

    const requiredPaths = [
      '/api/v1/sources',
      '/api/v1/source_snapshots/{snapshot_id}',
      '/api/v1/characters',
      '/api/v1/characters/{character_id}/appearance_variants',
      '/api/v1/appearance_variants/{variant_id}',
      '/api/v1/costumes',
      '/api/v1/costumes/{costume_id}/versions',
      '/api/v1/costume_versions/{version_id}',
      '/api/v1/scenes',
      '/api/v1/scenes/{scene_id}/instances',
      '/api/v1/instances/{instance_id}',
      '/api/v1/analysis/batches',
      '/api/v1/analysis/batches/{batch_id}',
      '/api/v1/analysis/batches/{batch_id}/complete',
      '/api/v1/analysis/batches/{batch_id}/fail',
      '/api/v1/analysis/candidates',
      '/api/v1/analysis/pending',
      '/api/v1/analysis/candidates/{candidate_id}',
      '/api/v1/analysis/candidates/{candidate_id}/resubmit',
      '/api/v1/search',
      '/api/v1/output-inputs',
      '/api/v1/rules'
    ];
    for (const path of requiredPaths) {
      assert.ok(path in document.paths, `Contract is missing ${path}`);
    }
  });

  it('uses snake_case for all schema properties and documents the core response schemas', () => {
    assertSchemaPropertiesSnakeCase(document);
    for (const schemaName of [
      'Source',
      'SourceSnapshot',
      'CapturedSource',
      'Character',
      'AppearanceVariant',
      'Costume',
      'CostumeVersion',
      'Scene',
      'SceneInstance',
      'AnalysisBatch',
      'AnalysisBatchCreateRequest',
      'AnalysisCandidate',
      'AnalysisCandidateCreateRequest',
      'AnalysisCandidateResubmitRequest',
      'RuleRecord',
      'OutputInputsResponse',
      'SearchPage'
    ]) {
      assert.ok(document.components.schemas[schemaName], `Missing schema ${schemaName}`);
    }
    assert.equal('/api/v1/analysis/candidates/{candidate_id}/fix' in document.paths, false);
    assert.deepEqual(
      document.components.schemas.AnalysisCandidate.required.slice().sort(),
      [
        'id',
        'snapshot_id',
        'batch_id',
        'kind',
        'name',
        'content',
        'model_applicability',
        'citation',
        'provenance',
        'status',
        'rejection',
        'attempts',
        'routing',
        'history',
        'created_at',
        'updated_at'
      ].sort()
    );
    const instanceUpdate = document.components.schemas.SceneInstanceUpdateRequest;
    assert.deepEqual(Object.keys(instanceUpdate.properties).sort(), [
      'action',
      'appearance_variant_id',
      'costume_version_id',
      'panel',
      'position'
    ]);
    const characterUpdate = document.components.schemas.CharacterUpdateRequest;
    assert.equal('fixed_appearance' in characterUpdate.properties, false);
    const sourceCreate = document.paths['/api/v1/sources'].post;
    assert.ok(
      sourceCreate.responses['422'],
      'POST /api/v1/sources must document 422 authorization_inheritance_forbidden'
    );
    assert.match(
      JSON.stringify(sourceCreate),
      /authorization_inheritance_forbidden/
    );
  });

  it('documents the canonical G blockers 6-8 external contract (enums, errors, single paths)', () => {
    const schemas = document.components.schemas;
    assert.deepEqual(schemas.CandidateKind.enum, ['vocabulary', 'model_rule', 'layout_template']);
    assert.deepEqual(schemas.ApprovalStatus.enum, ['pending_approval', 'approved', 'rejected']);
    assert.deepEqual(schemas.VerificationStatus.enum, ['pending', 'verified', 'rejected']);
    assert.deepEqual(schemas.CandidateStatus.enum, [
      'returned_pending',
      'routed_vocabulary',
      'pending_approval',
      'approved',
      'rejected'
    ]);
    assert.deepEqual(schemas.VocabularyBatchStatus.enum, ['active', 'rolled_back']);
    assert.deepEqual(schemas.AnalysisBatchStatus.enum, ['open', 'running', 'completed', 'failed']);
    assert.deepEqual(schemas.ModelApplicability.enum, [
      'generic',
      'anima',
      'moss',
      'krea2',
      'h3_image'
    ]);
    assert.deepEqual(schemas.RuleType.enum, ['model_rule', 'layout_template']);
    for (const code of [
      'validation_error',
      'invalid_request',
      'authorization_inheritance_forbidden',
      'not_found',
      'conflict',
      'forbidden',
      'snapshot_source_mismatch',
      'unmappable_legacy'
    ]) {
      assert.ok(schemas.ErrorCode.enum.includes(code), `ErrorCode missing ${code}`);
    }
    assert.deepEqual(schemas.ErrorResponse.properties.error.properties.code, {
      $ref: '#/components/schemas/ErrorCode'
    });
    assert.ok(document.paths['/api/v1/vocabulary-batches/{batch_id}/rollback'].post);
    assert.ok(document.paths['/api/v1/rules/{rule_id}/approve'].post);
    assert.ok(document.paths['/api/v1/rules/{rule_id}/reject'].post);
    assert.equal(
      '/api/v1/rules/{rule_id}/return' in document.paths,
      false,
      'Legacy F /rules/{rule_id}/return must not be part of the canonical contract'
    );
    const sourceRequest = schemas.SourceCreateRequest;
    assert.equal(sourceRequest.additionalProperties, false);
    assert.equal('authorization' in sourceRequest.properties, false);
    assert.ok('authorization_confirmed_by_boyi' in sourceRequest.properties);
    assert.equal('actor' in schemas.RuleDecisionRequest.properties, false);
    assert.equal('actor' in schemas.VocabularyBatchRollbackRequest.properties, false);
    assert.match(
      JSON.stringify(document.paths['/api/v1/rules/{rule_id}/reject']),
      /AI_STUDIO_APPROVER_DATABASE_URL/
    );
    assert.match(
      JSON.stringify(document.paths['/api/v1/rules/{rule_id}/reject']),
      /Authorization: Bearer/
    );
    assert.match(
      JSON.stringify(document.paths['/api/v1/vocabulary-batches/{batch_id}/rollback']),
      /Authorization: Bearer/
    );
    assert.match(JSON.stringify(document.info.description), /never hardcode or persist operator tokens/);
    assert.match(JSON.stringify(document.info.description), /Origin\/Referer\/X-Forwarded/);
  });

  it('live errors use the unified B error envelope with details array', async () => {
    const invalid = await request(server.baseUrl, 'POST', '/api/v1/sources', {
      title: 'Contract error envelope check',
      category: 'personal_prompt',
      provider: '柏毅',
      source_url: 'not a valid url',
      raw_text: '原文'
    });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.json.error.code, 'validation_error');
    assert.equal(typeof invalid.json.error.message, 'string');
    assert.ok(Array.isArray(invalid.json.error.details));
    assert.equal(typeof invalid.json.error.details[0].field, 'string');
    assert.equal(typeof invalid.json.error.details[0].code, 'string');
    assert.equal(typeof invalid.json.error.details[0].message, 'string');
  });

  it('live responses follow snake_case and required contract fields', async () => {
    const source = await request(server.baseUrl, 'POST', '/api/v1/sources', {
      title: 'Contract check',
      category: 'personal_prompt',
      provider: '柏毅',
      raw_text: '原文'
    });
    assert.equal(source.status, 201);
    for (const field of document.components.schemas.SourceCreateResponse.required) {
      assert.ok(field in source.json, `SourceCreateResponse missing ${field}`);
    }
    const snapshot = await request(server.baseUrl, 'GET', `/api/v1/source_snapshots/${source.json.snapshot.id}`);
    for (const field of document.components.schemas.SourceSnapshot.required) {
      assert.ok(field in snapshot.json, `SourceSnapshot missing ${field}`);
    }
    const health = await request(server.baseUrl, 'GET', '/api/v1/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.status, 'ok');
  });
});
