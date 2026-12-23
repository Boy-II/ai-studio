import type { Pool } from 'pg';
import { toIsoTimestamp } from '../db.ts';
import { ApiError, validationDetail } from '../errors.ts';
import {
  assertOnlyKeys,
  expectObject,
  optionalNullableString,
  optionalString,
  requiredString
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

function governanceError(status: number, code: string, field: string, message: string): ApiError {
  return new ApiError(status, code, message, [validationDetail(field, code, message)]);
}

function mapGovernancePgError(error: unknown, field: string): never {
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
 * Canonical G blocker 8 rollback route (A README path):
 * POST /api/v1/vocabulary-batches/{batch_id}/rollback
 * -> A function ais_rollback_vocabulary_batch(uuid, actor, reason).
 * Indicator-only rollback: rows/snapshots stay intact; idempotent.
 */
export async function rollbackVocabularyBatch(
  pool: Pool,
  batchId: string,
  rawBody: unknown
): Promise<VocabularyBatchRollbackResponse> {
  const body = expectObject(rawBody ?? {});
  assertOnlyKeys(body, ['actor', 'reason']);
  const actor = optionalString(body, 'actor', { maxLength: 500 }) ?? 'system';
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
      [batchId, actor, reason]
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
 * it and calls the matching 0007 SECURITY DEFINER function. The legacy F
 * /rules/{rule_id}/return path is intentionally not exposed.
 */
export async function decideRuleVersion(
  pool: Pool,
  ruleVersionId: string,
  rawBody: unknown,
  action: 'approve' | 'reject'
): Promise<RuleApprovalResponse> {
  const body = expectObject(rawBody ?? {});
  assertOnlyKeys(body, ['actor', 'reason']);
  const actor = requiredString(body, 'actor', { maxLength: 500 });
  const reason = optionalNullableString(body, 'reason', { maxLength: 2000 }) ?? null;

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
      [ruleVersionId, actor, reason]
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
