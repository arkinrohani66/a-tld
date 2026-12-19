import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Validation for the Supabase Auth "send SMS" hook.
 *
 * Supabase posts the generated OTP to this endpoint. The payload is signed
 * with the project's standard-webhooks secret (the `v1,<hex>` signature over
 * `<id>.<timestamp>.<body>`), so a forged request can never make us send an
 * SMS. Every field is checked before the provider is called.
 */

export interface HookPayload {
  user: { id: string; phone: string };
  sms: { otp: string };
}

export interface HookHeaders {
  id: string;
  timestamp: string;
  signature: string;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const PHONE_PATTERN = /^\+?[0-9]{10,15}$/u;
const OTP_PATTERN = /^[0-9]{4,8}$/u;

/** The exact Iranian mobile the provider wants: 09XXXXXXXXX. */
export function toIranianMobile(phone: string): string | null {
  const digits = phone.replace(/[^0-9]/gu, '');

  if (/^09[0-9]{9}$/u.test(digits)) {
    return digits;
  }
  if (/^989[0-9]{9}$/u.test(digits)) {
    return `0${digits.slice(2)}`;
  }
  if (/^9[0-9]{9}$/u.test(digits)) {
    return `0${digits}`;
  }

  return null;
}

export function parseHookHeaders(headers: Record<string, unknown>): HookHeaders {
  for (const name of ['webhook-id', 'webhook-timestamp', 'webhook-signature']) {
    const value = headers[name];
    if (typeof value !== 'string' || value.trim() === '') {
      throw new Error(`missing ${name}`);
    }
  }

  return {
    id: String(headers['webhook-id']),
    timestamp: String(headers['webhook-timestamp']),
    signature: String(headers['webhook-signature']),
  };
}

/**
 * The HMAC key of a Standard Webhooks secret: `v1,whsec_<base64>` carries the
 * key base64-encoded, so it is decoded here. A value that is not in that form
 * is used as plain text, which keeps older deployments working.
 */
export function signingKey(secret: string): Buffer {
  const withoutVersion = secret.startsWith('v1,') ? secret.slice(3) : secret;
  const withoutPrefix = withoutVersion.startsWith('whsec_')
    ? withoutVersion.slice('whsec_'.length)
    : withoutVersion;

  if (/^[A-Za-z0-9+/]+={0,2}$/u.test(withoutPrefix) && withoutPrefix.length % 4 === 0) {
    return Buffer.from(withoutPrefix, 'base64');
  }

  return Buffer.from(withoutPrefix, 'utf8');
}

/**
 * Verifies one standard-webhooks signature. The header may carry several
 * space-separated signatures (`v1,<base64> v1,<base64>`); any matching one
 * passes.
 */
export function verifyHookSignature(
  secret: string,
  rawBody: string,
  headers: HookHeaders,
): boolean {
  const base = headers.id + '.' + headers.timestamp + '.' + rawBody;
  const expected = createHmac('sha256', signingKey(secret)).update(base).digest();

  for (const candidate of headers.signature.split(' ')) {
    const [version, hex] = candidate.split(',');
    if (version !== 'v1' || hex === undefined) {
      continue;
    }
    let received: Buffer;
    try {
      received = Buffer.from(hex, 'base64');
    } catch {
      continue;
    }
    if (received.length === expected.length && timingSafeEqual(received, expected)) {
      return true;
    }
  }

  return false;
}

export function parseHookPayload(body: unknown): HookPayload {
  if (typeof body !== 'object' || body === null) {
    throw new Error('the hook payload must be an object');
  }

  const value = body as {
    user?: { id?: unknown; phone?: unknown };
    sms?: { otp?: unknown };
  };

  const userId = value.user?.id;
  const phone = value.user?.phone;
  const otp = value.sms?.otp;

  if (typeof userId !== 'string' || !UUID_PATTERN.test(userId)) {
    throw new Error('user.id must be a uuid');
  }
  if (typeof phone !== 'string' || !PHONE_PATTERN.test(phone)) {
    throw new Error('user.phone must be a phone number');
  }
  if (typeof otp !== 'string' || !OTP_PATTERN.test(otp)) {
    throw new Error('sms.otp must be a 4-8 digit code');
  }

  return { user: { id: userId, phone }, sms: { otp } };
}
