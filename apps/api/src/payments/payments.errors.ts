import { HttpException } from '@nestjs/common';

/**
 * The exact allowlist between the database messages of Migration #22 and the
 * HTTP answer.
 *
 * The mapping is a keyed lookup, never a substring match: a message that is not
 * a key here cannot become a 4xx by accident, and an unknown failure stays a
 * sanitized 500. `message` in the response is always the stable text written
 * here, never the driver's.
 */

export interface PspFailure {
  status: number;
  code: string;
  message: string;
}

/** Database message -> the answer the PSP receives. Keys are the exact texts. */
export const PSP_MESSAGE_MAP: ReadonlyMap<string, PspFailure> = new Map<string, PspFailure>([
  [
    'psp webhook secret is not configured',
    {
      status: 503,
      code: 'PSP_WEBHOOK_NOT_CONFIGURED',
      message: 'the payment webhook is not configured',
    },
  ],
  [
    'psp webhook signature verification failed',
    { status: 400, code: 'SIGNATURE_INVALID', message: 'the webhook signature does not match the body' },
  ],
  [
    'psp webhook signature timestamp outside the allowed window',
    { status: 400, code: 'SIGNATURE_TIMESTAMP_INVALID', message: 'the webhook timestamp is outside the allowed window' },
  ],
  [
    'psp event payload is invalid',
    { status: 422, code: 'PSP_EVENT_PAYLOAD_INVALID', message: 'the event payload is not valid' },
  ],
  [
    'psp event target was not found',
    { status: 404, code: 'PSP_EVENT_TARGET_NOT_FOUND', message: 'the escrow or trip was not found' },
  ],
  [
    'escrow amount does not match the trip gross amount',
    { status: 422, code: 'ESCROW_AMOUNT_MISMATCH', message: 'the amount does not match the escrow' },
  ],
  [
    'illegal escrow transition',
    { status: 409, code: 'ESCROW_STATE_CONFLICT', message: 'the escrow is not in a state that allows this event' },
  ],
  [
    // #22 raises this with SQLSTATE 55000, which is not access control; the
    // exact text is the only key, so it becomes a 503 rather than a sanitised 500.
    'platform config row is missing',
    { status: 503, code: 'PLATFORM_CONFIG_MISSING', message: 'the platform configuration is not available' },
  ],
  [
    'split settlement is not supported yet',
    { status: 409, code: 'SPLIT_SETTLEMENT_UNSUPPORTED', message: 'split settlement is not supported yet' },
  ],
  [
    // The exact text #22's invariant raises; the brief's short label is the code.
    'resolving a disputed escrow requires an arbitrator ruling and verified MFA',
    {
      status: 409,
      code: 'ARBITRATION_RULING_REQUIRED',
      message: 'settling a dispute requires an arbitrator ruling and verified MFA',
    },
  ],
]);

const INTERNAL_FAILURE: PspFailure = {
  status: 500,
  code: 'INTERNAL_ERROR',
  message: 'Internal server error',
};

const FORBIDDEN_FAILURE: PspFailure = {
  status: 403,
  code: 'FORBIDDEN',
  message: 'You are not allowed to perform this action',
};

interface DatabaseRefusal {
  code: string;
  message: string;
}

function isRefusal(value: unknown): value is DatabaseRefusal {
  if (typeof value !== 'object' || value === null) {
    return false;
  }

  const candidate = value as { code?: unknown; message?: unknown };

  return typeof candidate.code === 'string' && typeof candidate.message === 'string';
}

/**
 * One exception for every entry: the allowlist owns the status, and the body is
 * always `{code, message}`. Building the HttpException generically keeps the
 * table the single source of truth, so adding an entry never needs a new branch
 * here and no status is special.
 */
function exceptionFor(failure: PspFailure): HttpException {
  return new HttpException({ code: failure.code, message: failure.message }, failure.status);
}

export function mapPspMessage(message: string): HttpException | null {
  const failure = PSP_MESSAGE_MAP.get(message);

  return failure === undefined ? null : exceptionFor(failure);
}

/**
 * A 42501 that is not one of the known product messages is access control: the
 * webhook runs as `anon`, so a policy change that stops it must read as 403,
 * not as a 500 that hides the cause.
 */
export function mapPspDatabaseError(error: unknown): HttpException {
  if (error instanceof HttpException) {
    return error;
  }

  if (!isRefusal(error)) {
    return exceptionFor(INTERNAL_FAILURE);
  }

  const known = mapPspMessage(error.message);

  if (known !== null) {
    return known;
  }

  if (error.code === '42501') {
    return exceptionFor(FORBIDDEN_FAILURE);
  }

  return exceptionFor(INTERNAL_FAILURE);
}
