import { UnprocessableEntityException } from '@nestjs/common';
import { TldDomainError, moneyFromJSON } from '@tld/contracts';

/**
 * Validation for the trip and document endpoints.
 *
 * The database is the authority for every rule that matters: who may see a
 * trip, whether a tare ticket exists, whether a laden weight exceeds the tare,
 * which document may follow which. This file only makes sure a request is well
 * formed before it reaches PostgREST, so a bad body never becomes a 500 and
 * never costs a database call.
 */

/** Labels of the enum `public.trip_status`, in catalog order. */
export const TRIP_STATUSES = [
  'scheduled',
  'en_route',
  'arrived',
  'completed',
  'cancelled',
  'disputed',
] as const;

/** Labels of the enum `public.shipment_document_type`, in catalog order. */
export const DOCUMENT_TYPES = [
  'tare_weighbridge_ticket',
  'laden_weighbridge_ticket',
  'loading_photo',
  'consignment_note',
  'delivery_photo',
  'receiver_confirmation',
] as const;

/** The two document types that carry a weight, and require one. */
export const WEIGHBRIDGE_DOCUMENT_TYPES: ReadonlySet<string> = new Set([
  'tare_weighbridge_ticket',
  'laden_weighbridge_ticket',
]);

/**
 * The closed MIME list of Migration #20 (`shipment_documents_mime_type_format`).
 * Exact membership, never a prefix: `image/heic` and `image/gif` are refused.
 */
export const DOCUMENT_MIME_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'application/pdf',
] as const;

/** Migration #20: the attestation format, lower-case hex, nothing else. */
export const CONTENT_SHA256_PATTERN = /^[0-9a-f]{64}$/u;

/**
 * The storage key path shape. The database only refuses a blank key, so this
 * rule lives in the API: a relative path of unreserved characters with no
 * `..` segment and no leading slash.
 */
export const STORAGE_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/u;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

const ISSUE_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;

/**
 * Body fields no client may write. State, identity, ledger and escrow columns
 * are the database's or the backend's to decide; a caller that sends one is
 * refused before any query, and the field name is echoed so the caller knows
 * which one.
 */
export const FORBIDDEN_BODY_FIELDS: readonly string[] = [
  'recordedBy',
  'recorded_by',
  'recordedAt',
  'recorded_at',
  'createdAt',
  'updatedAt',
  'tripStatus',
  'trip_status',
  'enRouteAt',
  'en_route_at',
  'driverId',
  'shipperId',
  'loadId',
  'fee',
  'tax',
  'net',
];

/** Prefixes of the same rule: anything that would address escrow or ledger. */
export const FORBIDDEN_BODY_FIELD_PREFIXES: readonly string[] = ['escrow', 'ledger'];

export const DOCUMENT_BODY_FIELDS = [
  'documentType',
  'storageKey',
  'contentSha256',
  'mimeType',
  'weightKg',
  'consignmentNoteNumber',
  'issuingCompany',
  'issueDate',
] as const;

export interface CreateDocumentPayload {
  documentType: string;
  storageKey: string;
  contentSha256: string;
  mimeType: string;
  /** Canonical decimal string: `public.shipment_documents.weight_kg` is bigint. */
  weightKg: string | null;
  consignmentNoteNumber: string | null;
  issuingCompany: string | null;
  issueDate: string | null;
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

function rejectForbiddenFields(body: Record<string, unknown>): void {
  for (const key of Object.keys(body)) {
    if (
      FORBIDDEN_BODY_FIELDS.includes(key) ||
      FORBIDDEN_BODY_FIELD_PREFIXES.some((prefix) => key.startsWith(prefix))
    ) {
      fail(`${key} is not a writable field`, key, 'READ_ONLY_FIELD');
    }
  }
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

  if (!UUID_PATTERN.test(trimmed)) {
    fail(`${field} must be a uuid`, field);
  }

  return trimmed;
}

function requireEnumValue(value: unknown, allowed: readonly string[], field: string): string {
  if (typeof value !== 'string') {
    fail(`${field} is required`, field);
  }

  const trimmed = value.trim();

  if (!allowed.includes(trimmed)) {
    fail(`${field} must be one of: ${allowed.join(', ')}`, field);
  }

  return trimmed;
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    fail(`${field} is required`, field);
  }

  return value;
}

function requireStorageKey(value: unknown): string {
  const key = requireString(value, 'storageKey');

  if (!STORAGE_KEY_PATTERN.test(key) || key.includes('..')) {
    fail(
      'storageKey must be a relative path of letters, digits, dot, dash, underscore and slash, without ".."',
      'storageKey',
    );
  }

  return key;
}

