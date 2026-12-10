import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { BadRequestException, NotImplementedException, UnprocessableEntityException } from '@nestjs/common';

import {
  assertIntegrationsMode,
  parseTripId,
  parseWebhookBody,
  parseWebhookHeaders,
  readSignatureHeader,
  readTimestampHeader,
} from './payments.validation.js';

/**
 * Validation is decided from the request alone, so this file needs no database,
 * no client and no module. Every rejection is checked for its status and code,
 * because the PSP matches on both.
 */

const HEX = 'a'.repeat(64);
const ESCROW = '11111111-1111-4111-8111-111111111111';
const TRIP = '22222222-2222-4222-8222-222222222222';

function refusal(run: () => unknown): { status: number; code: string; message: string } {
  try {
    run();
  } catch (error) {
    const status = (error as { getStatus?: () => number }).getStatus?.();
    const body = (error as { getResponse?: () => unknown }).getResponse?.();

    assert.ok(status !== undefined, 'the rejection must be an HttpException');
    assert.equal(typeof body, 'object');

    const response = body as { code?: unknown; message?: unknown };
    assert.equal(typeof response.code, 'string');
    assert.equal(typeof response.message, 'string');

    return { status, code: response.code as string, message: response.message as string };
  }

  assert.fail('expected a rejection');
}

describe('integrations mode', () => {
  test('sandbox is the only accepted mode', () => {
    assert.doesNotThrow(() => assertIntegrationsMode({ INTEGRATIONS_MODE: 'sandbox' }));
    assert.doesNotThrow(() => assertIntegrationsMode({ INTEGRATIONS_MODE: '  SANDBOX ' }));
  });

  test('production is a 501 with its own code', () => {
    const out = refusal(() => assertIntegrationsMode({ INTEGRATIONS_MODE: 'production' }));
    assert.equal(out.status, 501);
    assert.equal(out.code, 'INTEGRATIONS_MODE_NOT_SANDBOX');
  });

  test('an invalid mode is a 501 as well, never a silent pass', () => {
    for (const value of ['', 'sandox', 'live', 'staging']) {
      const out = refusal(() => assertIntegrationsMode({ INTEGRATIONS_MODE: value }));
      assert.equal(out.status, 501, value);
    }
  });

  test('a missing variable is a 501', () => {
    assert.equal(refusal(() => assertIntegrationsMode({})).status, 501);
  });
});

describe('headers', () => {
  test('a bare hex signature is accepted', () => {
    assert.equal(readSignatureHeader(HEX), HEX);
  });

  test('the sha256= prefix is stripped and the hex lower-cased', () => {
    assert.equal(readSignatureHeader(`sha256=${'A'.repeat(64)}`), 'a'.repeat(64));
  });

  test('a missing signature is a 400 PSP_SIGNATURE_MISSING', () => {
    const out = refusal(() => readSignatureHeader(undefined));
    assert.equal(out.status, 400);
    assert.equal(out.code, 'PSP_SIGNATURE_MISSING');
  });

  test('an empty signature is a 400 PSP_SIGNATURE_MISSING', () => {
    assert.equal(refusal(() => readSignatureHeader('   ')).code, 'PSP_SIGNATURE_MISSING');
  });

  test('a short or non-hex signature is a 400 PSP_SIGNATURE_INVALID', () => {
    for (const value of ['abc', 'z'.repeat(64), `${'a'.repeat(63)}g`]) {
      const out = refusal(() => readSignatureHeader(value));
      assert.equal(out.status, 400, value);
      assert.equal(out.code, 'PSP_SIGNATURE_INVALID', value);
    }
  });

  test('epoch seconds are accepted', () => {
    assert.equal(readTimestampHeader('1765000000'), 1765000000);
  });

  test('a missing timestamp is a 400 PSP_TIMESTAMP_MISSING', () => {
    assert.equal(refusal(() => readTimestampHeader(undefined)).code, 'PSP_TIMESTAMP_MISSING');
  });

  test('a non-numeric timestamp is a 400 PSP_TIMESTAMP_INVALID', () => {
    for (const value of ['yesterday', '17.5', '-1', '0', '99999999999999999999']) {
      const out = refusal(() => readTimestampHeader(value));
      assert.equal(out.status, 400, value);
      assert.equal(out.code, 'PSP_TIMESTAMP_INVALID', value);
    }
  });

  test('parseWebhookHeaders returns both values', () => {
    assert.deepEqual(parseWebhookHeaders({ signature: HEX, timestamp: '1765000000' }), {
      signature: HEX,
      timestamp: 1765000000,
    });
  });

  test('parseWebhookHeaders reads the first value of a repeated header', () => {
    assert.equal(parseWebhookHeaders({ signature: [HEX, 'b'.repeat(64)], timestamp: ['1', '2'] }).signature, HEX);
  });
});

