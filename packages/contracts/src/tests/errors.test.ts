import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  ERROR_MESSAGES,
  TLD_ERROR_HTTP_STATUS,
  TldDomainError,
  TldErrorCode,
  isTldDomainError,
  makeTldError,
  toTldError,
} from '../index.js';

const allCodes = Object.values(TldErrorCode);

test('makeTldError still builds the documented response envelope', () => {
  for (const code of allCodes) {
    const error = makeTldError(code, 'fa-text', 'tr-text', 'en-text');

    assert.equal(error.code, code);
    assert.deepEqual(error.message, { fa: 'fa-text', tr: 'tr-text', en: 'en-text' });
    assert.equal(error.field, null);
  }

  assert.equal(
    makeTldError(TldErrorCode.VALIDATION_ERROR, 'fa', 'tr', 'en', 'amount').field,
    'amount',
  );
});

test('every error code has a trilingual message', () => {
  assert.deepEqual(Object.keys(ERROR_MESSAGES).sort(), [...allCodes].sort());

  for (const code of allCodes) {
    const message = ERROR_MESSAGES[code];

    for (const language of ['fa', 'tr', 'en'] as const) {
      assert.equal(typeof message[language], 'string', `${code}.${language} must be a string`);
      assert.ok(message[language].trim().length > 0, `${code}.${language} must not be empty`);
    }

    assert.notEqual(message.fa, message.en);
    assert.notEqual(message.tr, message.en);
    assert.match(message.fa, /[\u0600-\u06FF]/u, `${code} fa must be Persian`);
  }
});

test('error codes are lowercase wire values', () => {
  assert.deepEqual(allCodes, [
    'validation_error',
    'not_found',
    'forbidden',
    'unauthorized',
    'conflict',
    'rate_limited',
    'integration_error',
    'internal_error',
  ]);
});

test('ERROR_MESSAGES is deeply frozen', () => {
  assert.equal(Object.isFrozen(ERROR_MESSAGES), true);

  for (const code of allCodes) {
    assert.equal(Object.isFrozen(ERROR_MESSAGES[code]), true, `${code} message must be frozen`);
  }

  assert.throws(() => {
    (ERROR_MESSAGES as unknown as Record<string, unknown>)[allCodes[0] ?? ''] = 'mutated';
  }, TypeError);
});

test('TldDomainError is a real Error subclass carrying code, messages and field', () => {
  const error = new TldDomainError(
    TldErrorCode.CONFLICT,
    { fa: 'تعارض', tr: 'Çatışma', en: 'Conflict' },
    'escrowStatus',
  );

  assert.equal(error instanceof Error, true);
  assert.equal(error instanceof TldDomainError, true);
  assert.equal(error.name, 'TldDomainError');
  assert.equal(error.code, TldErrorCode.CONFLICT);
  assert.equal(error.message, 'Conflict');
  assert.deepEqual(error.messages, { fa: 'تعارض', tr: 'Çatışma', en: 'Conflict' });
  assert.equal(error.field, 'escrowStatus');
  assert.equal(Object.isFrozen(error.messages), true);
  assert.equal(typeof error.stack, 'string');
});

test('isTldDomainError narrows only domain errors', () => {
  const domainError = new TldDomainError(TldErrorCode.INTERNAL_ERROR, {
    fa: 'خطا',
    tr: 'Hata',
    en: 'Error',
  });

  assert.equal(isTldDomainError(domainError), true);
  assert.equal(isTldDomainError(new Error('plain')), false);
  assert.equal(isTldDomainError({ code: 'validation_error' }), false);
  assert.equal(isTldDomainError(undefined), false);
});

test('toTldError converts a domain error into the wire envelope', () => {
  const envelope = toTldError(
    new TldDomainError(
      TldErrorCode.VALIDATION_ERROR,
      { fa: 'مبلغ نامعتبر', tr: 'Geçersiz tutar', en: 'Invalid amount' },
      'amount',
    ),
  );

  assert.deepEqual(envelope, {
    code: 'validation_error',
    message: { fa: 'مبلغ نامعتبر', tr: 'Geçersiz tutar', en: 'Invalid amount' },
    field: 'amount',
  });
});

test('the HTTP status map covers every code and is frozen', () => {
  assert.equal(Object.isFrozen(TLD_ERROR_HTTP_STATUS), true);
  assert.deepEqual(TLD_ERROR_HTTP_STATUS, {
    validation_error: 400,
    not_found: 404,
    forbidden: 403,
    unauthorized: 401,
    conflict: 409,
    rate_limited: 429,
    integration_error: 502,
    internal_error: 500,
  });

  for (const code of allCodes) {
    assert.ok(Number.isInteger(TLD_ERROR_HTTP_STATUS[code]), `${code} needs a status`);
  }
});
