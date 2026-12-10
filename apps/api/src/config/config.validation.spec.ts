import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { HttpException } from '@nestjs/common';

import {
  assertBps,
  assertExpectedUpdatedAt,
  assertKnownFields,
  assertLimit,
  assertReason,
  decodeCursor,
  encodeCursor,
} from './config.validation.js';

function rejected(run: () => unknown): { status: number; code: string; message: string } {
  try {
    run();
  } catch (caught) {
    assert.ok(caught instanceof HttpException, 'expected an HttpException');
    const body = caught.getResponse() as { code?: string; message?: string };
    return { status: caught.getStatus(), code: body.code ?? '', message: body.message ?? '' };
  }
  throw new Error('expected the call to be rejected');
}

describe('body shape', () => {
  test('the five documented fields are accepted', () => {
    const body = {
      expectedUpdatedAt: '2026-12-10 19:00:00.123456+00',
      platformFeeBps: 500,
      taxBps: 0,
      weightDiscrepancyThresholdBps: 500,
      reason: 'raise',
    };
    assert.equal(assertKnownFields(body), body);
  });

  test('an unknown field is refused', () => {
    const out = rejected(() => assertKnownFields({ reason: 'x', carrierShareBps: 100 }));
    assert.equal(out.status, 422);
    assert.equal(out.code, 'PLATFORM_CONFIG_BODY_INVALID');
  });

  test('an array body is refused', () => {
    assert.equal(rejected(() => assertKnownFields([])).code, 'PLATFORM_CONFIG_BODY_INVALID');
  });

  test('a null body is refused', () => {
    assert.equal(rejected(() => assertKnownFields(null)).code, 'PLATFORM_CONFIG_BODY_INVALID');
  });

  test('a string body is refused', () => {
    assert.equal(rejected(() => assertKnownFields('reason=x')).code, 'PLATFORM_CONFIG_BODY_INVALID');
  });
});

describe('basis points', () => {
  test('0 is accepted', () => {
    assert.equal(assertBps(0, 'taxBps'), 0);
  });

  test('10000 is accepted', () => {
    assert.equal(assertBps(10000, 'taxBps'), 10000);
  });

  test('a negative value is refused', () => {
    assert.equal(rejected(() => assertBps(-1, 'taxBps')).code, 'PLATFORM_CONFIG_RATE_INVALID');
  });

  test('10001 is refused', () => {
    assert.equal(rejected(() => assertBps(10001, 'taxBps')).code, 'PLATFORM_CONFIG_RATE_INVALID');
  });

  test('a float is refused', () => {
    assert.equal(rejected(() => assertBps(500.5, 'taxBps')).code, 'PLATFORM_CONFIG_RATE_INVALID');
  });

  test('a numeric string is refused', () => {
    assert.equal(rejected(() => assertBps('500', 'taxBps')).code, 'PLATFORM_CONFIG_RATE_INVALID');
  });

  test('null is refused', () => {
    assert.equal(rejected(() => assertBps(null, 'taxBps')).code, 'PLATFORM_CONFIG_RATE_INVALID');
  });

  test('NaN is refused', () => {
    assert.equal(rejected(() => assertBps(Number.NaN, 'taxBps')).code, 'PLATFORM_CONFIG_RATE_INVALID');
  });
});

describe('the expected version', () => {
  test('a microsecond timestamp is returned byte-identical', () => {
    const token = '2026-12-10 19:00:00.123456+00';
    assert.equal(assertExpectedUpdatedAt(token), token);
  });

  test('an ISO string with an offset is returned byte-identical', () => {
    const token = '2026-12-10T19:00:00.123456+00:00';
    assert.equal(assertExpectedUpdatedAt(token), token);
  });

  test('an empty string is refused', () => {
    assert.equal(rejected(() => assertExpectedUpdatedAt('')).code, 'PLATFORM_CONFIG_VERSION_REQUIRED');
  });

  test('65 characters are refused', () => {
    assert.equal(rejected(() => assertExpectedUpdatedAt('9'.repeat(65))).code, 'PLATFORM_CONFIG_VERSION_REQUIRED');
  });

  test('a number is refused', () => {
    assert.equal(rejected(() => assertExpectedUpdatedAt(1733857200000)).code, 'PLATFORM_CONFIG_VERSION_REQUIRED');
  });

  test('undefined is refused', () => {
    assert.equal(rejected(() => assertExpectedUpdatedAt(undefined)).code, 'PLATFORM_CONFIG_VERSION_REQUIRED');
  });
});

describe('the reason', () => {
  test('one character is accepted', () => {
    assert.equal(assertReason('x'), 'x');
  });

  test('1000 characters are accepted', () => {
    assert.equal(assertReason('x'.repeat(1000)).length, 1000);
  });

  test('an empty string is refused', () => {
    assert.equal(rejected(() => assertReason('')).code, 'CONFIG_REASON_REQUIRED');
  });

  test('a blank string is refused', () => {
    assert.equal(rejected(() => assertReason('   ')).code, 'CONFIG_REASON_REQUIRED');
  });

  test('1001 characters are refused', () => {
    assert.equal(rejected(() => assertReason('x'.repeat(1001))).code, 'CONFIG_REASON_REQUIRED');
  });

  test('a non-string is refused', () => {
    assert.equal(rejected(() => assertReason(42)).code, 'CONFIG_REASON_REQUIRED');
  });
});

describe('pagination', () => {
  test('an absent limit is 25', () => {
    assert.equal(assertLimit(undefined), 25);
  });

  test('1 and 100 are accepted', () => {
    assert.equal(assertLimit('1'), 1);
    assert.equal(assertLimit('100'), 100);
  });

  test('0 is refused', () => {
    assert.equal(rejected(() => assertLimit('0')).code, 'PLATFORM_CONFIG_LIMIT_INVALID');
  });

  test('101 is refused', () => {
    assert.equal(rejected(() => assertLimit('101')).code, 'PLATFORM_CONFIG_LIMIT_INVALID');
  });

  test('a non-numeric limit is refused', () => {
    assert.equal(rejected(() => assertLimit('ten')).code, 'PLATFORM_CONFIG_LIMIT_INVALID');
  });

  test('a float limit is refused', () => {
    assert.equal(rejected(() => assertLimit('1.5')).code, 'PLATFORM_CONFIG_LIMIT_INVALID');
  });

  test('a cursor round-trips', () => {
    const cursor = encodeCursor('2026-12-10 19:00:00.123456+00', 'a1b2c3d4-0000-4000-8000-000000000001');
    assert.deepEqual(decodeCursor(cursor), {
      changedAt: '2026-12-10 19:00:00.123456+00',
      id: 'a1b2c3d4-0000-4000-8000-000000000001',
    });
  });

  test('a cursor is url-safe', () => {
    const cursor = encodeCursor('2026-12-10T19:00:00.123456+00:00', 'id');
    assert.equal(/^[A-Za-z0-9_-]+$/u.test(cursor), true);
  });

  test('an absent cursor is null', () => {
    assert.equal(decodeCursor(undefined), null);
  });

  test('garbage is refused', () => {
    assert.equal(rejected(() => decodeCursor('!!!')).code, 'PLATFORM_CONFIG_CURSOR_INVALID');
  });

  test('a cursor without a separator is refused', () => {
    const cursor = Buffer.from('no-separator', 'utf8').toString('base64url');
    assert.equal(rejected(() => decodeCursor(cursor)).code, 'PLATFORM_CONFIG_CURSOR_INVALID');
  });
});
