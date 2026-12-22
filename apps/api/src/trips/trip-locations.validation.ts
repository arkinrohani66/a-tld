import { UnprocessableEntityException } from '@nestjs/common';

/**
 * Validation for the trip-location endpoints. The database is the authority for
 * who may report (the guard trigger) and who may read (RLS); this file only
 * makes sure the body is well formed and a coordinate is a real one.
 */

export interface CreateLocationPayload {
  latitude: number;
  longitude: number;
  accuracyM: number | null;
  headingDeg: number | null;
  speedMps: number | null;
  recordedAt: string | null;
}

function fail(message: string, field: string | null, code = 'VALIDATION_ERROR'): never {
  throw new UnprocessableEntityException({ code, message, field });
}

function requireObject(body: unknown): Record<string, unknown> {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    fail('request body must be an object', null, 'INVALID_BODY');
  }

  return body as Record<string, unknown>;
}

const CREATE_LOCATION_FIELDS = [
  'latitude',
  'longitude',
  'accuracyM',
  'headingDeg',
  'speedMps',
  'recordedAt',
] as const;

function rejectUnknownFields(body: Record<string, unknown>): void {
  for (const key of Object.keys(body)) {
    if (!(CREATE_LOCATION_FIELDS as readonly string[]).includes(key)) {
      fail(`${key} is not a writable field`, key, 'UNKNOWN_FIELD');
    }
  }
}

function requireFiniteNumber(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail(`${field} must be a number`, field);
  }

  return value;
}

function optionalFiniteNumber(value: unknown, field: string): number | null {
  if (value === null || value === undefined) {
    return null;
  }

  return requireFiniteNumber(value, field);
}

export function parseCreateLocation(body: unknown): CreateLocationPayload {
  const input = requireObject(body);
  rejectUnknownFields(input);

  const latitude = requireFiniteNumber(input['latitude'], 'latitude');
  const longitude = requireFiniteNumber(input['longitude'], 'longitude');

  if (latitude < -90 || latitude > 90) {
    fail('latitude must be between -90 and 90', 'latitude');
  }
  if (longitude < -180 || longitude > 180) {
    fail('longitude must be between -180 and 180', 'longitude');
  }

  const headingDeg = optionalFiniteNumber(input['headingDeg'], 'headingDeg');
  if (headingDeg !== null && (headingDeg < 0 || headingDeg >= 360)) {
    fail('headingDeg must be in [0, 360)', 'headingDeg');
  }

  const speedMps = optionalFiniteNumber(input['speedMps'], 'speedMps');
  if (speedMps !== null && speedMps < 0) {
    fail('speedMps must be non-negative', 'speedMps');
  }

  const accuracyM = optionalFiniteNumber(input['accuracyM'], 'accuracyM');
  if (accuracyM !== null && accuracyM < 0) {
    fail('accuracyM must be non-negative', 'accuracyM');
  }

  const rawRecordedAt = input['recordedAt'];
  let recordedAt: string | null = null;
  if (rawRecordedAt !== null && rawRecordedAt !== undefined) {
    if (typeof rawRecordedAt !== 'string' || Number.isNaN(Date.parse(rawRecordedAt))) {
      fail('recordedAt must be an ISO-8601 timestamp', 'recordedAt');
    }
    recordedAt = rawRecordedAt;
  }

  return { latitude, longitude, accuracyM, headingDeg, speedMps, recordedAt };
}
