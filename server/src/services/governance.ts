import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Pool } from 'pg';
import { toIsoTimestamp } from '../db.ts';
import { ApiError, validationDetail } from '../errors.ts';
import {
  assertOnlyKeys,
  expectObject,
  isPlainObject,
  optionalNullableString
} from '../validation.ts';

export interface VocabularyBatchRollbackResponse {
  batch_id: string;
  batch_code: string;
  rolled_back_entry_count: number;
  already_rolled_back: boolean;
  rolled_back_at: string;
}

export interface RuleApprovalResponse {
  rule_id: string;
  kind: 'model_rule' | 'layout_template';
  approval_status: 'approved' | 'rejected';
  approved_at: string | null;
  approved_by: string | null;
}

export interface GovernanceAuthorizer {
  /** Independent privileged/approver DB pool; null when not configured (fail closed). */
  pool: Pool | null;
  /** Server-side token -> trusted actor map (never from request body). */
  operators: Record<string, string>;
}

function governanceError(status: number, code: string, field: string, message: string): ApiError {
  return new ApiError(status, code, message, [validationDetail(field, code, message)]);
}

/**
 * Server-side operator map from env (minimal fake identity):
 * - AI_STUDIO_GOVERNANCE_OPERATORS: JSON object {"<token>":"<trusted actor>"}
 * - or AI_STUDIO_GOVERNANCE_OPERATOR_TOKEN + AI_STUDIO_GOVERNANCE_OPERATOR_ACTOR
 * Invalid config yields an empty map (governance requests fail closed 403).
 */
export function parseGovernanceOperatorsFromEnv(
  env: NodeJS.ProcessEnv
): Record<string, string> {
  const jsonRaw = env.AI_STUDIO_GOVERNANCE_OPERATORS?.trim();
  if (jsonRaw) {
    try {
      const parsed: unknown = JSON.parse(jsonRaw);
      if (!isPlainObject(parsed)) return {};
      const operators: Record<string, string> = {};
      for (const [token, actor] of Object.entries(parsed)) {
        if (
          typeof actor === 'string' &&
          token.trim().length > 0 &&
          token.length <= 500 &&
          actor.trim().length > 0 &&
          actor.trim().length <= 500
        ) {
          operators[token] = actor.trim();
        }
      }
      return operators;
    } catch {
      return {};
    }
  }
  const token = env.AI_STUDIO_GOVERNANCE_OPERATOR_TOKEN?.trim();
  const actor = env.AI_STUDIO_GOVERNANCE_OPERATOR_ACTOR?.trim();
  if (token && actor && token.length <= 500 && actor.length <= 500) {
    return { [token]: actor };
  }
  return {};
}

