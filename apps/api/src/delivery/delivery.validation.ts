import { BadRequestException, UnprocessableEntityException } from '@nestjs/common';

import type { ArbitrationDecision, ConfirmationDecision } from './delivery.contract.js';

/**
 * Request parsing for the delivery routes.
 *
 * The body allowlists are exact: a key that is not named here is a 400, never a
 * silently ignored field. Completion takes no body at all, so a non-empty body
 * is a 422 and never a "we will ignore it".
 */

export interface CreateConfirmationPayload {
  contentHash: string;
  documentHash: string;
  decision: ConfirmationDecision;
  notes: string | null;
}

export interface CreateRulingPayload {
  decision: ArbitrationDecision;
  rationale: string;
}

export const CONFIRMATION_BODY_FIELDS: ReadonlySet<string> = new Set([
  'contentHash',
  'documentHash',
  'decision',
  'notes',
]);

export const RULING_BODY_FIELDS: ReadonlySet<string> = new Set(['decision', 'rationale']);

export const CONFIRMATION_DECISIONS: readonly ConfirmationDecision[] = ['accepted', 'rejected'];

export interface CreateSignaturePayload {
  challengeId: string;
  decision: ConfirmationDecision;
}

export const SIGNATURE_BODY_FIELDS: ReadonlySet<string> = new Set(['challengeId', 'decision']);

/**
 * The signature body is only the challenge and the decision. The content hash
 * is not accepted from the caller: the database derives it itself, so a client
 * can never sign bytes it chose.
 */
export function parseCreateSignature(body: unknown): CreateSignaturePayload {
  const object = asObject(body);
  rejectUnknownKeys(object, SIGNATURE_BODY_FIELDS);

  const challengeId = object['challengeId'];
  if (challengeId === undefined) {
    badRequest('VALIDATION_MISSING_FIELD', 'challengeId is required');
  }
  if (typeof challengeId !== 'string' || !UUID_PATTERN.test(challengeId)) {
    badRequest('VALIDATION_INVALID_UUID', 'challengeId must be a uuid');
  }

  if (!CONFIRMATION_DECISIONS.includes(object['decision'] as ConfirmationDecision)) {
    badRequest('VALIDATION_INVALID_DECISION', 'decision must be accepted or rejected');
  }

  return { challengeId, decision: object['decision'] as ConfirmationDecision };
}

/** The labels `arbitration_rulings_ruling_check` accepts, mirrored exactly. */
export const ARBITRATION_DECISIONS: readonly ArbitrationDecision[] = [
  'release_approved',
  'release_denied',
  'kept_in_dispute',
];

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const HASH_PATTERN = /^[0-9a-f]{64}$/u;
const MAX_NOTES = 1000;
const MAX_RATIONALE = 1000;

function badRequest(code: string, message: string): never {
  throw new BadRequestException({ code, message });
}

function asObject(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    badRequest('VALIDATION_INVALID_BODY', 'the request body must be a JSON object');
  }

  return body as Record<string, unknown>;
}

function rejectUnknownKeys(body: Record<string, unknown>, allowed: ReadonlySet<string>): void {
  for (const key of Object.keys(body)) {
    if (!allowed.has(key)) {
      badRequest('VALIDATION_UNKNOWN_FIELD', `the field ${key} is not accepted on this route`);
    }
  }
}

function requireHash(value: unknown, field: string): string {
  if (typeof value !== 'string' || !HASH_PATTERN.test(value)) {
    badRequest('VALIDATION_INVALID_HASH', `${field} must be a lowercase hex sha256 digest`);
  }

  return value;
}

export function parseTripId(value: string): string {
  if (!UUID_PATTERN.test(value)) {
    badRequest('VALIDATION_INVALID_TRIP_ID', 'the trip id must be a uuid');
  }

  return value;
}

export function parseCreateConfirmation(body: unknown): CreateConfirmationPayload {
  const object = asObject(body);
  rejectUnknownKeys(object, CONFIRMATION_BODY_FIELDS);

  if (object['decision'] === undefined) {
    badRequest('VALIDATION_MISSING_FIELD', 'decision is required');
  }

  if (!CONFIRMATION_DECISIONS.includes(object['decision'] as ConfirmationDecision)) {
    badRequest('VALIDATION_INVALID_DECISION', 'decision must be accepted or rejected');
  }

  let notes: string | null = null;

  if (object['notes'] !== undefined && object['notes'] !== null) {
    if (typeof object['notes'] !== 'string') {
      badRequest('VALIDATION_INVALID_NOTES', 'notes must be a string');
    }

    const trimmed = (object['notes'] as string).trim();

    if (trimmed.length > MAX_NOTES) {
      badRequest('VALIDATION_INVALID_NOTES', `notes must be at most ${MAX_NOTES} characters`);
    }

    notes = trimmed.length === 0 ? null : trimmed;
  }

  return {
    contentHash: requireHash(object['contentHash'], 'contentHash'),
    documentHash: requireHash(object['documentHash'], 'documentHash'),
    decision: object['decision'] as ConfirmationDecision,
    notes,
  };
}

/** Completion takes no body; anything but an empty object is refused. */
export function parseCompleteBody(body: unknown): void {
  if (body === undefined || body === null) {
    return;
  }

  if (typeof body !== 'object' || Array.isArray(body)) {
    throw new UnprocessableEntityException({
      code: 'VALIDATION_BODY_NOT_ALLOWED',
      message: 'completion takes no request body',
    });
  }

  if (Object.keys(body as Record<string, unknown>).length > 0) {
    throw new UnprocessableEntityException({
      code: 'VALIDATION_BODY_NOT_ALLOWED',
      message: 'completion takes no request body',
    });
  }
}

export function parseCreateRuling(body: unknown): CreateRulingPayload {
  const object = asObject(body);
  rejectUnknownKeys(object, RULING_BODY_FIELDS);

  if (!ARBITRATION_DECISIONS.includes(object['decision'] as ArbitrationDecision)) {
    badRequest(
      'VALIDATION_INVALID_DECISION',
      `decision must be one of ${ARBITRATION_DECISIONS.join(', ')}`,
    );
  }

  if (typeof object['rationale'] !== 'string' || object['rationale'].trim().length === 0) {
    badRequest('VALIDATION_MISSING_FIELD', 'rationale is required');
  }

  const rationale = (object['rationale'] as string).trim();

  if (rationale.length > MAX_RATIONALE) {
    badRequest('VALIDATION_INVALID_RATIONALE', `rationale must be at most ${MAX_RATIONALE} characters`);
  }

  return { decision: object['decision'] as ArbitrationDecision, rationale };
}
