import type { Pool } from 'pg';
import { ApiError, validationDetail } from '../errors.ts';
import { isPlainObject, type RedistributionStatus } from '../mapping.ts';
import { isUuid, newId } from '../utils.ts';
import {
  getSource,
  getSourceSnapshot,
  type SourceResponse,
  type SourceSnapshotResponse
} from './sources.ts';

export type SubmissionEndpointKind = 'local' | 'cloud';

export interface AnalysisEndpointConfig {
  local?: string;
  cloud?: string;
}

export interface SubmissionEligibility {
  selected_local_endpoint_send_eligible: boolean;
  selected_cloud_endpoint_send_eligible: boolean;
  redistribution_status: RedistributionStatus;
}

export interface SubmissionResultItem {
  item_id: string;
  source_id: string;
  snapshot_id: string;
  status: 'sent' | 'blocked' | 'failed';
  endpoint_call_attempted: boolean;
  eligibility: SubmissionEligibility;
  error: string | null;
}

export interface SubmissionResponse {
  submission_id: string;
  endpoint_kind: SubmissionEndpointKind;
  sent_count: number;
  blocked_count: number;
  failed_count: number;
  results: SubmissionResultItem[];
}

interface ParsedItem {
  item_id: string;
  source_id: string;
  snapshot_id: string;
}

interface ParsedRequest {
  endpoint_kind: SubmissionEndpointKind;
  endpoint_label: string;
  items: ParsedItem[];
}

interface ResolvedItem extends ParsedItem {
  source: SourceResponse;
  snapshot: SourceSnapshotResponse;
  eligibility: SubmissionEligibility;
}

const CREDENTIAL_KEY_PATTERN =
  /(api[_-]?key|token|password|passwd|secret|credential|authorization|bearer|cookie)/i;
const ALLOWED_REQUEST_KEYS = ['endpoint_kind', 'endpoint_label', 'items'] as const;
const ALLOWED_ITEM_KEYS = ['item_id', 'source_id', 'snapshot_id'] as const;
const ENDPOINT_TIMEOUT_MS = 5000;

function requestError(status: number, code: string, field: string, message: string): ApiError {
  return new ApiError(status, code, message, [validationDetail(field, code, message)]);
}

function invalidRequest(field: string, message: string): never {
  throw requestError(400, 'invalid_request', field, message);
}

function invalidCredentials(field: string, message: string): never {
  throw requestError(400, 'invalid_credentials', field, message);
}

