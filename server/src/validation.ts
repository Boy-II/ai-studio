import { immutableFieldError, invalidField, validationDetail, validationError } from './errors.ts';
import { isUuid } from './utils.ts';

export type JsonObject = Record<string, unknown>;

export interface StringRules {
  minLength?: number;
  maxLength?: number;
  allowEmpty?: boolean;
}

export interface Relationship {
  related_character_id: string | null;
  related_character_name: string;
  relationship: string;
}

export interface ListQuery {
  limit: number;
  offset: number;
}

export function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function expectObject(value: unknown, field = 'body'): JsonObject {
  if (!isPlainObject(value)) {
    invalidField(field, 'Must be a JSON object', 'invalid_type');
  }
  return value;
}

export function assertOnlyKeys(
  obj: JsonObject,
  allowed: readonly string[],
  options: { immutableFields?: Record<string, string> } = {}
): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (allowedSet.has(key)) continue;
    if (options.immutableFields && key in options.immutableFields) {
      immutableFieldError(key, options.immutableFields[key] as string);
    }
    invalidField(key, `Unknown field '${key}'`, 'unknown_field');
  }
}

function checkString(value: string, field: string, rules: StringRules): string {
  if (!rules.allowEmpty && value.trim().length === 0) {
    invalidField(field, 'Must not be empty', 'too_short');
  }
  if (rules.minLength !== undefined && value.length < rules.minLength) {
    invalidField(field, `Must be at least ${rules.minLength} characters long`, 'too_short');
  }
  if (rules.maxLength !== undefined && value.length > rules.maxLength) {
    invalidField(field, `Must be at most ${rules.maxLength} characters long`, 'too_long');
  }
  return value;
}

export function requiredString(obj: JsonObject, field: string, rules: StringRules = {}): string {
  const value = obj[field];
  if (value === undefined || value === null) {
    invalidField(field, 'Field is required', 'required');
  }
  if (typeof value !== 'string') {
    invalidField(field, 'Must be a string', 'invalid_type');
  }
  return checkString(value, field, rules);
}

export function optionalString(
  obj: JsonObject,
  field: string,
  rules: StringRules = {}
): string | undefined {
  const value = obj[field];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    invalidField(field, 'Must be a string', 'invalid_type');
  }
  return checkString(value, field, rules);
}

export function optionalNullableString(
  obj: JsonObject,
  field: string,
  rules: StringRules = {}
): string | null | undefined {
  const value = obj[field];
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') {
    invalidField(field, 'Must be a string or null', 'invalid_type');
  }
  return checkString(value, field, rules);
}

export function requiredBoolean(obj: JsonObject, field: string): boolean {
  const value = obj[field];
  if (value === undefined || value === null) {
    invalidField(field, 'Field is required', 'required');
  }
  if (typeof value !== 'boolean') {
    invalidField(field, 'Must be a boolean', 'invalid_type');
  }
  return value;
}

export function optionalBoolean(obj: JsonObject, field: string, defaultValue: boolean): boolean {
  const value = obj[field];
  if (value === undefined) return defaultValue;
  if (typeof value !== 'boolean') {
    invalidField(field, 'Must be a boolean', 'invalid_type');
  }
  return value;
}

export function requiredUuid(obj: JsonObject, field: string): string {
  const value = obj[field];
  if (value === undefined || value === null) {
    invalidField(field, 'Field is required', 'required');
  }
  if (!isUuid(value)) {
    invalidField(field, 'Must be a UUID string', 'invalid_uuid');
  }
  return value;
}

export function optionalNullableUuid(
  obj: JsonObject,
  field: string
): string | null | undefined {
  const value = obj[field];
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (!isUuid(value)) {
    invalidField(field, 'Must be a UUID string or null', 'invalid_uuid');
  }
  return value;
}

export function requiredObject(obj: JsonObject, field: string): JsonObject {
  const value = obj[field];
  if (value === undefined || value === null) {
    invalidField(field, 'Field is required', 'required');
  }
  if (!isPlainObject(value)) {
    invalidField(field, 'Must be a JSON object', 'invalid_type');
  }
  return value;
}

export function optionalObject(obj: JsonObject, field: string): JsonObject {
  const value = obj[field];
  if (value === undefined) return {};
  if (!isPlainObject(value)) {
    invalidField(field, 'Must be a JSON object', 'invalid_type');
  }
  return value;
}

export function validateFixedAppearance(value: unknown, field: string): Record<string, string> {
  if (!isPlainObject(value)) {
    invalidField(field, 'Must be a non-empty JSON object of fixed appearance attributes', 'invalid_type');
  }
  const entries = Object.entries(value);
  if (entries.length === 0) {
    invalidField(field, 'Must contain at least one fixed appearance attribute', 'too_short');
  }
  const result: Record<string, string> = {};
  for (const [key, entryValue] of entries) {
    if (key.trim().length === 0) {
      invalidField(field, 'Attribute names must not be empty', 'invalid_key');
    }
    if (typeof entryValue !== 'string' || entryValue.trim().length === 0) {
      invalidField(`${field}.${key}`, 'Attribute value must be a non-empty string', 'invalid_type');
    }
    result[key] = entryValue;
  }
  return result;
}

export function validateRelationships(value: unknown, field = 'relationships'): Relationship[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    invalidField(field, 'Must be an array', 'invalid_type');
  }
  return value.map((entry, index) => {
    const itemField = `${field}[${index}]`;
    const item = expectObject(entry, itemField);
    assertOnlyKeys(item, ['related_character_id', 'related_character_name', 'relationship']);
    const relationship = requiredString(item, 'relationship', { maxLength: 4000 });
    const relatedName = requiredString(item, 'related_character_name', { maxLength: 500 });
    let relatedId: string | null = null;
    if (item.related_character_id !== undefined && item.related_character_id !== null) {
      if (!isUuid(item.related_character_id)) {
        invalidField(`${itemField}.related_character_id`, 'Must be a UUID string or null', 'invalid_uuid');
      }
      relatedId = item.related_character_id;
    }
    return {
      related_character_id: relatedId,
      related_character_name: relatedName,
      relationship
    };
  });
}

export function validateUuidPathParam(value: string, field: string): string {
  if (!isUuid(value)) {
    invalidField(field, 'Must be a UUID string', 'invalid_uuid');
  }
  return value;
}

export function parseListQuery(params: URLSearchParams): ListQuery {
  const rawLimit = params.get('limit');
  const rawOffset = params.get('offset');
  let limit = 100;
  let offset = 0;
  if (rawLimit !== null) {
    if (!/^\d+$/.test(rawLimit)) {
      invalidField('query.limit', 'Must be a positive integer', 'invalid_value');
    }
    limit = Number(rawLimit);
    if (limit < 1 || limit > 500) {
      invalidField('query.limit', 'Must be between 1 and 500', 'out_of_range');
    }
  }
  if (rawOffset !== null) {
    if (!/^\d+$/.test(rawOffset)) {
      invalidField('query.offset', 'Must be a non-negative integer', 'invalid_value');
    }
    offset = Number(rawOffset);
  }
  return { limit, offset };
}

export function validateBodyIsObject(body: unknown): JsonObject {
  if (!isPlainObject(body)) {
    throw validationError([validationDetail('body', 'invalid_type', 'Request body must be a JSON object')]);
  }
  return body;
}
