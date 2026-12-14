import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { HttpException } from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';

import { OtpService } from './otp.service.js';
import { assertOtpCode, assertPhone } from './otp.validation.js';

interface AuthCall {
  method: 'signInWithOtp' | 'verifyOtp';
  args: Record<string, unknown>;
}

type AuthResult =
  | { data: Record<string, unknown>; error: null }
  | { data: Record<string, unknown>; error: { status: number; message: string } };

function fakeClient(results: AuthResult[]) {
  const calls: AuthCall[] = [];
  const client = {
    auth: {
      async signInWithOtp(args: Record<string, unknown>) {
        const index = calls.length;
        calls.push({ method: 'signInWithOtp', args });
        return results[index] ?? { data: {}, error: null };
      },
      async verifyOtp(args: Record<string, unknown>) {
        const index = calls.length;
        calls.push({ method: 'verifyOtp', args });
        return results[index] ?? { data: {}, error: null };
      },
    },
  } as unknown as SupabaseClient;
  return { client, calls };
}

const service = new OtpService();

async function rejection(run: () => Promise<unknown>): Promise<HttpException> {
  try {
    await run();
  } catch (error) {
    assert.ok(error instanceof HttpException, 'a mapped HttpException is expected');
    return error;
  }
  assert.fail('expected the call to reject');
}

const SESSION = {
  access_token: 'at',
  refresh_token: 'rt',
  expires_at: 1_800_000_000,
};

describe('otp validation', () => {
  test('a phone must be E.164', () => {
    assert.equal(assertPhone('+989121234567'), '+989121234567');
    assert.equal(assertPhone(' +989121234567 '), '+989121234567');
    assert.throws(() => assertPhone('09121234567'), HttpException);
    assert.throws(() => assertPhone('+98 912 123 4567'), HttpException);
    assert.throws(() => assertPhone(12345), HttpException);
  });

  test('a code must be six digits', () => {
    assert.equal(assertOtpCode('123456'), '123456');
    assert.throws(() => assertOtpCode('12345'), HttpException);
    assert.throws(() => assertOtpCode('abcder'), HttpException);
  });
});

describe('otp send', () => {
  test('a valid phone reaches Supabase and answers sent', async () => {
    const { client, calls } = fakeClient([]);
    const out = await service.send(client, '+989121234567');
    assert.deepEqual(out, { sent: true });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.method, 'signInWithOtp');
    assert.deepEqual(calls[0]!.args, { phone: '+989121234567' });
  });

  test('a rate limit is a 429 the client can back off on', async () => {
    const { client } = fakeClient([{ data: {}, error: { status: 429, message: 'Too many requests' } }]);
    const outcome = await rejection(() => service.send(client, '+989121234567'));
    assert.equal(outcome.getStatus(), 429);
    const body = outcome.getResponse() as { code: string };
    assert.equal(body.code, 'OTP_RATE_LIMITED');
  });

  test('every other send failure is the same opaque 502', async () => {
    const { client } = fakeClient([{ data: {}, error: { status: 422, message: 'invalid phone' } }]);
    const outcome = await rejection(() => service.send(client, '+989121234567'));
    assert.equal(outcome.getStatus(), 502);
    const body = outcome.getResponse() as { code: string };
    assert.equal(body.code, 'OTP_SEND_FAILED');
    // The upstream message never reaches the caller.
    assert.ok(!(outcome.getResponse() as { message: string }).message.includes('invalid phone'));
  });
});

describe('otp verify', () => {
  test('a correct code answers the session the client signs in with', async () => {
    const { client, calls } = fakeClient([
      { data: { session: SESSION, user: { id: 'u1', phone: '+989121234567' } }, error: null },
    ]);
    const out = await service.verify(client, '+989121234567', '123456');
    assert.equal(out.accessToken, 'at');
    assert.equal(out.refreshToken, 'rt');
    assert.equal(out.userId, 'u1');
    assert.equal(out.phone, '+989121234567');
    assert.equal(out.expiresAt, new Date(1_800_000_000 * 1000).toISOString());
    assert.deepEqual(calls[0]!.args, { phone: '+989121234567', token: '123456', type: 'sms' });
  });

  test('a wrong code is a 401, not a leak of the upstream text', async () => {
    const { client } = fakeClient([
      { data: {}, error: { status: 400, message: 'Invalid token' } },
    ]);
    const outcome = await rejection(() => service.verify(client, '+989121234567', '000000'));
    assert.equal(outcome.getStatus(), 401);
    const body = outcome.getResponse() as { code: string; message: string };
    assert.equal(body.code, 'OTP_INVALID');
    assert.ok(!body.message.includes('Invalid token'));
  });

  test('a verify that answers without a session is also a 401', async () => {
    const { client } = fakeClient([{ data: { session: null, user: null }, error: null }]);
    const outcome = await rejection(() => service.verify(client, '+989121234567', '123456'));
    assert.equal(outcome.getStatus(), 401);
  });
});
