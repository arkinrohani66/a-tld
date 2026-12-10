import { UnprocessableEntityException } from '@nestjs/common';

import { CHANGE_BODY_FIELDS, DEFAULT_HISTORY_LIMIT, MAX_HISTORY_LIMIT } from './config.contract.js';

/**
 * Body and query validation. Every check here runs before the service is
 * reached, so a rejected request performs zero database calls.
 */

function invalid(code: string, message: string): UnprocessableEntityException {
  return new UnprocessableEntityException({ statusCode: 422, code, message });
}

/** An unknown field is a client bug, not something to ignore: it means the caller expected an effect. */
export function assertKnownFields(body: unknown): Record<string, unknown> {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw invalid('PLATFORM_CONFIG_BODY_INVALID', 'the request body is not valid');
  }
  const value = body as Record<string, unknown>;
  for (const key of Object.keys(value)) {
    if (!CHANGE_BODY_FIELDS.has(key)) {
      throw invalid('PLATFORM_CONFIG_BODY_INVALID', 'the request body is not valid');
    }
  }
  return value;
}

/** A basis point value: a JSON integer, never a float and never a numeric string. */
export function assertBps(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw invalid('PLATFORM_CONFIG_RATE_INVALID', `${field} is not a basis-point integer`);
  }
  if (value < 0 || value > 10000) {
    throw invalid('PLATFORM_CONFIG_RATE_INVALID', `${field} is not a basis-point integer`);
  }
  return value;
}

/**
 * The concurrency token is opaque. It is accepted as a bounded string and
 * passed to the database byte-identical; it is never parsed, never wrapped in a
 * Date and never reformatted, because either would drop the microseconds and
 * turn a valid write into a stale one.
 */
export function assertExpectedUpdatedAt(value: unknown): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 64) {
    throw invalid('PLATFORM_CONFIG_VERSION_REQUIRED', 'the expected version is required');
  }
  return value;
}

export function assertReason(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 1000) {
    throw invalid('CONFIG_REASON_REQUIRED', 'a reason of 1 to 1000 characters is required');
  }
  return value;
}

export function assertLimit(value: unknown): number {
  if (value === undefined) {
    return DEFAULT_HISTORY_LIMIT;
  }
  if (typeof value !== 'string' || !/^\d+$/u.test(value)) {
    throw invalid('PLATFORM_CONFIG_LIMIT_INVALID', 'the limit is not valid');
  }
  const limit = Number(value);
  if (limit < 1 || limit > MAX_HISTORY_LIMIT) {
    throw invalid('PLATFORM_CONFIG_LIMIT_INVALID', 'the limit is not valid');
  }
  return limit;
}

/** A cursor is `changedAt|id`, base64url encoded. It is decoded, never interpreted as a time. */
export function decodeCursor(value: unknown): { changedAt: string; id: string } | null {
  if (value === undefined) {
    return null;
  }
  if (typeof value !== 'string' || value.length < 3 || value.length > 200) {
    throw invalid('PLATFORM_CONFIG_CURSOR_INVALID', 'the cursor is not valid');
  }
  const decoded = Buffer.from(value, 'base64url').toString('utf8');
  const separator = decoded.indexOf('|');
  if (separator < 1) {
    throw invalid('PLATFORM_CONFIG_CURSOR_INVALID', 'the cursor is not valid');
  }
  return { changedAt: decoded.slice(0, separator), id: decoded.slice(separator + 1) };
}

export function encodeCursor(changedAt: string, id: string): string {
  return Buffer.from(`${changedAt}|${id}`, 'utf8').toString('base64url');
}