function optionalNonEmptyString(value: unknown, field: string): string | null {
  if (value === undefined || value === null) {
    return null;
  }

  if (typeof value !== 'string') {
    fail(`${field} must be the text of the field`, field);
  }

  const trimmed = value.trim();

  if (trimmed.length === 0) {
    fail(`${field} must not be blank`, field);
  }

  return trimmed;
}

/**
 * A weight is a positive integer in kilograms, parsed by the same shared
 * `moneyFromJSON` helper the money columns use, so `"020000"`, `"2e4"`,
 * `"20000.5"` and anything past the `bigint` range are refused here rather than
 * by the database.
 */
function requireWeightKg(value: unknown): string {
  let amount: bigint;

  try {
    amount = moneyFromJSON({ amount: String(value), currency: 'irr' as never }).amount;
  } catch (error) {
    if (error instanceof TldDomainError) {
      fail(
        'weightKg must be a canonical positive integer string within the database range',
        'weightKg',
      );
    }

    fail('weightKg is not a valid weight', 'weightKg');
  }

  if (amount <= 0n) {
    fail('weightKg must be greater than zero', 'weightKg');
  }

  return amount.toString();
}

function isCalendarDate(value: string): boolean {
  const [year, month, day] = value.split('-').map((part) => Number(part));
  const date = new Date(Date.UTC(year!, month! - 1, day!));

  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month! - 1 && date.getUTCDate() === day
  );
}

function requireIssueDate(value: unknown): string {
  const text = requireString(value, 'issueDate');

  if (!ISSUE_DATE_PATTERN.test(text) || !isCalendarDate(text)) {
    fail('issueDate must be a calendar date as YYYY-MM-DD', 'issueDate');
  }

  return text;
}

export function parseTripId(value: string): string {
  return requireUuid(value, 'id');
}

/**
 * `public.shipment_documents` row fields. `recordedBy` is taken from the token,
 * never from the body, and `recordedAt` is the column default.
 */
export function parseCreateDocument(body: unknown): CreateDocumentPayload {
  const value = requireObject(body);
  rejectForbiddenFields(value);
  rejectUnknownFields(value, DOCUMENT_BODY_FIELDS);

  const documentType = requireEnumValue(value['documentType'], DOCUMENT_TYPES, 'documentType');
  const isWeighbridge = WEIGHBRIDGE_DOCUMENT_TYPES.has(documentType);
  const hasWeight = value['weightKg'] !== undefined && value['weightKg'] !== null;

  if (hasWeight && !isWeighbridge) {
    fail('weightKg is only accepted on a weighbridge ticket', 'weightKg');
  }

  const hasConsignmentField =
    value['consignmentNoteNumber'] !== undefined ||
    value['issuingCompany'] !== undefined ||
    value['issueDate'] !== undefined;

  if (hasConsignmentField && documentType !== 'consignment_note') {
    fail(
      'consignmentNoteNumber, issuingCompany and issueDate are only accepted on a consignment note',
      'documentType',
    );
  }

  const contentSha256 = requireString(value['contentSha256'], 'contentSha256');

  if (!CONTENT_SHA256_PATTERN.test(contentSha256)) {
    fail('contentSha256 must be 64 lower-case hexadecimal characters', 'contentSha256');
  }

  return {
    documentType,
    storageKey: requireStorageKey(value['storageKey']),
    contentSha256,
    mimeType: requireEnumValue(value['mimeType'], DOCUMENT_MIME_TYPES, 'mimeType'),
    weightKg: hasWeight ? requireWeightKg(value['weightKg']) : null,
    consignmentNoteNumber:
      documentType === 'consignment_note'
        ? optionalNonEmptyString(value['consignmentNoteNumber'], 'consignmentNoteNumber')
        : null,
    issuingCompany:
      documentType === 'consignment_note'
        ? optionalNonEmptyString(value['issuingCompany'], 'issuingCompany')
        : null,
    issueDate:
      documentType === 'consignment_note' && value['issueDate'] !== undefined && value['issueDate'] !== null
        ? requireIssueDate(value['issueDate'])
        : null,
  };
}

/**
 * Departure carries no writable field at all: the status moves
 * `scheduled -> en_route` and the database stamps `en_route_at` itself. An
 * absent body is the normal request; a JSON `null`, an array or any field is
 * refused.
 */
export function parseDepartBody(body: unknown): void {
  if (body === undefined) {
    return;
  }

  const value = requireObject(body);

  for (const key of Object.keys(value)) {
    fail(`${key} is not accepted on depart`, key, 'READ_ONLY_FIELD');
  }
}

/** The optional `status` filter of the trip list. */
export function parseTripStatusFilter(query: Record<string, unknown>): string | undefined {
  const raw = query['status'];

  if (raw === undefined) {
    return undefined;
  }

  if (typeof raw !== 'string') {
    fail('status must be a single trip status', 'status');
  }

  return requireEnumValue(raw, TRIP_STATUSES, 'status');
}
