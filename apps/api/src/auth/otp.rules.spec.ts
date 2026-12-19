import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, test } from 'node:test';

import { generateOtpCode, hashOtp, normalizePhone, otpMatches } from './otp.rules.js';

/** The OTP rules: a six-digit code, a salted hash, and one phone format. */

describe('the OTP code', () => {
  test('is always six digits', () => {
    for (let i = 0; i < 50; i += 1) {
      assert.match(generateOtpCode(randomBytes), /^[0-9]{6}$/u);
    }
  });

  test('uses the whole range, including leading zeros', () => {
    const many = Array.from({ length: 300 }, () => generateOtpCode(randomBytes));
    assert.ok(many.some((code) => code.startsWith('0')), 'a leading zero must be possible');
    assert.ok(new Set(many).size > 250, 'the codes must be distinct in practice');
  });
});

describe('the salted hash', () => {
  const id = '11111111-1111-4111-8111-111111111111';

  test('matches only the same challenge and code', () => {
    const stored = hashOtp(id, '123456');
    assert.equal(otpMatches(id, '123456', stored), true);
    assert.equal(otpMatches(id, '123457', stored), false);
    assert.equal(otpMatches('22222222-2222-4222-8222-222222222222', '123456', stored), false);
  });

  test('the hash never contains the code', () => {
    assert.ok(!hashOtp(id, '123456').includes('123456'));
  });
});

describe('the phone normalisation', () => {
  test('every accepted shape becomes 09XXXXXXXXX', () => {
    for (const input of ['+989120000000', '989120000000', '09120000000', '9120000000']) {
      assert.equal(normalizePhone(input), '09120000000', input);
    }
  });

  test('anything else is refused', () => {
    for (const input of ['', '12345', '+15551234567', '0912000000', null, undefined]) {
      assert.equal(normalizePhone(input), null, String(input));
    }
  });
});
