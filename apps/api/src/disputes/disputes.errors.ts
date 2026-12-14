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
  bodyMessage: string;
}

const INTERNAL_BODY = 'Internal server error';

export const DISPUTE_MESSAGE_MAP: ReadonlyMap<string, DisputeFailure> = new Map([
  ['ruling reason is required', { status: 422, code: 'DISPUTE_REASON_REQUIRED', bodyMessage: 'ruling reason is required' }],
  ['ruling outcome is invalid', { status: 422, code: 'DISPUTE_OUTCOME_INVALID', bodyMessage: 'ruling outcome is invalid' }],
  [
    'ruling expected escrow status is required',
    { status: 422, code: 'DISPUTE_EXPECTED_STATUS_REQUIRED', bodyMessage: 'ruling expected escrow status is required' },
  ],
  [
    'mfa challenge outcome is invalid',
    { status: 422, code: 'DISPUTE_CHALLENGE_OUTCOME_INVALID', bodyMessage: 'mfa challenge outcome is invalid' },
  ],
  [
    'mfa challenge content hash is invalid',
    { status: 422, code: 'DISPUTE_CONTENT_HASH_INVALID', bodyMessage: 'mfa challenge content hash is invalid' },
  ],
  [
    'mfa challenge ttl is out of range',
    { status: 422, code: 'DISPUTE_TTL_INVALID', bodyMessage: 'mfa challenge ttl is out of range' },
  ],
  [
    'split settlement is not supported yet',
    { status: 422, code: 'DISPUTE_SPLIT_UNSUPPORTED', bodyMessage: 'split settlement is not supported yet' },
  ],
  [
    'trip is not in a disputed escrow state',
    { status: 409, code: 'DISPUTE_NOT_DISPUTED', bodyMessage: 'trip is not in a disputed escrow state' },
  ],
  ['escrow row is missing', { status: 503, code: 'DISPUTE_ESCROW_MISSING', bodyMessage: 'escrow row is missing' }],
  [
    'dispute status filter is invalid',
    { status: 422, code: 'DISPUTE_STATUS_INVALID', bodyMessage: 'dispute status filter is invalid' },
  ],
  [
    'dispute list limit is out of range',
    { status: 422, code: 'DISPUTE_LIMIT_INVALID', bodyMessage: 'dispute list limit is out of range' },
  ],
  [
    'dispute read authority is required',
    { status: 403, code: 'DISPUTE_READ_FORBIDDEN', bodyMessage: 'dispute read authority is required' },
  ],
  ['arbitration rulings are append-only', { status: 500, code: 'INTERNAL_ERROR', bodyMessage: INTERNAL_BODY }],
  ['mfa challenges are append-only', { status: 500, code: 'INTERNAL_ERROR', bodyMessage: INTERNAL_BODY }],
]);

export const DISPUTE_PRODUCT_MESSAGES: readonly string[] = [...DISPUTE_MESSAGE_MAP.keys()];

export function disputeFailureFor(message: string | undefined | null): DisputeFailure | null {
  if (typeof message !== 'string') {
    return null;
  }
  return DISPUTE_MESSAGE_MAP.get(message) ?? null;
}

export function toHttpException(message: string): HttpException {
  const failure: DisputeFailure = disputeFailureFor(message) ?? {
    status: 500,
    code: 'INTERNAL_ERROR',
    bodyMessage: INTERNAL_BODY,
  };
  return new HttpException(
    { statusCode: failure.status, code: failure.code, message: failure.bodyMessage },
    failure.status,
  );
}