export function assertLoopbackEndpointUrl(raw: string, kind: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Invalid ${kind} analysis endpoint URL: must be a valid loopback http(s) URL`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`${kind} analysis endpoint URL must use http or https`);
  }
  const hostname = url.hostname.toLowerCase();
  const isLoopback =
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '::1' ||
    hostname === '[::1]';
  if (!isLoopback) {
    throw new Error(
      `${kind} analysis endpoint URL must be a loopback stub (localhost/127.0.0.1/::1); refusing external host '${url.hostname}'`
    );
  }
  if (url.username || url.password) {
    throw new Error(`${kind} analysis endpoint URL must not contain credentials`);
  }
  return url.toString();
}

function validateRequest(rawBody: unknown): ParsedRequest {
  if (!isPlainObject(rawBody)) {
    invalidRequest('body', 'Request body must be a JSON object');
  }
  for (const key of Object.keys(rawBody)) {
    if ((ALLOWED_REQUEST_KEYS as readonly string[]).includes(key)) continue;
    if (CREDENTIAL_KEY_PATTERN.test(key)) {
      invalidCredentials(key, `Credential field '${key}' is not accepted in analysis submissions`);
    }
    invalidRequest(key, `Unknown request field '${key}'`);
  }
  const endpointKindRaw = rawBody.endpoint_kind;
  if (endpointKindRaw !== 'local' && endpointKindRaw !== 'cloud') {
    invalidRequest('endpoint_kind', "Must be 'local' or 'cloud'");
  }
  const endpointLabelRaw = rawBody.endpoint_label;
  if (typeof endpointLabelRaw !== 'string' || endpointLabelRaw.trim().length === 0) {
    invalidRequest('endpoint_label', 'Must be a non-empty string');
  }
  if (endpointLabelRaw.length > 500) {
    invalidRequest('endpoint_label', 'Must be at most 500 characters long');
  }
  if (!Array.isArray(rawBody.items) || rawBody.items.length === 0) {
    invalidRequest('items', 'Must be a non-empty array');
  }
  const seenIds = new Set<string>();
  const items: ParsedItem[] = [];
  rawBody.items.forEach((rawItem, index) => {
    const fieldPrefix = `items[${index}]`;
    if (!isPlainObject(rawItem)) {
      invalidRequest(fieldPrefix, 'Each item must be a JSON object');
    }
    for (const key of Object.keys(rawItem)) {
      if ((ALLOWED_ITEM_KEYS as readonly string[]).includes(key)) continue;
      if (CREDENTIAL_KEY_PATTERN.test(key)) {
        invalidCredentials(
          `${fieldPrefix}.${key}`,
          `Credential field '${key}' is not accepted in analysis submissions`
        );
      }
      invalidRequest(`${fieldPrefix}.${key}`, `Unknown item field '${key}'`);
    }
    let itemId: string;
    if (rawItem.item_id === undefined) {
      itemId = newId();
    } else if (typeof rawItem.item_id === 'string' && rawItem.item_id.trim().length > 0) {
      if (rawItem.item_id.length > 500) {
        invalidRequest(`${fieldPrefix}.item_id`, 'Must be at most 500 characters long');
      }
      itemId = rawItem.item_id;
    } else {
      invalidRequest(`${fieldPrefix}.item_id`, 'Must be a non-empty string when provided');
    }
    if (seenIds.has(itemId)) {
      invalidRequest(`${fieldPrefix}.item_id`, `Duplicate item_id '${itemId}'`);
    }
    seenIds.add(itemId);
    const sourceId = rawItem.source_id;
    if (typeof sourceId !== 'string' || !isUuid(sourceId)) {
      invalidRequest(`${fieldPrefix}.source_id`, 'Must be a UUID string');
    }
    const snapshotId = rawItem.snapshot_id;
    if (typeof snapshotId !== 'string' || !isUuid(snapshotId)) {
      invalidRequest(`${fieldPrefix}.snapshot_id`, 'Must be a UUID string');
    }
    items.push({ item_id: itemId, source_id: sourceId, snapshot_id: snapshotId });
  });
  return {
    endpoint_kind: endpointKindRaw,
    endpoint_label: endpointLabelRaw,
    items
  };
}

function mapLookupError(error: unknown, field: string, itemId: string): never {
  if (error instanceof ApiError) {
    if (error.code === 'not_found') {
      throw requestError(404, 'item_not_found', field, `Submission item ${itemId} ${field} was not found`);
    }
    if (error.code === 'unmappable_value') {
      throw requestError(409, 'unmappable_legacy', field, error.message);
    }
  }
  throw error;
}

function resolveItem(
  item: ParsedItem,
  source: SourceResponse,
  snapshot: SourceSnapshotResponse
): ResolvedItem {
  if (snapshot.source_id !== source.id) {
    throw requestError(
      422,
      'snapshot_source_mismatch',
      'snapshot_id',
      `snapshot ${snapshot.id} does not belong to source ${source.id}`
    );
  }
  // Eligibility and redistribution are taken from the immutable frozen snapshot
  // captured_source (same semantics as C AnalysisService snapshot copies), never
  // reconstructed from the mutable sources row.
  const captured = snapshot.captured_source;
  if (captured.source_id !== source.id) {
    throw requestError(
      422,
      'snapshot_source_mismatch',
      'snapshot_id',
      `snapshot captured_source source_id does not match source ${source.id}`
    );
  }
  const thirdParty = captured.third_party_auto_fetched === true;
  // B raw authorization_confirmed_by_boyi=true for third-party material must NOT
  // become C self_confirmed=true. Third-party self confirmation is always false;
  // eligibility is derived from acquisition_mode + self_confirmed (C c11a790).
  if (thirdParty && captured.boyi_authorization_effective) {
    throw requestError(
      422,
      'authorization_inheritance_forbidden',
      'source_id',
      'Third-party auto-fetched material cannot inherit personal authorization confirmation'
    );
  }
  const selfConfirmed = thirdParty ? false : captured.boyi_authorization_effective === true;
  const eligibleLocal = true;
  const eligibleCloud = thirdParty ? true : selfConfirmed;
  const eligibility: SubmissionEligibility = {
    selected_local_endpoint_send_eligible: eligibleLocal,
    selected_cloud_endpoint_send_eligible: eligibleCloud,
    redistribution_status: captured.redistribution_status
  };
  return { ...item, source, snapshot, eligibility };
}

export async function submitAnalysis(
  pool: Pool,
  rawBody: unknown,
  endpoints: AnalysisEndpointConfig = {}
): Promise<SubmissionResponse> {
  const request = validateRequest(rawBody);
  const submissionId = newId();

  // Resolve and validate every item before any endpoint call (request-level
  // 404/409/422 must not leak partial sends).
  const resolvedItems: ResolvedItem[] = [];
  for (const item of request.items) {
    let source: SourceResponse;
    try {
      source = await getSource(pool, item.source_id);
    } catch (error) {
      mapLookupError(error, 'source_id', item.item_id);
    }
    let snapshot: SourceSnapshotResponse;
    try {
      snapshot = await getSourceSnapshot(pool, item.snapshot_id);
    } catch (error) {
      mapLookupError(error, 'snapshot_id', item.item_id);
    }
    resolvedItems.push(resolveItem(item, source, snapshot));
  }

  const endpointRaw = endpoints[request.endpoint_kind];
  const endpointUrl = endpointRaw ? assertLoopbackEndpointUrl(endpointRaw, request.endpoint_kind) : null;

  const results: SubmissionResultItem[] = [];
  let sentCount = 0;
  let blockedCount = 0;
  let failedCount = 0;

  for (const item of resolvedItems) {
    const eligible =
      request.endpoint_kind === 'local'
        ? item.eligibility.selected_local_endpoint_send_eligible
        : item.eligibility.selected_cloud_endpoint_send_eligible;
    if (!eligible) {
      blockedCount += 1;
      results.push({
        item_id: item.item_id,
        source_id: item.source_id,
        snapshot_id: item.snapshot_id,
        status: 'blocked',
        endpoint_call_attempted: false,
        eligibility: item.eligibility,
        error: `${request.endpoint_kind}_endpoint_not_eligible`
      });
      continue;
    }
    if (endpointUrl === null) {
      failedCount += 1;
      results.push({
        item_id: item.item_id,
        source_id: item.source_id,
        snapshot_id: item.snapshot_id,
        status: 'failed',
        endpoint_call_attempted: false,
        eligibility: item.eligibility,
        error: 'endpoint_error'
      });
      continue;
    }

    // Minimal necessary payload only: raw snapshot content + correlation ids.
    // Deliberately excludes authorization confirmation/effective flags,
    // third-party flags, redistribution evidence/status, metadata and credentials.
    const payload = {
      submission_id: submissionId,
      endpoint_kind: request.endpoint_kind,
      endpoint_label: request.endpoint_label,
      item_id: item.item_id,
      source_id: item.source_id,
      snapshot_id: item.snapshot_id,
      content: item.snapshot.raw_text
    };
    try {
      const response = await fetch(endpointUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        redirect: 'error',
        signal: AbortSignal.timeout(ENDPOINT_TIMEOUT_MS)
      });
      await response.arrayBuffer().catch(() => undefined);
      if (!response.ok) {
        throw new Error(`Endpoint returned HTTP ${response.status}`);
      }
      sentCount += 1;
      results.push({
        item_id: item.item_id,
        source_id: item.source_id,
        snapshot_id: item.snapshot_id,
        status: 'sent',
        endpoint_call_attempted: true,
        eligibility: item.eligibility,
        error: null
      });
    } catch {
      // No retry, no fallback to the other endpoint kind.
      failedCount += 1;
      results.push({
        item_id: item.item_id,
        source_id: item.source_id,
        snapshot_id: item.snapshot_id,
        status: 'failed',
        endpoint_call_attempted: true,
        eligibility: item.eligibility,
        error: 'endpoint_error'
      });
    }
  }

  return {
    submission_id: submissionId,
    endpoint_kind: request.endpoint_kind,
    sent_count: sentCount,
    blocked_count: blockedCount,
    failed_count: failedCount,
    results
  };
}
