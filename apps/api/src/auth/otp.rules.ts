import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * The OTP rules shared by the service and its tests: a six-digit code, a
 * salted SHA-256 (the code is never stored in clear), a short-lived
 * challenge, and a bounded attempt count so a code cannot be brute-forced.
 */

export const OTP_LENGTH = 6;
export const OTP_TTL_SECONDS = 120;
export const OTP_MAX_ATTEMPTS = 5;

/** A uniformly random six-digit code (crypto, not Math.random). */
export function generateOtpCode(randomBytes: (size: number) => Buffer): string {
  // Rejection sampling keeps every code equally likely.
  for (;;) {
    const value = randomBytes(4).readUInt32BE(0);
    if (value < 4_000_000_000) {
      return String(value % 1_000_000).padStart(OTP_LENGTH, '0');
    }
  }
}

export function hashOtp(challengeId: string, code: string): string {
  return createHash('sha256').update(`${challengeId}:${code}`).digest('hex');
}

export function otpMatches(challengeId: string, code: string, expectedHex: string): boolean {
  const actual = Buffer.from(hashOtp(challengeId, code), 'hex');
  const expected = Buffer.from(expectedHex, 'hex');

  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** The normal Iranian mobile the platform stores: 09XXXXXXXXX. */
export function normalizePhone(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }

  const digits = value.replace(/[^0-9]/gu, '');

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
