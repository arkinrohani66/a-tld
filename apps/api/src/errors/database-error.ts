/**
 * One response shape for every error the API returns, and a fixed mapping from
 * database errors to HTTP status. Nothing from the driver (message, details,
 * hint, token) reaches the client unless it is on the explicit allowlist.
 */

export interface ApiErrorBody {
  statusCode: number;
  code: string;
  message: string;
  requestId: string;
}

export interface MappedError {
  statusCode: number;
  code: string;
  message: string;
}

interface DatabaseErrorLike {
  code: string;
  message?: string | undefined;
}

/**
 * Every reason `public.tld_offer_matching_violation` and
 * `public.tld_freight_plate_ineligibility` can return (Migrations #13 and #14),
 * plus the trailer reasons of the same matching check. A matching failure is a
 * domain rule, never a permission problem, so each reason is listed here by
 * name and the mapping is exact: a message that is not on this list never
 * becomes a 422 by accident.
 */
export const MATCHING_REASON_CODES: ReadonlySet<string> = new Set([
  'load_not_found',
  'vehicle_not_found',
  'vehicle_status_not_approved',
  'vehicle_not_enabled_for_matching',
  'vehicle_documents_not_verified',
  'plate_not_public_commercial',
  'plate_background_not_yellow',
  'plate_missing_commercial_letter',
  'vehicle_body_type_mismatch',
  'vehicle_capacity_insufficient',
  'vehicle_capacity_unknown',
  'vehicle_not_refrigeration_capable',
  'trailer_required_for_tractor',
  'trailer_not_found',
  'trailer_not_eligible',
  'trailer_capacity_insufficient',
  'trailer_capacity_unknown',
  'trailer_capability_missing',
  'trailer_body_type_mismatch',
]);

/**
 * Product rules the database raises as 42501 on purpose that are not matching
 * reasons: ownership, lifecycle and handoff rules. They are safe to echo
 * because the migration text is written for clients; every other 42501 is
 * access control or unknown and never borrows this mapping.
 */
const KNOWN_PRODUCT_MESSAGES: ReadonlySet<string> = new Set([
  'confirmation_must_be_load_owner',
  'offer vehicle must be an approved vehicle owned by the bidding driver',
  'offer trailer must be an approved trailer owned by the bidding driver',
  'the load is no longer open, so this offer can no longer be accepted',
  'drivers may only withdraw their own pending offer',
  'approved KYC is required to decide an offer',
  'approved KYC is required to publish a load',
  'trip completion is backend-controlled until proof-of-delivery exists',
  'shippers may cancel before pickup or dispute an active trip',
  'posted load commercial terms are immutable; cancel and create a new load instead',
  // Raised by the Migration #25 dispute functions. The DisputesService answers
  // these by name before this set is consulted; they are listed so the
  // sanitised 500 path recognises them if another module ever surfaces them.
  'ruling reason is required',
  'ruling outcome is invalid',
  'ruling expected escrow status is required',
  'mfa challenge outcome is invalid',
  'mfa challenge content hash is invalid',
  'mfa challenge ttl is out of range',
  'split settlement is not supported yet',
  'trip is not in a disputed escrow state',
  'escrow row is missing',
  'dispute status filter is invalid',
  'dispute list limit is out of range',
  'dispute read authority is required',
  // Raised bare by tld_accept_offer (Migration #18) for a caller who does not
  // own the load.
  'offer_accept_not_load_owner',
  // Raised by the trip write guard (Migration #15). The trip endpoints map these
  // themselves in `trips/trips.errors.ts`; the entries here only make sure one
  // that ever reaches this generic filter is a known refusal, never a 500.
  'trip writes are not allowed for this role',
  'staff may only cancel or mark trips disputed in this phase',
  'trip lifecycle timestamps are system-managed',
  // Raised by the completion path and the weight lock of Migration #21.
  'delivery_photo_required_before_completion',
  'delivery_confirmation_required_before_completion',
  'laden_ticket_required_before_completion',
  'invalid transition',
  'weight columns are derived from weighbridge tickets and cannot be written directly',
  // Raised by the PSP intake and escrow settlement of Migration #22. The
  // payments routes map these themselves in `payments/payments.errors.ts`; the
  // entries here only make sure one that ever reaches this generic filter is a
  // known refusal, never a 500.
  'psp webhook secret is not configured',
  'psp webhook signature verification failed',
  'psp webhook signature timestamp outside the allowed window',
  'psp event payload is invalid',
  'psp event target was not found',
  'escrow amount does not match the trip gross amount',
  'illegal escrow transition',
  'psp events are append-only',
  'split settlement is not supported yet',
  'resolving a disputed escrow requires an arbitrator ruling and verified MFA',
  'platform config row is missing',
  // Raised by the rate-change functions of Migration #24. The config routes
  // answer them in `config/config.errors.ts`; these entries only make sure one
  // that reaches the generic filter is a known refusal, never a 500.
  'platform config access requires an authenticated user',
  'finance role is required to view platform config',
  'finance role is required to change platform config',
  'platform config change reason is required',
  'platform config rate is out of range',
  'platform config rate exceeds the safety ceiling',
  'platform config expected version is required',
  'platform config change must alter at least one value',
  'platform config was modified by another change',
  'platform config history is append-only',
]);

