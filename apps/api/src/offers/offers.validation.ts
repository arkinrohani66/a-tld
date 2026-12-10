import { UnprocessableEntityException } from '@nestjs/common';
import { TldDomainError, moneyFromJSON } from '@tld/contracts';

/**
 * Validation for the offer endpoints. The database is the authority for
 * eligibility (KYC, vehicle approval, load status, matching); this file only
 * makes sure the request is well formed before it reaches PostgREST, so a bad
 * body never becomes a 500.
 */

export const MAX_OFFER_MESSAGE_LENGTH = 500;

export interface CreateOfferPayload {
  vehicleId: string;
  trailerId: string | null;
  /** Canonical decimal string: `public.offers.amount_irr` is bigint. */
  amountIrr: string;
  message: string | null;
}

function fail(message: string, field: string | null, code = 'VALIDATION_ERROR'): never {
  throw new UnprocessableEntityException({ code, message, field });
}

function requireObject(body: unknown): Record<string, unknown> {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    fail('request body must be an object', null);
  }

  return body as Record<string, unknown>;
}

function rejectUnknownFields(body: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) {
      fail(`${key} is not a writable field`, key);
    }
  }
}

function requireUuid(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    fail(`${field} is required`, field);
  }

  const trimmed = value.trim();
  const shape = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

  if (!shape.test(trimmed)) {
    fail(`${field} must be a uuid`, field);
  }

  return trimmed;
}

function optionalUuid(value: unknown, field: string): string | null {
  if (value === undefined || value === null) {
    return null;
  }

  return requireUuid(value, field);
}

/**
 * `amount` arrives as a positive integer in rials, either as a JSON number or a
 * decimal string. The parse step is the shared `moneyFromJSON` helper, the same
 * one the loads path uses, so both endpoints accept and reject exactly the same
 * strings; the offer rule `amount > 0` is applied on top of it.
 */
export function parseOfferAmount(value: unknown): bigint {
  if (value === undefined || value === null) {
    fail('amount is required', 'amount');
  }

  try {
    return moneyFromJSON({ amount: String(value), currency: 'irr' as never }).amount;
  } catch (error) {
    if (error instanceof TldDomainError) {
      fail('amount must be a canonical non-negative integer string within the database range', 'amount');
    }

    fail('amount is not a valid amount', 'amount');
  }
}

function requireAmount(value: unknown): string {
  const amount = parseOfferAmount(value);

  if (amount <= 0n) {
    fail('amount must be greater than zero', 'amount');
  }

  return amount.toString();
}

function optionalMessage(value: unknown): string | null {
  if (value === undefined || value === null) {
    return null;
  }

  if (typeof value !== 'string') {
    fail('message must be a string', 'message');
  }

  const trimmed = value.trim();

  if (trimmed.length === 0) {
    return null;
  }

  if (trimmed.length > MAX_OFFER_MESSAGE_LENGTH) {
    fail(`message must be at most ${MAX_OFFER_MESSAGE_LENGTH} characters`, 'message');
  }

  return trimmed;
}

const CREATE_OFFER_FIELDS = ['vehicleId', 'trailerId', 'amount', 'message'] as const;

export function parseCreateOffer(body: unknown): CreateOfferPayload {
  const value = requireObject(body);
  rejectUnknownFields(value, CREATE_OFFER_FIELDS);

  return {
    vehicleId: requireUuid(value['vehicleId'], 'vehicleId'),
    trailerId: optionalUuid(value['trailerId'], 'trailerId'),
    amountIrr: requireAmount(value['amount']),
    message: optionalMessage(value['message']),
  };
}

export function parseOfferId(value: string): string {
  return requireUuid(value, 'id');
}
