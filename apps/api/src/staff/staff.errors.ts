import { HttpException } from '@nestjs/common';

/**
 * The exact allowlist between the review RPCs of Migration #23 and the HTTP
 * answer. Keys are matched on the whole message — never a prefix, never a
 * substring — so a new database message cannot become a 4xx by accident and an
 * unmapped failure stays the generic answer for its SQLSTATE.
 */
export interface StaffFailure {
  status: number;
  code: string;
  message: string;
}

const entry = (status: number, code: string, message: string): StaffFailure => ({ status, code, message });

export const STAFF_MESSAGE_MAP: ReadonlyMap<string, StaffFailure> = new Map<string, StaffFailure>([
  ['staff review requires an authenticated user', entry(401, 'UNAUTHENTICATED', 'authentication is required')],
  ['staff role is required to review records', entry(403, 'STAFF_ROLE_REQUIRED', 'a staff role is required')],
  ['staff cannot review their own record', entry(403, 'STAFF_SELF_REVIEW_FORBIDDEN', 'staff cannot review their own record')],
  ['staff cannot review their own fleet record', entry(403, 'STAFF_SELF_REVIEW_FORBIDDEN', 'staff cannot review their own record')],
  ['kyc record was not found', entry(404, 'KYC_RECORD_NOT_FOUND', 'the KYC record was not found')],
  ['fleet review target was not found', entry(404, 'FLEET_TARGET_NOT_FOUND', 'the fleet record was not found')],
  ['kyc review decision is invalid', entry(422, 'KYC_DECISION_INVALID', 'the decision is not valid')],
  ['fleet review decision is invalid', entry(422, 'FLEET_DECISION_INVALID', 'the decision is not valid')],
  ['fleet review target type is invalid', entry(422, 'FLEET_TARGET_TYPE_INVALID', 'the target type is not valid')],
  ['review reason is required', entry(422, 'REVIEW_REASON_REQUIRED', 'a reason is required')],
  ['kyc record cannot be reviewed from this status', entry(409, 'KYC_STATUS_CONFLICT', 'the record is not in a reviewable state')],
  ['fleet record cannot be reviewed from this status', entry(409, 'FLEET_STATUS_CONFLICT', 'the record is not in a reviewable state')],
]);

export function staffFailureFor(message: string | undefined): StaffFailure | null {
  if (message === undefined) {
    return null;
  }
  return STAFF_MESSAGE_MAP.get(message) ?? null;
}

export function toHttpException(message: string | undefined): HttpException {
  const failure = staffFailureFor(message);
  const status = failure?.status ?? 500;
  return new HttpException(
    {
      statusCode: status,
      code: failure?.code ?? 'INTERNAL_ERROR',
      message: failure?.message ?? 'Internal server error',
    },
    status,
  );
}

export const KYC_NOT_FOUND: StaffFailure = entry(404, 'KYC_RECORD_NOT_FOUND', 'the KYC record was not found');
export const FLEET_NOT_FOUND: StaffFailure = entry(404, 'FLEET_TARGET_NOT_FOUND', 'the fleet record was not found');

/** One builder for both 404s so a hidden row and a missing row cannot differ. */
export function notFound(failure: StaffFailure): HttpException {
  return new HttpException(
    { statusCode: failure.status, code: failure.code, message: failure.message },
    failure.status,
  );
}
