import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';

import { SmsGateway } from './sms.gateway.js';
import {
  parseHookPayload,
  signingKey,
  toIranianMobile,
  verifyHookSignature,
} from './otp-hook.validation.js';

/**
 * The OTP SMS hook: the signature is the authentication, the payload is
 * bounded, and the provider call is the only outward effect.
 */

const SECRET = `v1,whsec_${Buffer.from('test-secret-value').toString('base64')}`;

function sign(body: string, id = 'msg_1', timestamp = '1765000000'): string {
  const b64 = createHmac('sha256', signingKey(SECRET)).update(`${id}.${timestamp}.${body}`).digest('base64');
  return `v1,${b64}`;
}

const BODY = JSON.stringify({
  user: { id: '11111111-1111-4111-8111-111111111111', phone: '+989120000000' },
  sms: { otp: '123456' },
});

describe('the hook signature', () => {
  test('a matching signature passes and a tampered one fails', () => {
    const headers = { id: 'msg_1', timestamp: '1765000000', signature: sign(BODY) };
    assert.equal(verifyHookSignature(SECRET, BODY, headers), true);

    const tampered = { ...headers, signature: sign(BODY.replace('123456', '654321')) };
    assert.equal(verifyHookSignature(SECRET, BODY, tampered), false);
  });

  test('any of several space-separated signatures may match', () => {
    const headers = {
      id: 'msg_1',
      timestamp: '1765000000',
      signature: `v1,AAAA ${sign(BODY)}`,
    };
    assert.equal(verifyHookSignature(SECRET, BODY, headers), true);
  });

  test('a wrong secret fails', () => {
    const headers = { id: 'msg_1', timestamp: '1765000000', signature: sign(BODY) };
    assert.equal(verifyHookSignature(`v1,whsec_${Buffer.from('another-secret').toString('base64')}`, BODY, headers), false);
  });
});

describe('the hook payload', () => {
  test('a well-formed payload parses', () => {
    const payload = parseHookPayload(JSON.parse(BODY));
    assert.equal(payload.sms.otp, '123456');
  });

  test('a missing or malformed field is refused', () => {
    for (const bad of [
      {},
      { user: { id: 'nope', phone: '+989120000000' }, sms: { otp: '123456' } },
      { user: { id: '11111111-1111-4111-8111-111111111111', phone: 'x' }, sms: { otp: '123456' } },
      { user: { id: '11111111-1111-4111-8111-111111111111', phone: '+989120000000' }, sms: { otp: 'abc' } },
    ]) {
      assert.throws(() => parseHookPayload(bad), `must reject ${JSON.stringify(bad)}`);
    }
  });
});

describe('the mobile normalisation', () => {
  test('every accepted shape becomes 09XXXXXXXXX', () => {
    for (const input of ['+989120000000', '989120000000', '09120000000', '9120000000']) {
      assert.equal(toIranianMobile(input), '09120000000', input);
    }
  });

  test('a non-Iranian number is refused', () => {
    assert.equal(toIranianMobile('+15551234567'), null);
  });
});

describe('the SMS gateway', () => {
  const originalFetch = globalThis.fetch;
  const sent: Array<{ url: string; body: unknown; authorization: string | undefined }> = [];
  let reply: { status: number; json: unknown } = { status: 200, json: { success: true } };

  before(() => {
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      sent.push({
        url: String(url),
        body: JSON.parse(String(init?.body)),
        authorization: (init?.headers as Record<string, string> | undefined)?.Authorization,
      });
      return new Response(JSON.stringify(reply.json), { status: reply.status });
    }) as typeof fetch;
  });

  after(() => {
    globalThis.fetch = originalFetch;
  });

  beforeEach(() => {
    sent.length = 0;
    reply = { status: 200, json: { success: true } };
  });

  test('without a token nothing is sent', async () => {
    const gateway = new SmsGateway({});
    assert.equal(gateway.configured, false);
    const outcome = await gateway.sendOtp('09120000000', '123456');
    assert.equal(outcome.sent, false);
    assert.equal(sent.length, 0);
  });

  test('with a token it posts the documented body to the provider', async () => {
    const gateway = new SmsGateway({ SMS_PROVIDER_TOKEN: 'tok', SMS_OTP_TEMPLATE_ID: '1' });
    const outcome = await gateway.sendOtp('09120000000', '123456');

    assert.equal(outcome.sent, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.url, 'https://s.api.ir/api/sw1/SmsOTP');
    assert.equal(sent[0]?.authorization, 'Bearer tok');
    assert.deepEqual(sent[0]?.body, { code: '123456', mobile: '09120000000', template: 1 });
  });

  test('a provider refusal is reported, not thrown', async () => {
    reply = { status: 200, json: { success: false, message: 'invalid token' } };
    const gateway = new SmsGateway({ SMS_PROVIDER_TOKEN: 'tok' });
    const outcome = await gateway.sendOtp('09120000000', '123456');

    assert.equal(outcome.sent, false);
    assert.ok(outcome.reason);
  });
});
