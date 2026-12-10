import {
  BadRequestException,
  NotImplementedException,
  UnprocessableEntityException,
} from '@nestjs/common';

/**
 * Request parsing for the payment routes.
 *
 * Nothing here touches the database: every refusal below is decided from the
 * request alone, which is what lets the specs assert "zero DB calls" on every
 * failure.
 */

export const PSP_EVENT_TYPES = [
  'payment_received',
  'trip_started',
  'trip_delivered',
  'trip_disputed',
  'arbitration_ruling',
] as const;

export type PspEventType = (typeof PSP_EVENT_TYPES)[number];

export const WEBHOOK_BODY_FIELDS: ReadonlySet<string> = new Set([
  'event_id',
  'event_type',
  'escrow_id',
  'trip_id',
  'amount_irr',
  'payment_intent_id',
  'dispute_reason',
  'ruling',
]);

const MAX_EVENT_ID = 128;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const SIGNATURE_PATTERN = /^[0-9a-f]{64}$/u;
const INTEGRATIONS_MODE_SANDBOX = 'sandbox';

export const INTEGRATIONS_MODE_ENV = 'INTEGRATIONS_MODE';

function unprocessable(code: string, message: string): never {
  throw new UnprocessableEntityException({ code, message });
}

function badRequest(code: string, message: string): never {
  throw new BadRequestException({ code, message });
}

/**
 * Rule 1: only sandbox may record events. Anything else — production, a typo,
 * an empty value — is a 501 decided before the body is read, so a
 * misconfiguration can never post money.
 */
export function assertIntegrationsMode(env: NodeJS.ProcessEnv): void {
  const mode = (env[INTEGRATIONS_MODE_ENV] ?? '').trim().toLowerCase();

  if (mode !== INTEGRATIONS_MODE_SANDBOX) {
    throw new NotImplementedException({
      code: 'INTEGRATIONS_MODE_NOT_SANDBOX',
      message: 'the payment webhook is only available when INTEGRATIONS_MODE=sandbox',
    });
  }
}

export interface WebhookHeaders {
  signature: string;
  timestamp: number;
}

export interface WebhookBody {
  eventId: string;
  eventType: PspEventType;
  raw: Record<string, unknown>;
}

function headerValue(value: string | string[] | undefined): string | null {
  const raw = Array.isArray(value) ? value[0] : value;

  if (typeof raw !== 'string' || raw.trim() === '') {
    return null;
  }

  return raw.trim();
}

/**
 * `X-PSP-Signature` may carry the `sha256=` prefix the PSP documents; the
 * prefix is stripped and the hex is lower-cased. A missing or malformed header
 * is a 400, never an empty signature sent to the database.
 */
export function readSignatureHeader(value: string | string[] | undefined): string {
  const raw = headerValue(value);

  if (raw === null) {
    badRequest('PSP_SIGNATURE_MISSING', 'the X-PSP-Signature header is required');
  }

  const withoutPrefix = raw.toLowerCase().startsWith('sha256=') ? raw.slice('sha256='.length) : raw;
  const signature = withoutPrefix.trim().toLowerCase();

  if (!SIGNATURE_PATTERN.test(signature)) {
    badRequest('PSP_SIGNATURE_INVALID', 'the X-PSP-Signature header must be a hex sha256 digest');
  }

  return signature;
}

export function readTimestampHeader(value: string | string[] | undefined): number {
  const raw = headerValue(value);

  if (raw === null) {
    badRequest('PSP_TIMESTAMP_MISSING', 'the X-PSP-Timestamp header is required');
  }

  if (!/^[0-9]{1,15}$/u.test(raw)) {
    badRequest('PSP_TIMESTAMP_INVALID', 'the X-PSP-Timestamp header must be epoch seconds');
  }

  const timestamp = Number.parseInt(raw, 10);

  if (!Number.isSafeInteger(timestamp) || timestamp <= 0) {
    badRequest('PSP_TIMESTAMP_INVALID', 'the X-PSP-Timestamp header must be epoch seconds');
  }

  return timestamp;
}

export function parseWebhookHeaders(headers: {
  signature: string | string[] | undefined;
  timestamp: string | string[] | undefined;
}): WebhookHeaders {
  const signature = readSignatureHeader(headers.signature);
  const timestamp = readTimestampHeader(headers.timestamp);

  return { signature, timestamp };
}

function asObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    unprocessable('VALIDATION_INVALID_BODY', 'the event body must be a JSON object');
  }

  return value as Record<string, unknown>;
}

function rejectUnknownKeys(body: Record<string, unknown>): void {
  for (const key of Object.keys(body)) {
    if (!WEBHOOK_BODY_FIELDS.has(key)) {
      unprocessable('VALIDATION_UNKNOWN_FIELD', `the field ${key} is not accepted on this route`);
    }
  }
}

function requireUuid(value: unknown, code: string, message: string): string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    unprocessable(code, message);
  }

  return value;
}

/**
 * The five event types, each with its own required fields. The rules mirror
 * `tld_psp_event_record` exactly, so a body this parser accepts is never
 * refused later for a shape reason.
 */
export function parseWebhookBody(value: unknown): WebhookBody {
  const body = asObject(value);
  rejectUnknownKeys(body);

  const eventId = body['event_id'];

  if (typeof eventId !== 'string' || eventId.length === 0 || eventId.length > MAX_EVENT_ID) {
    unprocessable('VALIDATION_INVALID_EVENT_ID', 'event_id must be 1 to 128 characters');
  }

  const eventType = body['event_type'];

  if (typeof eventType !== 'string' || !(PSP_EVENT_TYPES as readonly string[]).includes(eventType)) {
    unprocessable('VALIDATION_INVALID_EVENT_TYPE', 'event_type is not one of the five accepted types');
  }

  if (eventType === 'payment_received') {
    requireUuid(body['escrow_id'], 'VALIDATION_INVALID_PAYLOAD', 'payment_received requires a uuid escrow_id');

    const amount = body['amount_irr'];
    const numeric = typeof amount === 'string' ? Number(amount) : amount;

    if (typeof numeric !== 'number' || !Number.isSafeInteger(numeric) || numeric <= 0) {
      unprocessable('VALIDATION_INVALID_PAYLOAD', 'payment_received requires a positive integer amount_irr');
    }
  } else {
    requireUuid(body['trip_id'], 'VALIDATION_INVALID_PAYLOAD', 'this event type requires a uuid trip_id');
  }

  return { eventId, eventType: eventType as PspEventType, raw: body };
}

export function parseTripId(value: string): string {
  if (!UUID_PATTERN.test(value)) {
    badRequest('VALIDATION_INVALID_TRIP_ID', 'the trip id must be a uuid');
  }

  return value;
}
