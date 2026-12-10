import {
  ConflictException,
  ForbiddenException,
  HttpException,
  InternalServerErrorException,
  UnprocessableEntityException,
} from '@nestjs/common';

/**
 * The exact mapping from a trip or document database error to an HTTP answer.
 *
 * Names are compared byte for byte: either the message a guard raised (for
 * example `tare_ticket_required_before_departure`) or the constraint name
 * inside PostgreSQL's fixed check-violation sentence. A near miss — an extra
 * suffix, different case, a constraint this list does not name — is not a
 * product answer and becomes a sanitised 500, so nothing the database says can
 * reach a caller by accident.
 *
 * The rules themselves are not restated here: this file only decides what the
 * status and the stable code are once the database has already refused.
 */

interface Rule {
  status: 403 | 409 | 422;
  code: string;
  message: string;
}

const RULES: Readonly<Record<string, Rule>> = {
  // Migration #20: the witness columns of every new document.
  document_witness_content_sha256_required: {
    status: 422,
    code: 'DOCUMENT_WITNESS_REQUIRED',
    message: 'contentSha256 is required on a new document',
  },
  document_witness_mime_type_required: {
    status: 422,
    code: 'DOCUMENT_WITNESS_REQUIRED',
    message: 'mimeType is required on a new document',
  },
  // Migration #20: the attestation format and the closed MIME list.
  shipment_documents_content_sha256_format: {
    status: 422,
    code: 'INVALID_CONTENT_SHA256',
    message: 'contentSha256 must be 64 lower-case hexadecimal characters',
  },
  shipment_documents_mime_type_format: {
    status: 422,
    code: 'INVALID_MIME_TYPE',
    message: 'mimeType must be image/jpeg, image/png, image/webp or application/pdf',
  },
  // Migration #16 and #15: the storage key and the consignment trio.
  shipment_documents_storage_key_check: {
    status: 422,
    code: 'INVALID_STORAGE_KEY',
    message: 'storageKey is not a valid document path',
  },
  shipment_documents_storage_key_nonblank: {
    status: 422,
    code: 'INVALID_STORAGE_KEY',
    message: 'storageKey is not a valid document path',
  },
  shipment_documents_required_consignment_fields: {
    status: 422,
    code: 'INVALID_CONSIGNMENT_NOTE',
    message: 'a consignment note needs its number, issuing company and issue date',
  },
  shipment_documents_consignment_number_not_empty: {
    status: 422,
    code: 'INVALID_CONSIGNMENT_NOTE',
    message: 'a consignment note needs its number, issuing company and issue date',
  },
  shipment_documents_consignment_metadata_only: {
    status: 422,
    code: 'INVALID_CONSIGNMENT_NOTE',
    message: 'a consignment note carries its three fields and nothing else',
  },
  // Weights.
  shipment_documents_weighbridge_weight: {
    status: 422,
    code: 'INVALID_WEIGHT',
    message: 'a weighbridge ticket needs a weight',
  },
  shipment_documents_weight_on_tickets_only: {
    status: 422,
    code: 'INVALID_WEIGHT',
    message: 'a weight is only accepted on a weighbridge ticket',
  },
  shipment_documents_weight_positive: {
    status: 422,
    code: 'INVALID_WEIGHT',
    message: 'a weight must be greater than zero',
  },
  trips_tare_weight_positive: {
    status: 422,
    code: 'INVALID_WEIGHT',
    message: 'a weight must be greater than zero',
  },
  trips_laden_weight_positive: {
    status: 422,
    code: 'INVALID_WEIGHT',
    message: 'a weight must be greater than zero',
  },
  // Document ordering and the weigh-ticket relationship (Migration #20).
  tare_ticket_required_before_loading_photo: {
    status: 422,
    code: 'DOCUMENT_ORDER_VIOLATION',
    message: 'a tare ticket must be recorded before a loading photo',
  },
  tare_ticket_required_before_laden_ticket: {
    status: 422,
    code: 'DOCUMENT_ORDER_VIOLATION',
    message: 'a tare ticket must be recorded before a laden ticket',
  },
  laden_weight_must_exceed_tare_weight: {
    status: 422,
    code: 'WEIGHT_ORDER_VIOLATION',
    message: 'the laden weight must be greater than the tare weight',
  },
  // Departure gates: the trip exists, the caller may see it, and it is not
  // ready yet.
  tare_ticket_required_before_departure: {
    status: 409,
    code: 'TRIP_NOT_READY_NO_TARE',
    message: 'the trip has no tare weighbridge ticket yet',
  },
  consignment_note_required_before_departure: {
    status: 409,
    code: 'TRIP_NOT_READY_NO_CONSIGNMENT',
    message: 'the trip has no consignment note yet',
  },
  // Documents are append-only.
  shipment_document_immutable: {
    status: 409,
    code: 'DOCUMENT_IMMUTABLE',
    message: 'shipment documents are append-only',
  },
  // Timeline arithmetic.
  trips_timeline_order: {
    status: 422,
    code: 'TIMELINE_ORDER',
    message: 'timeline timestamps must not go backwards',
  },
  trips_scheduled_timestamp_order: {
    status: 422,
    code: 'TIMELINE_ORDER',
    message: 'timeline timestamps must not go backwards',
  },
  trips_en_route_timestamp_consistency: {
    status: 422,
    code: 'TIMELINE_ORDER',
    message: 'timeline timestamps must not go backwards',
  },
  // A lifecycle timestamp is stamped by the database, never by the caller.
  'trip lifecycle timestamps are system-managed': {
    status: 422,
    code: 'READ_ONLY_FIELD',
    message: 'trip lifecycle timestamps are system-managed',
  },
  // The trip write guard refused the actor, the transition or the column.
  'trip writes are not allowed for this role': {
    status: 403,
    code: 'FORBIDDEN',
    message: 'trip writes are not allowed for this role',
  },
  'staff may only cancel or mark trips disputed in this phase': {
    status: 403,
    code: 'FORBIDDEN',
    message: 'staff may only cancel or mark trips disputed in this phase',
  },
  'drivers may start, arrive, cancel before pickup, or dispute an active trip': {
    status: 403,
    code: 'FORBIDDEN',
    message: 'drivers may start, arrive, cancel before pickup, or dispute an active trip',
  },
  'shippers may cancel before pickup or dispute an active trip': {
    status: 403,
    code: 'FORBIDDEN',
    message: 'shippers may cancel before pickup or dispute an active trip',
  },
  'trip identity, parties and schedule are immutable in client context': {
    status: 403,
    code: 'FORBIDDEN',
    message: 'trip identity, parties and schedule are immutable in client context',
  },
  'trip metadata is backend-controlled': {
    status: 403,
    code: 'FORBIDDEN',
    message: 'trip metadata is backend-controlled',
  },
  'trip completion is backend-controlled until proof-of-delivery exists': {
    status: 403,
    code: 'FORBIDDEN',
    message: 'trip completion is backend-controlled until proof-of-delivery exists',
  },
  'trips are created only by the backend after offer acceptance': {
    status: 403,
    code: 'FORBIDDEN',
    message: 'trips are created only by the backend after offer acceptance',
  },
  // Migration #16: the recorder is the token identity.
  'shipment_document recorded_by must be the acting user': {
    status: 403,
    code: 'FORBIDDEN',
    message: 'shipment_document recorded_by must be the acting user',
  },
};

