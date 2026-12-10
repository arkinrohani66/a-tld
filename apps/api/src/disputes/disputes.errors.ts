import { HttpException } from '@nestjs/common';

/**
 * The exact-message allowlist of Migration #25.
 *
 * Ordering inside `DisputeService`: these messages are answered here first;
 * every other database error goes to the shared `mapDatabaseError`, which owns
 * the global SQLSTATE rules. No SQLSTATE is interpreted in this file.
 */
export interface DisputeFailure {
  status: number;
  code: string;
}

export const DISPUTE_MESSAGE_MAP: ReadonlyMap<string, DisputeFailure> = new Map([
  ['ruling reason is required', { status: 422, code: 'DISPUTE_REASON_REQUIRED' }],
  ['ruling outcome is invalid', { status: 422, code: 'DISPUTE_OUTCOME_INVALID' }],
  ['ruling expected escrow status is required', { status: 422, code: 'DISPUTE_EXPECTED_STATUS_REQUIRED' }],
  ['mfa challenge outcome is invalid', { status: 422, code: 'DISPUTE_CHALLENGE_OUTCOME_INVALID' }],
  ['mfa challenge content hash is invalid', { status: 422, code: 'DISPUTE_CONTENT_HASH_INVALID' }],
  ['mfa challenge ttl is out of range', { status: 422, code: 'DISPUTE_TTL_INVALID' }],
  ['split settlement is not supported yet', { status: 422, code: 'DISPUTE_SPLIT_UNSUPPORTED' }],
  ['trip is not in a disputed escrow state', { status: 409, code: 'DISPUTE_NOT_DISPUTED' }],
  ['escrow row is missing', { status: 503, code: 'DISPUTE_ESCROW_MISSING' }],
  ['dispute status filter is invalid', { status: 422, code: 'DISPUTE_STATUS_INVALID' }],
  ['dispute list limit is out of range', { status: 422, code: 'DISPUTE_LIMIT_INVALID' }],
  ['dispute read authority is required', { status: 403, code: 'DISPUTE_READ_FORBIDDEN' }],
  // Append-only invariants are integrity failures, not caller mistakes: they
  // answer 500 with no database text, whatever the shared mapper would say.
  ['arbitration rulings are append-only', { status: 500, code: 'INTERNAL_ERROR' }],
  ['mfa challenges are append-only', { status: 500, code: 'INTERNAL_ERROR' }],
]);

export const DISPUTE_PRODUCT_MESSAGES: readonly string[] = [...DISPUTE_MESSAGE_MAP.keys()];

export function disputeFailureFor(message: string | undefined | null): DisputeFailure | null {
  if (typeof message !== 'string') {
    return null;
  }
  return DISPUTE_MESSAGE_MAP.get(message) ?? null;
}

export function toHttpException(message: string): HttpException {
  const failure = disputeFailureFor(message);
  if (failure === null) {
    return new HttpException(
      { statusCode: 500, code: 'INTERNAL_ERROR', message: 'an unexpected error occurred' },
      500,
    );
  }
  if (failure.status === 500) {
    return new HttpException(
      { statusCode: 500, code: 'INTERNAL_ERROR', message: 'Internal server error' },
      500,
    );
  }
  return new HttpException(
    { statusCode: failure.status, code: failure.code, message },
    failure.status,
  );
}
