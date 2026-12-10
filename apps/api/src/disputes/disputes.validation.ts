import { HttpException } from '@nestjs/common';

import {
  DISPUTE_STATUS_FILTERS,
  type ChallengeBody,
  type DisputeStatusFilter,
  type RulingBody,
  RULING_OUTCOMES,
  type RulingOutcome,
} from './disputes.contract.js';

/**
 * Body and query validation. Everything here rejects before a database call,
 * so a malformed request never reaches an RPC and never learns a database
 * message. The database repeats the same rules; that is defence in depth, not
 * a second source of truth.
 */

const HEX64 = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function invalid(code: string, message: string): HttpException {
  return new HttpException({ statusCode: 422, code, message }, 422);
}

function asRecord(body: unknown): Record<string, unknown> {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw invalid('DISPUTE_INVALID_BODY', 'the request body must be an object');
  }
  return body as Record<string, unknown>;
}

function assertOnly(value: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw invalid('DISPUTE_UNKNOWN_FIELD', `unknown field: ${key}`);
    }
  }
}

export function assertOutcome(value: unknown): RulingOutcome {
  if (typeof value !== 'string' || !(RULING_OUTCOMES as readonly string[]).includes(value)) {
    throw invalid('DISPUTE_OUTCOME_INVALID', 'outcome is not a supported ruling');
  }
  return value as RulingOutcome;
}

export function assertReason(value: unknown): string {
  if (typeof value !== 'string') {
    throw invalid('DISPUTE_REASON_REQUIRED', 'a reason is required');
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 1000) {
    throw invalid('DISPUTE_REASON_REQUIRED', 'a reason of at most 1000 characters is required');
  }
  return trimmed;
}

export function assertContentHash(value: unknown): string {
  if (typeof value !== 'string' || !HEX64.test(value)) {
    throw invalid('DISPUTE_CONTENT_HASH_INVALID', 'the content hash must be 64 lowercase hex characters');
  }
  return value;
}

export function assertChallengeId(value: unknown): string {
  if (typeof value !== 'string' || !UUID.test(value)) {
    throw invalid('DISPUTE_CHALLENGE_ID_REQUIRED', 'the MFA challenge id is required');
  }
  return value;
}

export function assertExpectedEscrowStatus(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw invalid('DISPUTE_EXPECTED_STATUS_REQUIRED', 'the expected escrow status is required');
  }
  return value;
}

export function assertTtl(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw invalid('DISPUTE_TTL_INVALID', 'ttlSeconds must be an integer');
  }
  if (value < 30 || value > 900) {
    throw invalid('DISPUTE_TTL_INVALID', 'ttlSeconds must be between 30 and 900');
  }
  return value;
}

export function assertLimit(value: unknown): number {
  if (value === undefined) {
    return 25;
  }
  if (typeof value !== 'string' || !/^\d+$/.test(value)) {
    throw invalid('DISPUTE_LIMIT_INVALID', 'limit must be an integer between 1 and 100');
  }
  const parsed = Number.parseInt(value, 10);
  if (parsed < 1 || parsed > 100) {
    throw invalid('DISPUTE_LIMIT_INVALID', 'limit must be an integer between 1 and 100');
  }
  return parsed;
}

export function assertStatusFilter(value: unknown): DisputeStatusFilter {
  if (value === undefined) {
    return 'open';
  }
  if (typeof value !== 'string' || !(DISPUTE_STATUS_FILTERS as readonly string[]).includes(value)) {
    throw invalid('DISPUTE_STATUS_INVALID', 'status must be one of open, final or all');
  }
  return value as DisputeStatusFilter;
}

export function assertCursor(value: unknown): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string' || value.length === 0) {
    throw invalid('DISPUTE_CURSOR_INVALID', 'cursor must be the opaque string from the previous page');
  }
  return value;
}

export function assertChallengeBody(body: unknown): ChallengeBody {
  const value = asRecord(body);
  assertOnly(value, ['intendedOutcome', 'contentHash', 'ttlSeconds']);
  return {
    intendedOutcome: assertOutcome(value.intendedOutcome),
    contentHash: assertContentHash(value.contentHash),
    ttlSeconds: assertTtl(value.ttlSeconds),
  };
}

export function assertRulingBody(body: unknown): RulingBody {
  const value = asRecord(body);
  assertOnly(value, ['outcome', 'reason', 'challengeId', 'expectedEscrowStatus', 'contentHash']);
  const outcome = assertOutcome(value.outcome);
  const challengeId = outcome === 'kept_in_dispute' ? null : assertChallengeId(value.challengeId);
  return {
    outcome,
    reason: assertReason(value.reason),
    challengeId,
    expectedEscrowStatus: assertExpectedEscrowStatus(value.expectedEscrowStatus),
    contentHash: assertContentHash(value.contentHash),
  };
}