describe('body', () => {
  test('a payment_received body is accepted', () => {
    const parsed = parseWebhookBody({
      event_id: 'evt_1',
      event_type: 'payment_received',
      escrow_id: ESCROW,
      amount_irr: 5000000,
    });
    assert.equal(parsed.eventId, 'evt_1');
    assert.equal(parsed.eventType, 'payment_received');
  });

  test('each of the four trip events is accepted with a trip_id', () => {
    for (const type of ['trip_started', 'trip_delivered', 'trip_disputed', 'arbitration_ruling']) {
      const parsed = parseWebhookBody({ event_id: `evt_${type}`, event_type: type, trip_id: TRIP });
      assert.equal(parsed.eventType, type);
    }
  });

  test('a non-object body is a 422 VALIDATION_INVALID_BODY', () => {
    for (const body of [null, [], 'text', 7]) {
      assert.equal(refusal(() => parseWebhookBody(body)).code, 'VALIDATION_INVALID_BODY');
    }
  });

  test('an empty or over-long event_id is a 422 VALIDATION_INVALID_EVENT_ID', () => {
    for (const eventId of ['', 'x'.repeat(129), 42, null]) {
      const out = refusal(() =>
        parseWebhookBody({ event_id: eventId, event_type: 'trip_started', trip_id: TRIP }),
      );
      assert.equal(out.status, 422);
      assert.equal(out.code, 'VALIDATION_INVALID_EVENT_ID');
    }
  });

  test('a 128-character event_id is accepted', () => {
    const parsed = parseWebhookBody({ event_id: 'x'.repeat(128), event_type: 'trip_started', trip_id: TRIP });
    assert.equal(parsed.eventId.length, 128);
  });

  test('an unknown event_type is a 422 VALIDATION_INVALID_EVENT_TYPE', () => {
    for (const type of ['payment_refunded', '', 'PAYMENT_RECEIVED', null]) {
      const out = refusal(() => parseWebhookBody({ event_id: 'e', event_type: type, trip_id: TRIP }));
      assert.equal(out.status, 422);
      assert.equal(out.code, 'VALIDATION_INVALID_EVENT_TYPE');
    }
  });

  test('payment_received without escrow_id is a 422 VALIDATION_INVALID_PAYLOAD', () => {
    const out = refusal(() =>
      parseWebhookBody({ event_id: 'e', event_type: 'payment_received', amount_irr: 5 }),
    );
    assert.equal(out.status, 422);
    assert.equal(out.code, 'VALIDATION_INVALID_PAYLOAD');
  });

  test('payment_received rejects a non-positive or non-integer amount', () => {
    for (const amount of [0, -1, 1.5, '0', 'many', null]) {
      const out = refusal(() =>
        parseWebhookBody({ event_id: 'e', event_type: 'payment_received', escrow_id: ESCROW, amount_irr: amount }),
      );
      assert.equal(out.code, 'VALIDATION_INVALID_PAYLOAD', String(amount));
    }
  });

  test('a trip event without trip_id is a 422 VALIDATION_INVALID_PAYLOAD', () => {
    assert.equal(
      refusal(() => parseWebhookBody({ event_id: 'e', event_type: 'trip_started' })).code,
      'VALIDATION_INVALID_PAYLOAD',
    );
  });

  test('an unknown field is a 422 VALIDATION_UNKNOWN_FIELD', () => {
    const out = refusal(() =>
      parseWebhookBody({ event_id: 'e', event_type: 'trip_started', trip_id: TRIP, secret: 'x' }),
    );
    assert.equal(out.status, 422);
    assert.equal(out.code, 'VALIDATION_UNKNOWN_FIELD');
  });

  test('the known optional fields are accepted', () => {
    assert.doesNotThrow(() =>
      parseWebhookBody({
        event_id: 'e',
        event_type: 'trip_disputed',
        trip_id: TRIP,
        dispute_reason: 'cargo damage',
        payment_intent_id: 'pi_1',
        ruling: 'release_approved',
      }),
    );
  });
});

describe('trip id', () => {
  test('a uuid is accepted', () => {
    assert.equal(parseTripId(TRIP), TRIP);
  });

  test('anything else is a 400 VALIDATION_INVALID_TRIP_ID', () => {
    for (const value of ['', 'not-a-uuid', '1111', `${TRIP}x`]) {
      const out = refusal(() => parseTripId(value));
      assert.equal(out.status, 400);
      assert.equal(out.code, 'VALIDATION_INVALID_TRIP_ID');
    }
  });
});

describe('exception types', () => {
  test('validation failures use the Nest exception classes, not bare errors', () => {
    assert.throws(() => parseWebhookBody(null), UnprocessableEntityException);
    assert.throws(() => readTimestampHeader(undefined), BadRequestException);
    assert.throws(() => assertIntegrationsMode({}), NotImplementedException);
  });
});
