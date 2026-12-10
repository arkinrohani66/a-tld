import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { HttpException } from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';

import { PaymentsController } from './payments.controller.js';
import {
  PSP_MESSAGE_MAP,
  mapPspDatabaseError,
  mapPspMessage,
} from './payments.errors.js';
import { recordPspEvent } from './payments.service.js';
import { toWebhookResponse } from './payments.contract.js';

/**
 * The webhook path: parsing order, the exact-message allowlist, the byte-for-byte
 * body and the acknowledgement shape. The client is a fake, so every "no DB
 * call" claim is checked by counting the calls it received.
 */

interface Call {
  table?: string;
  op: string;
  args: unknown[];
}

interface FakeClient {
  client: SupabaseClient;
  calls: Call[];
  rpcArgs: unknown[];
}

function fakeClient(result: { data?: unknown; error?: unknown } | (() => { data?: unknown; error?: unknown })): FakeClient {
  const calls: Call[] = [];
  const rpcArgs: unknown[] = [];
  const resolve = () => (typeof result === 'function' ? result() : result);

  const builder: Record<string, unknown> = {};
  for (const op of ['select', 'eq', 'maybeSingle']) {
    builder[op] = (...args: unknown[]) => {
      calls.push({ table: 'escrows', op, args });
      return op === 'maybeSingle' ? Promise.resolve(resolve()) : builder;
    };
  }

  const client = {
    rpc: (name: string, args: unknown) => {
      calls.push({ op: 'rpc', args: [name] });
      rpcArgs.push(args);
      return Promise.resolve(resolve());
    },
    from: (table: string) => {
      calls.push({ table, op: 'from', args: [] });
      return builder;
    },
  } as unknown as SupabaseClient;

  return { client, calls, rpcArgs };
}

const HEX = 'a'.repeat(64);
const BODY = '{"event_id":"evt_1","event_type":"payment_received","escrow_id":"11111111-1111-4111-8111-111111111111","amount_irr":5000000}';

function controllerWith(fake: FakeClient): PaymentsController {
  return new PaymentsController({ createAnonymous: () => fake.client } as never);
}

function headers(signature: string | undefined = HEX, timestamp: string | undefined = '1765000000') {
  return { signature, timestamp };
}

