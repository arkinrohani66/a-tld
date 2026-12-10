import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Money, MoneyJSON } from '../index.js';
import {
  Currency,
  MAX_PG_BIGINT,
  TldDomainError,
  TldErrorCode,
  addMoney,
  compareMoney,
  isZeroMoney,
  moneyFromJSON,
  moneyFromRials,
  moneyToJSON,
  subtractMoney,
} from '../index.js';

test('moneyFromRials builds frozen IRR money up to the bigint maximum', () => {
  const huge = moneyFromRials(MAX_PG_BIGINT);

  assert.equal(huge.amount, 9223372036854775807n);
  assert.equal(huge.currency, Currency.IRR);
  assert.equal(Object.isFrozen(huge), true);
  assert.equal(moneyFromRials(0n).amount, 0n);
});

test('moneyFromRials rejects negatives and amounts above the bigint maximum', () => {
  assert.throws(() => moneyFromRials(-1n), TldDomainError);
  assert.throws(() => moneyFromRials(MAX_PG_BIGINT + 1n), TldDomainError);

  assert.throws(
    () => moneyFromRials(-1n),
    (error: unknown) =>
      error instanceof TldDomainError && error.code === TldErrorCode.VALIDATION_ERROR,
  );
});

test('moneyToJSON emits the amount as a decimal string', () => {
  assert.deepEqual(moneyToJSON(moneyFromRials(1500n)), {
    amount: '1500',
    currency: Currency.IRR,
  });
  assert.deepEqual(moneyToJSON(moneyFromRials(0n)), { amount: '0', currency: Currency.IRR });
});

test('moneyFromJSON accepts only canonical non-negative integer strings', () => {
  for (const amount of ['0', '1', '1500', MAX_PG_BIGINT.toString()]) {
    const money = moneyFromJSON({ amount, currency: Currency.IRR });

    assert.equal(money.amount, BigInt(amount));
    assert.equal(Object.isFrozen(money), true);
  }

  for (const amount of ['', ' ', '00', '001', '+1', '-1', '-250', '1.0', '1.5', '1e3', ' 12', '12 ', '۰۱۲', '0x10', '--1', '9223372036854775808']) {
    assert.throws(
      () => moneyFromJSON({ amount, currency: Currency.IRR }),
      TldDomainError,
      `"${amount}" must be rejected`,
    );
  }
});

test('money JSON round trip keeps exact precision', () => {
  const original = moneyFromRials(9007199254740993n);

  assert.deepEqual(moneyFromJSON(moneyToJSON(original)), original);
});

test('addMoney sums amounts and refuses to overflow the bigint maximum', () => {
  assert.deepEqual(addMoney(moneyFromRials(1200n), moneyFromRials(300n)), {
    amount: 1500n,
    currency: Currency.IRR,
  });

  assert.throws(() => addMoney(moneyFromRials(MAX_PG_BIGINT), moneyFromRials(1n)), TldDomainError);
});

test('subtractMoney never produces a negative balance', () => {
  assert.deepEqual(subtractMoney(moneyFromRials(1000n), moneyFromRials(400n)), {
    amount: 600n,
    currency: Currency.IRR,
  });

  assert.throws(() => subtractMoney(moneyFromRials(400n), moneyFromRials(1000n)), TldDomainError);
});

test('compareMoney orders amounts', () => {
  assert.equal(compareMoney(moneyFromRials(1n), moneyFromRials(2n)), -1);
  assert.equal(compareMoney(moneyFromRials(2n), moneyFromRials(2n)), 0);
  assert.equal(compareMoney(moneyFromRials(3n), moneyFromRials(2n)), 1);
});

test('isZeroMoney only accepts an exact zero', () => {
  assert.equal(isZeroMoney(moneyFromRials(0n)), true);
  assert.equal(isZeroMoney(moneyFromRials(1n)), false);
});

test('operations refuse to mix currencies', () => {
  const lira = { amount: 100n, currency: 'TRY' } as unknown as Money;

  assert.throws(() => addMoney(moneyFromRials(1n), lira), TldDomainError);
  assert.throws(() => subtractMoney(moneyFromRials(1n), lira), TldDomainError);
  assert.throws(() => compareMoney(moneyFromRials(1n), lira), TldDomainError);
});

test('money values are immutable in strict mode', () => {
  const money = moneyFromRials(500n);

  assert.throws(() => {
    (money as unknown as { amount: bigint }).amount = 1n;
  }, TypeError);
});

test('money helpers never mutate their inputs', () => {
  const left: Money = moneyFromRials(500n);
  const right: Money = moneyFromRials(250n);
  const snapshot: MoneyJSON = moneyToJSON(left);

  addMoney(left, right);
  subtractMoney(left, right);
  compareMoney(left, right);

  assert.deepEqual(moneyToJSON(left), snapshot);
  assert.deepEqual(right, { amount: 250n, currency: Currency.IRR });
});
