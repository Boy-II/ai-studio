import { unmappableValueError } from './errors.ts';

export const B_METADATA_KEY = '__ai_studio_b_v1';

export type JsonObject = Record<string, unknown>;

export function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// sources: B metadata + raw authorization checkbox state.
// After 0006, source_reference and source_snapshots.captured_source have their
// own columns. A's `sources.metadata` still preserves B user metadata and the
// raw authorization_confirmed_by_boyi flag (A personal_authorized must stay
// false for third_party_auto_crawl by A CHECK).
// Legacy A fixture rows use `sources.metadata` as plain metadata and read as
// legacy rows (raw flag null -> use personal_authorized).
// ---------------------------------------------------------------------------

export function packSourceMetadata(
  metadata: JsonObject,
  authorizationConfirmedByBoyi: boolean
): string {
  return JSON.stringify({
    [B_METADATA_KEY]: {
      version: 1,
      authorization_confirmed_by_boyi: authorizationConfirmedByBoyi
    },
    metadata
  });
}

export function unpackSourceMetadata(raw: unknown): {
  metadata: JsonObject;
  authorization_confirmed_by_boyi: boolean | null;
} {
  if (isPlainObject(raw)) {
    const marker = raw[B_METADATA_KEY];
    if (isPlainObject(marker) && marker.version === 1 && isPlainObject(raw.metadata)) {
      const rawConfirmed = marker.authorization_confirmed_by_boyi;
      if (rawConfirmed !== undefined && typeof rawConfirmed !== 'boolean') {
        throw unmappableValueError(
          'authorization_confirmed_by_boyi',
          'Stored server mapping contains a non-boolean authorization_confirmed_by_boyi'
        );
      }
      return {
        metadata: raw.metadata,
        authorization_confirmed_by_boyi: rawConfirmed ?? null
      };
    }
    return {
      metadata: raw,
      authorization_confirmed_by_boyi: null
    };
  }
  if (raw === null || raw === undefined) {
    return {
      metadata: {},
      authorization_confirmed_by_boyi: null
    };
  }
  throw unmappableValueError('metadata', 'sources.metadata is not a JSON object');
}

// ---------------------------------------------------------------------------
// sources.redistribution_evidence is `jsonb NOT NULL DEFAULT '{}'` in A.
// Canonical shape aligns C 022d83d: { reference: non-empty string <=2000,
// allows_redistribution: boolean } | null. `{}`/JSON null -> no evidence
// (not_evaluated). Legacy string scalars are accepted/mapped as allowed
// evidence for backward compatibility (legacy surface fields remain).
// Redistribution status is independent from endpoint send eligibility.
// ---------------------------------------------------------------------------

export interface RedistributionEvidence {
  reference: string;
  allows_redistribution: boolean;
}

export type RedistributionStatus = 'allowed' | 'denied' | 'not_evaluated';

export interface UnpackedRedistributionEvidence {
  evidence: RedistributionEvidence | null;
  status: RedistributionStatus;
  legacy_reference: string | null;
}

export function packRedistributionEvidence(evidence: RedistributionEvidence | null): string {
  return JSON.stringify(evidence ?? {});
}

export function unpackRedistributionEvidence(raw: unknown): UnpackedRedistributionEvidence {
  if (raw === null || raw === undefined) {
    return { evidence: null, status: 'not_evaluated', legacy_reference: null };
  }
  if (typeof raw === 'string') {
    if (raw.trim().length === 0) {
      return { evidence: null, status: 'not_evaluated', legacy_reference: null };
    }
    if (raw.length > 2000) {
      throw unmappableValueError(
        'redistribution_authorization_evidence',
        'Legacy redistribution evidence reference exceeds 2000 characters'
      );
    }
    const legacyEvidence: RedistributionEvidence = {
      reference: raw,
      allows_redistribution: true
    };
    return { evidence: legacyEvidence, status: 'allowed', legacy_reference: raw };
  }
  if (isPlainObject(raw)) {
    if (Object.keys(raw).length === 0) {
      return { evidence: null, status: 'not_evaluated', legacy_reference: null };
    }
    const keys = Object.keys(raw).sort();
    if (
      keys.length === 2 &&
      keys[0] === 'allows_redistribution' &&
      keys[1] === 'reference' &&
      typeof raw.reference === 'string' &&
      raw.reference.trim().length > 0 &&
      raw.reference.length <= 2000 &&
      typeof raw.allows_redistribution === 'boolean'
    ) {
      const evidence: RedistributionEvidence = {
        reference: raw.reference,
        allows_redistribution: raw.allows_redistribution
      };
      return {
        evidence,
        status: evidence.allows_redistribution ? 'allowed' : 'denied',
        legacy_reference: evidence.reference
      };
    }
  }
  throw unmappableValueError(
    'redistribution_authorization_evidence',
    'sources.redistribution_evidence contains an unsupported object shape; expected {reference, allows_redistribution} or legacy string/null/{}'
  );
}

// ---------------------------------------------------------------------------
// costume_versions: A requires a non-empty version `name` and has no `label`
// column. The B nullable label is stored in the linked `asset_versions.payload`
// (jsonb, additive key `b_label`), while A's `name` stays non-empty. Fixture
// rows without the key map to label = null.
// ---------------------------------------------------------------------------

export function unpackCostumeVersionLabel(payload: unknown): string | null {
  if (!isPlainObject(payload)) return null;
  if (!Object.prototype.hasOwnProperty.call(payload, 'b_label')) return null;
  const value = payload.b_label;
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') {
    throw unmappableValueError('label', 'Stored costume version payload has a non-string b_label');
  }
  return value;
}