/**
 * Every exact name this mapper recognises. `trips.schema.spec.ts` checks that
 * each one still exists in the migrations, so a renamed guard message or check
 * constraint fails a test instead of silently becoming a 500.
 */
export const TRIP_ERROR_NAMES: readonly string[] = Object.freeze(Object.keys(RULES));

/** PostgreSQL's fixed sentence for a check violation on these two tables. */
const CONSTRAINT_SENTENCE_PREFIXES: readonly string[] = [
  'new row for relation "shipment_documents" violates check constraint "',
  'new row for relation "trips" violates check constraint "',
];

/** What PostgreSQL says when the row or the permission is simply absent. */
const AUTHORIZATION_PATTERNS: readonly RegExp[] = [
  /^permission denied for (?:table|function|sequence|schema|relation)\b/u,
  /row-level security policy/u,
  /^insufficient privilege$/u,
];

const CONFLICT_SQLSTATES: ReadonlySet<string> = new Set(['23505', '23503', '23001']);

function readDatabaseError(error: unknown): { code: string; message: string } | null {
  if (typeof error !== 'object' || error === null) {
    return null;
  }

  const candidate = error as { code?: unknown; message?: unknown };

  return {
    code: typeof candidate.code === 'string' ? candidate.code : '',
    message: typeof candidate.message === 'string' ? candidate.message : '',
  };
}

function constraintName(message: string): string | null {
  for (const prefix of CONSTRAINT_SENTENCE_PREFIXES) {
    if (message.startsWith(prefix) && message.endsWith('"')) {
      return message.slice(prefix.length, -1);
    }
  }

  return null;
}

function toException(rule: Rule): HttpException {
  const body = { code: rule.code, message: rule.message };

  switch (rule.status) {
    case 403:
      return new ForbiddenException(body);
    case 409:
      return new ConflictException(body);
    case 422:
      return new UnprocessableEntityException(body);
  }
}

export function internalServerError(): HttpException {
  return new InternalServerErrorException({
    code: 'INTERNAL_ERROR',
    message: 'Internal server error',
  });
}

/**
 * Maps one database refusal from a trip or document endpoint. `requestId` is
 * added by the global filter, on every error, including this one.
 */
export function mapTripDatabaseError(error: unknown): HttpException {
  const info = readDatabaseError(error);

  if (info === null) {
    return internalServerError();
  }

  const { code, message } = info;

  if (message !== '') {
    const rule = RULES[message];

    if (rule !== undefined) {
      return toException(rule);
    }

    const name = constraintName(message);

    if (name !== null) {
      const named = RULES[name];

      if (named !== undefined) {
        return toException(named);
      }
    }
  }

  if (code === '42501' && AUTHORIZATION_PATTERNS.some((pattern) => pattern.test(message))) {
    return new ForbiddenException({
      code: 'FORBIDDEN',
      message: 'this action is not allowed for the calling user',
    });
  }

  if (CONFLICT_SQLSTATES.has(code)) {
    return new ConflictException({
      code: 'CONFLICT',
      message: 'the request conflicts with the current state of the trip',
    });
  }

  return internalServerError();
}
