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
// B accepts string | null: store a JSON string scalar or JSON null. The A
// fixture default `{}` represents "no evidence" and maps to null.
// ---------------------------------------------------------------------------

export function packRedistributionEvidence(evidence: string | null): string {
  return JSON.stringify(evidence);
}

export function unpackRedistributionEvidence(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string') return raw;
  if (isPlainObject(raw) && Object.keys(raw).length === 0) return null;
  throw unmappableValueError(
    'redistribution_authorization_evidence',
    'sources.redistribution_evidence contains a non-string evidence object that cannot losslessly map to the string|null API field'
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