/** Messages that carry their matching reason after a fixed prefix. */
const MATCHING_MESSAGE_PREFIXES: readonly string[] = [
  'offer vehicle cannot take this load: ',
  'offer cannot be accepted: ',
  'vehicle cannot be enabled for freight matching: ',
];

/**
 * The 42501 texts PostgreSQL itself raises for access control. They keep their
 * 403; anything else with a 42501 that is on no allowlist is an unknown
 * database error and becomes a sanitized 500.
 */
const AUTHORIZATION_MESSAGE_PATTERNS: readonly RegExp[] = [
  /^permission denied for /u,
  /row-level security policy/iu,
  /^must be owner of /u,
  /^insufficient privilege/u,
];


const DEFAULT_MESSAGES: Readonly<Record<number, string>> = {
  400: 'The request could not be understood',
  401: 'Authentication is required',
  403: 'You are not allowed to perform this action',
  404: 'The requested record was not found',
  409: 'The request conflicts with the current state',
  422: 'The request violates a domain rule',
  500: 'Internal server error',
};

export const INTERNAL_ERROR_CODE = 'INTERNAL_ERROR';

function isDatabaseErrorLike(value: unknown): value is DatabaseErrorLike {
  if (typeof value !== 'object' || value === null) {
    return false;
  }

  const candidate = value as { code?: unknown };

  return (
    typeof candidate.code === 'string' &&
    (/^[0-9A-Z]{5}$/u.test(candidate.code) || candidate.code.startsWith('PGRST'))
  );
}

function matchingReason(message: string): string | null {
  if (MATCHING_REASON_CODES.has(message)) {
    return message;
  }

  for (const prefix of MATCHING_MESSAGE_PREFIXES) {
    if (message.startsWith(prefix)) {
      const reason = message.slice(prefix.length);

      return MATCHING_REASON_CODES.has(reason) ? reason : null;
    }
  }

  return null;
}

function isAuthorizationMessage(message: string): boolean {
  return AUTHORIZATION_MESSAGE_PATTERNS.some((pattern) => pattern.test(message));
}

/**
 * Maps a PostgREST/PostgreSQL error code to a status and a stable code. The
 * order matters: 42501 is decided by the allowlist, never by the message text
 * alone.
 */
export function mapDatabaseError(error: unknown): MappedError {
  if (!isDatabaseErrorLike(error)) {
    return {
      statusCode: 500,
      code: INTERNAL_ERROR_CODE,
      message: DEFAULT_MESSAGES[500]!,
    };
  }

  const message = typeof error.message === 'string' ? error.message : '';

  switch (error.code) {
    case '23505':
      // One driver may hold only one live offer per load (offers_one_active_per_load_driver).
      if (message.includes('offers_one_active_per_load_driver')) {
        return { statusCode: 409, code: 'DUPLICATE_LIVE_OFFER', message: DEFAULT_MESSAGES[409]! };
      }

      return { statusCode: 409, code: 'CONFLICT', message: DEFAULT_MESSAGES[409]! };
    case '23503':
    case '23001':
      return { statusCode: 409, code: 'CONFLICT', message: DEFAULT_MESSAGES[409]! };
    case '23502':
    case '23514':
    case '22P02':
      // tld_accept_offer raises 23514 with a product code of its own; every
      // other 23514 stays the generic validation failure.
      if (message === 'offer_not_acceptable') {
        return { statusCode: 409, code: 'OFFER_NOT_ACCEPTABLE', message };
      }

      return { statusCode: 422, code: 'VALIDATION_FAILED', message: DEFAULT_MESSAGES[422]! };
    case 'P0004':
      return { statusCode: 409, code: 'IMMUTABLE_RECORD', message: DEFAULT_MESSAGES[409]! };
    case '42501': {
      const reason = matchingReason(message);

      if (reason !== null) {
        return { statusCode: 422, code: 'DOMAIN_RULE_VIOLATION', message };
      }

      if (KNOWN_PRODUCT_MESSAGES.has(message)) {
        return { statusCode: 422, code: 'DOMAIN_RULE_VIOLATION', message };
      }

      if (isAuthorizationMessage(message)) {
        return { statusCode: 403, code: 'FORBIDDEN', message: DEFAULT_MESSAGES[403]! };
      }

      return {
        statusCode: 500,
        code: INTERNAL_ERROR_CODE,
        message: DEFAULT_MESSAGES[500]!,
      };
    }
    case 'PGRST116':
      return { statusCode: 404, code: 'NOT_FOUND', message: DEFAULT_MESSAGES[404]! };
    default:
      return {
        statusCode: 500,
        code: INTERNAL_ERROR_CODE,
        message: DEFAULT_MESSAGES[500]!,
      };
  }
}

export { DEFAULT_MESSAGES };