function safeTokenEquals(candidate: string, provided: string): boolean {
  const a = Buffer.from(candidate, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function extractOperatorToken(req: IncomingMessage): string | null {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (match && match[1] && match[1].trim().length > 0) return match[1].trim();
  }
  const altHeader = req.headers['x-ai-studio-operator-token'];
  if (typeof altHeader === 'string' && altHeader.trim().length > 0) return altHeader.trim();
  return null;
}

/**
 * Server-side operator identity (minimal fake for P0): token -> trusted actor.
 * Request body is never allowed to supply actor. Missing/unknown token or no
 * configured operators always denies with 403 before any DB operation.
 */
export function resolveGovernanceOperator(
  req: IncomingMessage,
  operators: Record<string, string>
): string {
  const entries = Object.entries(operators).filter(
    ([token, actor]) => token.trim().length > 0 && actor.trim().length > 0
  );
  if (entries.length === 0) {
    throw governanceError(
      403,
      'forbidden',
      'authorization',
      'Governance operator identity is not configured; refusing governance operation'
    );
  }
  const token = extractOperatorToken(req);
  if (!token) {
    throw governanceError(
      403,
      'forbidden',
      'authorization',
      'Missing governance operator credential (Authorization: Bearer token required)'
    );
  }
  for (const [candidate, actor] of entries) {
    if (safeTokenEquals(candidate, token)) return actor;
  }
  throw governanceError(
    403,
    'forbidden',
    'authorization',
    'Invalid governance operator credential'
  );
}

/**
 * Approver connection guard: the independent AI_STUDIO_APPROVER_DATABASE_URL
 * login must be NOSUPERUSER/NOBYPASSRLS, own no public relations, and be a
 * member of A's NOLOGIN ai_studio_approver role. Invalid connection fails closed.
 */
export async function assertGovernanceDatabaseRole(pool: Pool): Promise<void> {
  let row:
    | {
        rolname: string;
        rolsuper: boolean;
        rolbypassrls: boolean;
        is_approver_member: boolean;
        owns_public_relations: boolean;
      }
    | undefined;
  try {
    const result = await pool.query<{
      rolname: string;
      rolsuper: boolean;
      rolbypassrls: boolean;
      is_approver_member: boolean;
      owns_public_relations: boolean;
    }>(`
      SELECT r.rolname,
             r.rolsuper,
             r.rolbypassrls,
             pg_has_role(current_user, 'ai_studio_approver', 'MEMBER') AS is_approver_member,
             EXISTS (
               SELECT 1
               FROM pg_class c
               JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname = 'public' AND c.relowner = r.oid
             ) AS owns_public_relations
      FROM pg_roles r
      WHERE r.rolname = current_user
    `);
    row = result.rows[0];
  } catch {
    throw governanceError(
      403,
      'forbidden',
      'approver_database_url',
      'Governance approver database connection is unavailable; refusing governance operation'
    );
  }
  if (!row) {
    throw governanceError(
      403,
      'forbidden',
      'approver_database_url',
      'Governance approver database role could not be resolved; refusing governance operation'
    );
  }
  const violations: string[] = [];
  if (row.rolsuper) violations.push('superuser');
  if (row.rolbypassrls) violations.push('bypassrls');
  if (row.owns_public_relations) violations.push('owns public relations');
  if (!row.is_approver_member) violations.push('not member of ai_studio_approver');
  if (violations.length > 0) {
    throw governanceError(
      403,
      'forbidden',
      'approver_database_url',
      `Governance approver database role '${row.rolname}' is not authorized (${violations.join('; ')})`
    );
  }
}

/**
 * Order: verify trusted operator identity first, then require a configured
 * independent approver pool and validate its role. Never falls back to app pool.
 */
export async function authorizeGovernance(
  req: IncomingMessage,
  governance: GovernanceAuthorizer,
  field: string
): Promise<{ pool: Pool; actor: string }> {
  const actor = resolveGovernanceOperator(req, governance.operators);
  if (!governance.pool) {
    throw governanceError(
      403,
      'forbidden',
      field,
      'Governance approver database connection is not configured; refusing governance operation'
    );
  }
  await assertGovernanceDatabaseRole(governance.pool);
  return { pool: governance.pool, actor };
}

function mapGovernancePgError(error: unknown, field: string): never {
  if (error instanceof ApiError) throw error;
  const code = (error as { code?: string } | null)?.code;
  const message =
    error instanceof Error ? error.message : typeof error === 'string' ? error : 'Database error';
  if (code === 'P0002') {
    throw governanceError(404, 'not_found', field, message);
  }
  if (code === '22023') {
    throw governanceError(400, 'validation_error', field, message);
  }
  if (code === '55000') {
    throw governanceError(409, 'conflict', field, message);
  }
  if (code === '42501') {
    throw governanceError(403, 'forbidden', field, message);
  }
  throw error;
}

/**
 * Canonical G blocker 8 rollback route:
 * POST /api/v1/vocabulary-batches/{batch_id}/rollback
 * -> A function ais_rollback_vocabulary_batch(uuid, actor, reason) only (no
 * direct UPDATE/DELETE). actor comes from server-side authenticated operator.
 */
export async function rollbackVocabularyBatch(
  pool: Pool,
  batchId: string,
  rawBody: unknown,
  trustedActor: string
): Promise<VocabularyBatchRollbackResponse> {
  const body = expectObject(rawBody ?? {});
  assertOnlyKeys(body, ['reason']);
  const reason = optionalNullableString(body, 'reason', { maxLength: 2000 }) ?? null;
  try {
    const result = await pool.query<{
      batch_id: string;
      batch_code: string;
      rolled_back_entry_count: number;
      already_rolled_back: boolean;
      rolled_back_at: Date | string;
    }>(
      `SELECT batch_id, batch_code, rolled_back_entry_count, already_rolled_back, rolled_back_at
         FROM ais_rollback_vocabulary_batch($1::uuid, $2, $3)`,
      [batchId, trustedActor, reason]
    );
    const row = result.rows[0];
    if (!row) throw governanceError(404, 'not_found', 'batch_id', 'Vocabulary batch not found');
    return {
      batch_id: row.batch_id,
      batch_code: row.batch_code,
      rolled_back_entry_count: Number(row.rolled_back_entry_count),
      already_rolled_back: row.already_rolled_back === true,
      rolled_back_at: toIsoTimestamp(row.rolled_back_at)
    };
  } catch (error) {
    mapGovernancePgError(error, 'batch_id');
  }
}

/**
 * Canonical G blocker 8 approval/rejection routes:
 * POST /api/v1/rules/{rule_id}/approve|reject
 * {rule_id} is the A rule/template version UUID; B resolves which A table owns
 * it and calls the matching 0007 SECURITY DEFINER function only. actor comes
 * from server-side authenticated operator, never request body.
 */
export async function decideRuleVersion(
  pool: Pool,
  ruleVersionId: string,
  rawBody: unknown,
  action: 'approve' | 'reject',
  trustedActor: string
): Promise<RuleApprovalResponse> {
  const body = expectObject(rawBody ?? {});
  assertOnlyKeys(body, ['reason']);
  const reason = optionalNullableString(body, 'reason', { maxLength: 2000 }) ?? null;
  if (trustedActor.trim().length === 0) {
    throw governanceError(403, 'forbidden', 'authorization', 'Trusted operator actor is required');
  }

  let kind: 'model_rule' | 'layout_template';
  try {
    const kindResult = await pool.query<{ kind: 'model_rule' | 'layout_template' }>(
      `SELECT 'model_rule'::text AS kind FROM model_rule_versions WHERE id = $1::uuid
       UNION ALL
       SELECT 'layout_template'::text AS kind FROM layout_template_versions WHERE id = $1::uuid
       LIMIT 1`,
      [ruleVersionId]
    );
    const kindRow = kindResult.rows[0];
    if (!kindRow) {
      throw governanceError(404, 'not_found', 'rule_id', 'Rule version not found');
    }
    kind = kindRow.kind;
  } catch (error) {
    mapGovernancePgError(error, 'rule_id');
  }

  const functionName =
    kind === 'model_rule'
      ? action === 'approve'
        ? 'ais_approve_model_rule_version'
        : 'ais_reject_model_rule_version'
      : action === 'approve'
        ? 'ais_approve_layout_template_version'
        : 'ais_reject_layout_template_version';

  try {
    const result = await pool.query<{
      version_id: string;
      approval_status: 'approved' | 'rejected';
      approved_at: Date | string | null;
      approved_by: string | null;
    }>(
      `SELECT version_id, approval_status, approved_at, approved_by
         FROM ${functionName}($1::uuid, $2, $3)`,
      [ruleVersionId, trustedActor, reason]
    );
    const row = result.rows[0];
    if (!row) throw governanceError(404, 'not_found', 'rule_id', 'Rule version not found');
    return {
      rule_id: ruleVersionId,
      kind,
      approval_status: row.approval_status,
      approved_at: row.approved_at === null ? null : toIsoTimestamp(row.approved_at),
      approved_by: row.approved_by
    };
  } catch (error) {
    mapGovernancePgError(error, 'rule_id');
  }
}
