export interface ValidationDetail {
  field: string;
  code: string;
  message: string;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: ValidationDetail[];

  constructor(status: number, code: string, message: string, details: ValidationDetail[] = []) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function validationDetail(field: string, code: string, message: string): ValidationDetail {
  return { field, code, message };
}

export function validationError(details: ValidationDetail[], message = 'Request validation failed'): ApiError {
  return new ApiError(400, 'validation_error', message, details);
}

export function invalidField(field: string, message: string, code = 'invalid_value'): never {
  throw validationError([validationDetail(field, code, message)]);
}

export function immutableFieldError(field: string, message: string): never {
  throw validationError([validationDetail(field, 'immutable_field', message)]);
}

export function notFoundError(resource: string, id: string): ApiError {
  return new ApiError(404, 'not_found', `${resource} not found`, [
    validationDetail(resource, 'not_found', `${resource} with id '${id}' was not found`)
  ]);
}

export function conflictError(message: string): ApiError {
  return new ApiError(409, 'conflict', message);
}

export function unmappableValueError(field: string, message: string): ApiError {
  return new ApiError(409, 'unmappable_value', message, [
    validationDetail(field, 'unmappable_value', message)
  ]);
}

export function authorizationInheritanceForbiddenError(field: string, message: string): ApiError {
  return new ApiError(422, 'authorization_inheritance_forbidden', message, [
    validationDetail(field, 'authorization_inheritance_forbidden', message)
  ]);
}

export function blockedUntilDbaError(field: string, message: string): ApiError {
  return new ApiError(501, 'blocked_pending_dba', message, [
    validationDetail(field, 'blocked_pending_dba', message)
  ]);
}
