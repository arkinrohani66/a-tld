import {
  ConflictException,
  ForbiddenException,
  HttpException,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';

/**
 * Database refusals from Migration #21, mapped to the HTTP answer the client
 * needs. The allowlist is exact: a database message that is not named here can
 * never become a 409 by accident, and anything unknown stays a sanitized 500.
 */

interface Failure {
  code: string;
  message: string;
}

/**
 * 23514 check violations that name a delivery rule. The code is the database
 * message itself, upper-cased, so a client can branch on it without reading
 * prose.
 */
const CHECK_RULES: Readonly<Record<string, string>> = {
  delivery_photo_required_before_completion: 'DELIVERY_PHOTO_REQUIRED_BEFORE_COMPLETION',
  delivery_confirmation_required_before_completion: 'DELIVERY_CONFIRMATION_REQUIRED_BEFORE_COMPLETION',
  'laden_ticket_required_before_completion': 'LADEN_TICKET_REQUIRED_BEFORE_COMPLETION',
  'invalid transition': 'INVALID_TRANSITION',
};

const WEIGHT_LOCK_MESSAGE =
  'weight columns are derived from weighbridge tickets and cannot be written directly';
const DENIED_MESSAGE = 'trip writes are not allowed for this role';
const MFA_CHECK_MESSAGE =
  'new row for relation "arbitration_rulings" violates check constraint "arbitration_rulings_release_requires_mfa"';

const CHECK_MESSAGES: Readonly<Record<string, string>> = {
  delivery_photo_required_before_completion: 'a delivery photo is required before completion',
  delivery_confirmation_required_before_completion:
    'a delivery confirmation recorded after the photo is required before completion',
  'laden_ticket_required_before_completion': 'a laden weighbridge ticket is required before completion',
  'invalid transition': 'the trip is not in a state that allows this call',
};

const UNIQUE_CODES: ReadonlySet<string> = new Set(['23505']);

function isRefusal(value: unknown): value is Failure {
  if (typeof value !== 'object' || value === null) {
    return false;
  }

  const candidate = value as { code?: unknown; message?: unknown };
  return typeof candidate.code === 'string' && typeof candidate.message === 'string';
}

export function mapDeliveryDatabaseError(error: unknown): HttpException {
  if (error instanceof HttpException) {
    return error;
  }

  if (!isRefusal(error)) {
    return new InternalServerErrorException({
      code: 'INTERNAL_ERROR',
      message: 'Internal server error',
    });
  }

  const { code, message } = error;

  if (code === '42501') {
    if (message === DENIED_MESSAGE) {
      return new ForbiddenException({ code: 'TRIP_WRITE_FORBIDDEN', message: DENIED_MESSAGE });
    }

    return new ForbiddenException({
      code: 'FORBIDDEN',
      message: 'You are not allowed to perform this action',
    });
  }

  if (code === '23514' || code === '23502') {
    if (message === WEIGHT_LOCK_MESSAGE) {
      return new ConflictException({ code: 'WEIGHT_NOT_WRITABLE', message: WEIGHT_LOCK_MESSAGE });
    }

    const rule = CHECK_RULES[message];

    if (rule !== undefined) {
      return new ConflictException({ code: rule, message: CHECK_MESSAGES[message] ?? message });
    }

    if (message === MFA_CHECK_MESSAGE) {
      return new ConflictException({
        code: 'ARBITRATION_MFA_REQUIRED',
        message: 'release_approved requires a verified second factor',
      });
    }

    return new ConflictException({
      code: 'DELIVERY_RULE_VIOLATED',
      message: 'the request violates a delivery rule',
    });
  }

  if (code === '23503') {
    return new NotFoundException({ code: 'TRIP_NOT_FOUND', message: 'the trip does not exist' });
  }

  if (UNIQUE_CODES.has(code)) {
    return new ConflictException({ code: 'CONFLICT', message: 'the record already exists' });
  }

  if (code === 'PGRST116') {
    return new NotFoundException({ code: 'TRIP_NOT_FOUND', message: 'the trip does not exist' });
  }

  return new InternalServerErrorException({
    code: 'INTERNAL_ERROR',
    message: 'Internal server error',
  });
}