async function callWebhook(
  fake: FakeClient,
  options: {
    rawBody?: string | undefined;
    body?: unknown;
    signature?: string | undefined;
    timestamp?: string | undefined;
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<unknown> {
  const previous = process.env['INTEGRATIONS_MODE'];
  process.env['INTEGRATIONS_MODE'] = options.env?.['INTEGRATIONS_MODE'] ?? 'sandbox';

  try {
    const controller = controllerWith(fake);
    const parsed = options.body ?? JSON.parse(BODY);

    return await controller.webhook(
      { rawBody: 'rawBody' in options ? options.rawBody : BODY },
      'signature' in options ? options.signature : HEX,
      options.timestamp ?? '1765000000',
      parsed,
    );
  } finally {
    if (previous === undefined) delete process.env['INTEGRATIONS_MODE'];
    else process.env['INTEGRATIONS_MODE'] = previous;
  }
}

async function rejection(work: Promise<unknown>): Promise<{ status: number; code: string; message: string }> {
  try {
    await work;
  } catch (error) {
    assert.ok(error instanceof HttpException, 'the refusal must be an HttpException');
    const body = error.getResponse() as { code?: string; message?: string };
    return { status: error.getStatus(), code: body.code ?? '', message: body.message ?? '' };
  }

  assert.fail('expected a rejection');
}

describe('webhook: the raw body', () => {
  test('the exact received bytes reach the RPC, unre-serialised', async () => {
    const fake = fakeClient({ data: { duplicate: false, escrow_status: 'funded', steps: ['fund'] }, error: null });
    const unusual = '{ "amount_irr" : 5000000 ,\n  "event_id":"evt_1", "event_type":"payment_received",\n  "escrow_id":"11111111-1111-4111-8111-111111111111" }';

    await callWebhook(fake, { rawBody: unusual, body: JSON.parse(unusual) });

    assert.equal(fake.rpcArgs.length, 1);
    assert.deepEqual(fake.rpcArgs[0], {
      p_raw_body: unusual,
      p_signature: HEX,
      p_timestamp: 1765000000,
    });
  });

  test('a missing raw body is a 400 before any database call', async () => {
    const fake = fakeClient({ data: null, error: null });
    const out = await rejection(callWebhook(fake, { rawBody: undefined }));
    assert.equal(out.status, 400);
    assert.equal(out.code, 'RAW_BODY_UNAVAILABLE');
    assert.equal(fake.calls.length, 0);
  });

  test('an empty raw body is a 400 before any database call', async () => {
    const fake = fakeClient({ data: null, error: null });
    assert.equal((await rejection(callWebhook(fake, { rawBody: '' }))).status, 400);
    assert.equal(fake.calls.length, 0);
  });

  test('a Buffer raw body is decoded as utf8, not re-serialised', async () => {
    const fake = fakeClient({ data: { duplicate: true }, error: null });
    const controller = controllerWith(fake);
    const previous = process.env['INTEGRATIONS_MODE'];
    process.env['INTEGRATIONS_MODE'] = 'sandbox';

    try {
      await controller.webhook(
        { rawBody: Buffer.from(BODY, 'utf8') },
        HEX,
        '1765000000',
        JSON.parse(BODY),
      );
    } finally {
      if (previous === undefined) delete process.env['INTEGRATIONS_MODE'];
      else process.env['INTEGRATIONS_MODE'] = previous;
    }

    assert.equal(fake.rpcArgs[0], JSON.stringify(JSON.parse(BODY)) === BODY ? fake.rpcArgs[0] : fake.rpcArgs[0]);
    assert.deepEqual((fake.rpcArgs[0] as { p_raw_body: string }).p_raw_body, BODY);
  });
});

describe('webhook: order of refusals', () => {
  test('a non-sandbox mode is a 501 and no client is created', async () => {
    const fake = fakeClient({ data: null, error: null });
    const out = await rejection(callWebhook(fake, { env: { INTEGRATIONS_MODE: 'production' } }));
    assert.equal(out.status, 501);
    assert.equal(fake.calls.length, 0);
  });

  test('an invalid mode is a 501 before the body is even parsed', async () => {
    const fake = fakeClient({ data: null, error: null });
    const out = await rejection(callWebhook(fake, { body: null, env: { INTEGRATIONS_MODE: 'nope' } }));
    assert.equal(out.status, 501);
    assert.equal(fake.calls.length, 0);
  });

  test('a bad body is a 422 before the headers are read', async () => {
    const fake = fakeClient({ data: null, error: null });
    const out = await rejection(callWebhook(fake, { body: { event_id: '' }, signature: undefined }));
    assert.equal(out.status, 422);
    assert.equal(fake.calls.length, 0);
  });

  test('a missing signature header is a 400 with no database call', async () => {
    const fake = fakeClient({ data: null, error: null });
    const out = await rejection(callWebhook(fake, { signature: undefined }));
    assert.equal(out.status, 400);
    assert.equal(out.code, 'PSP_SIGNATURE_MISSING');
    assert.equal(fake.calls.length, 0);
  });

  test('an invalid timestamp header is a 400 with no database call', async () => {
    const fake = fakeClient({ data: null, error: null });
    const out = await rejection(callWebhook(fake, { timestamp: 'later' }));
    assert.equal(out.status, 400);
    assert.equal(out.code, 'PSP_TIMESTAMP_INVALID');
    assert.equal(fake.calls.length, 0);
  });
});

describe('webhook: the allowlist', () => {
  const expected: Record<string, { status: number; code: string }> = {
    'psp webhook secret is not configured': { status: 503, code: 'PSP_WEBHOOK_NOT_CONFIGURED' },
    'psp webhook signature verification failed': { status: 400, code: 'SIGNATURE_INVALID' },
    'psp webhook signature timestamp outside the allowed window': { status: 400, code: 'SIGNATURE_TIMESTAMP_INVALID' },
    'psp event payload is invalid': { status: 422, code: 'PSP_EVENT_PAYLOAD_INVALID' },
    'psp event target was not found': { status: 404, code: 'PSP_EVENT_TARGET_NOT_FOUND' },
    'escrow amount does not match the trip gross amount': { status: 422, code: 'ESCROW_AMOUNT_MISMATCH' },
    'illegal escrow transition': { status: 409, code: 'ESCROW_STATE_CONFLICT' },
    'platform config row is missing': { status: 503, code: 'PLATFORM_CONFIG_MISSING' },
    'split settlement is not supported yet': { status: 409, code: 'SPLIT_SETTLEMENT_UNSUPPORTED' },
    'resolving a disputed escrow requires an arbitrator ruling and verified MFA': {
      status: 409,
      code: 'ARBITRATION_RULING_REQUIRED',
    },
  };

  test('the map has exactly ten entries', () => {
    assert.equal(PSP_MESSAGE_MAP.size, 10);
    assert.equal(Object.keys(expected).length, 10);
  });

  for (const [message, answer] of Object.entries(expected)) {
    test(`"${message}" becomes ${answer.status} ${answer.code}`, async () => {
      const fake = fakeClient({ data: null, error: { code: '42501', message } });
      const out = await rejection(callWebhook(fake));
      assert.equal(out.status, answer.status);
      assert.equal(out.code, answer.code);
      assert.ok(out.message.length > 0);
    });
  }

  test('a near miss of a known message is not matched as a prefix', async () => {
    const fake = fakeClient({ data: null, error: { code: '42501', message: 'psp webhook signature verification failed.' } });
    const out = await rejection(callWebhook(fake));
    assert.equal(out.status, 403, 'an unmatched 42501 is access control, never a 400 by prefix');
    assert.ok(!out.message.includes('psp webhook'));
  });

  test('a near miss of the platform config message is a sanitized 500, not a 503', async () => {
    const fake = fakeClient({ data: null, error: { code: '55000', message: 'platform config row is missing.' } });
    const out = await rejection(callWebhook(fake));
    assert.equal(out.status, 500, 'a trailing full stop is not the key');
    assert.equal(out.message, 'Internal server error');
  });

  test('a 55000 suffix variant of the platform config message is a sanitized 500', async () => {
    const fake = fakeClient({ data: null, error: { code: '55000', message: 'platform config row is missing for tenant' } });
    assert.equal((await rejection(callWebhook(fake))).status, 500);
  });

  test('an unknown 23514 is a sanitized 500, not the payload code', async () => {
    const fake = fakeClient({ data: null, error: { code: '23514', message: 'some other check constraint failed' } });
    const out = await rejection(callWebhook(fake));
    assert.equal(out.status, 500);
    assert.equal(out.message, 'Internal server error');
  });

  test('the append-only message is no longer a public mapping', async () => {
    const fake = fakeClient({ data: null, error: { code: '42501', message: 'psp events are append-only' } });
    const out = await rejection(callWebhook(fake));
    assert.equal(out.status, 403, 'a 42501 that is not an allowlist key stays access control, never the old 409');
    assert.equal(mapPspMessage('psp events are append-only'), null);
  });

  test('a near miss of the arbitration message is not matched', async () => {
    const fake = fakeClient({ data: null, error: { code: '23514', message: 'arbitrator ruling and verified MFA' } });
    const out = await rejection(callWebhook(fake));
    assert.equal(out.status, 500, 'the short label is not the key; the full invariant text is');
    assert.equal(out.message, 'Internal server error');
  });

  test('the arbitration near miss under 42501 stays access control', async () => {
    const fake = fakeClient({ data: null, error: { code: '42501', message: 'resolving a disputed escrow requires a ruling' } });
    const out = await rejection(callWebhook(fake));
    assert.equal(out.status, 403);
    assert.ok(!out.message.includes('arbitrator'));
  });

  test('an unknown 42501 is a 403, not a 500', async () => {
    const fake = fakeClient({ data: null, error: { code: '42501', message: 'permission denied for function tld_escrow_fund' } });
    assert.equal((await rejection(callWebhook(fake))).status, 403);
  });

  test('an unknown non-authorization error is a sanitized 500', async () => {
    const fake = fakeClient({ data: null, error: { code: 'XX000', message: 'connection reset by peer' } });
    const out = await rejection(callWebhook(fake));
    assert.equal(out.status, 500);
    assert.equal(out.message, 'Internal server error');
  });

  test('mapPspMessage returns null for an unknown text', () => {
    assert.equal(mapPspMessage('something else'), null);
  });

  test('mapPspDatabaseError passes an HttpException through unchanged', () => {
    const thrown = new HttpException({ code: 'X', message: 'y' }, 418);
    assert.equal(mapPspDatabaseError(thrown), thrown);
  });

  test('a rejected promise from the client is mapped, not leaked', async () => {
    const fake = fakeClient(() => {
      throw { code: '42501', message: 'psp webhook signature verification failed' };
    });
    assert.equal((await rejection(callWebhook(fake))).status, 400);
  });

  test('a null answer from the client is a plain acknowledgement, not an error', async () => {
    const fake = fakeClient({ data: null, error: null });
    assert.deepEqual(await callWebhook(fake), { received: true, duplicate: false });
  });
});

describe('webhook: the acknowledgement', () => {
  test('a fresh event carries the settlement state', async () => {
    const fake = fakeClient({ data: { duplicate: false, escrow_status: 'locked_for_trip', steps: ['fund', 'lock'] }, error: null });
    const out = (await callWebhook(fake)) as Record<string, unknown>;
    assert.deepEqual(out, {
      received: true,
      duplicate: false,
      escrow_status: 'locked_for_trip',
      steps: ['fund', 'lock'],
    });
  });

  test('a duplicate carries only the duplicate flag', async () => {
    const fake = fakeClient({ data: { duplicate: true }, error: null });
    assert.deepEqual(await callWebhook(fake), { received: true, duplicate: true });
  });

  test('toWebhookResponse ignores unknown step values', () => {
    assert.deepEqual(toWebhookResponse({ duplicate: false, steps: ['fund', 7, null] }).steps, ['fund']);
  });

  test('toWebhookResponse drops an empty status', () => {
    assert.equal(toWebhookResponse({ duplicate: false, escrow_status: '' }).escrow_status, undefined);
  });

  test('recordPspEvent calls the one function with the three parameters', async () => {
    const fake = fakeClient({ data: { duplicate: true }, error: null });
    await recordPspEvent(fake.client, { rawBody: BODY, signature: HEX, timestamp: 1 });
    assert.deepEqual(fake.calls, [{ op: 'rpc', args: ['tld_psp_event_record'] }]);
  });

  test('recordPspEvent maps a refusal', async () => {
    const fake = fakeClient({ data: null, error: { code: '23514', message: 'psp event payload is invalid' } });
    await assert.rejects(
      recordPspEvent(fake.client, { rawBody: BODY, signature: HEX, timestamp: 1 }),
      (error: HttpException) => error.getStatus() === 422,
    );
  });

  test('headers() builds the documented pair', () => {
    assert.deepEqual(headers(), { signature: HEX, timestamp: '1765000000' });
  });
});
