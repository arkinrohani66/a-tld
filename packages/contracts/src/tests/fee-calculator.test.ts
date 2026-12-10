import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { FeeConfig } from '../index.js';
import {
  DEFAULT_FEE_CONFIG,
  FEE_ROUNDING_MODE,
  MAX_PG_BIGINT,
  TldDomainError,
  calculateFee,
  moneyFromRials,
} from '../index.js';

const rials = (amount: bigint) => moneyFromRials(amount);

test('default fee configuration is 5% with no tax and is deeply frozen', () => {
  assert.deepEqual(DEFAULT_FEE_CONFIG, { platformFeeBps: 500, taxBps: 0 });
  assert.equal(Object.isFrozen(DEFAULT_FEE_CONFIG), true);
  assert.throws(() => {
    (DEFAULT_FEE_CONFIG as unknown as { platformFeeBps: number }).platformFeeBps = 100;
  }, TypeError);
});

test('the rounding mode is explicitly floor', () => {
  assert.equal(FEE_ROUNDING_MODE, 'floor');
});

test('5% of 10,000,000 rials leaves 9,500,000 for the driver', () => {
  const breakdown = calculateFee(rials(10_000_000n), DEFAULT_FEE_CONFIG);

  assert.equal(breakdown.grossAmount.amount, 10_000_000n);
  assert.equal(breakdown.platformFee.amount, 500_000n);
  assert.equal(breakdown.taxOnFee.amount, 0n);
  assert.equal(breakdown.totalDeductions.amount, 500_000n);
  assert.equal(breakdown.netDriverAmount.amount, 9_500_000n);
});

test('fractional rials are floored, never rounded up', () => {
  const breakdown = calculateFee(rials(9_999n), DEFAULT_FEE_CONFIG);

  assert.equal(breakdown.platformFee.amount, 499n);
  assert.equal(breakdown.netDriverAmount.amount, 9_500n);
});

test('tax is charged on the platform fee, not on the gross amount', () => {
  const config: FeeConfig = { platformFeeBps: 500, taxBps: 900 };
  const breakdown = calculateFee(rials(1_000_000n), config);

  assert.equal(breakdown.platformFee.amount, 50_000n);
  assert.equal(breakdown.taxOnFee.amount, 4_500n);
  assert.equal(breakdown.totalDeductions.amount, 54_500n);
  assert.equal(breakdown.netDriverAmount.amount, 945_500n);
});

test('a zero gross amount produces an empty breakdown', () => {
  const breakdown = calculateFee(rials(0n), DEFAULT_FEE_CONFIG);

  assert.equal(breakdown.platformFee.amount, 0n);
  assert.equal(breakdown.taxOnFee.amount, 0n);
  assert.equal(breakdown.totalDeductions.amount, 0n);
  assert.equal(breakdown.netDriverAmount.amount, 0n);
});

test('the breakdown always balances', () => {
  const configs: FeeConfig[] = [
    { platformFeeBps: 0, taxBps: 0 },
    { platformFeeBps: 500, taxBps: 0 },
    { platformFeeBps: 500, taxBps: 900 },
    { platformFeeBps: 250, taxBps: 1000 },
    { platformFeeBps: 10_000, taxBps: 0 },
  ];
  const grossAmounts = [0n, 1n, 99n, 1_000_000n, 10_000_000n, 123_456_789n];

  for (const config of configs) {
    for (const gross of grossAmounts) {
      const breakdown = calculateFee(rials(gross), config);
      const label = `${gross} @ ${config.platformFeeBps}/${config.taxBps}`;

      assert.equal(
        breakdown.netDriverAmount.amount + breakdown.totalDeductions.amount,
        breakdown.grossAmount.amount,
        `net + deductions must equal gross for ${label}`,
      );
      assert.equal(
        breakdown.platformFee.amount + breakdown.taxOnFee.amount,
        breakdown.totalDeductions.amount,
        `fee + tax must equal deductions for ${label}`,
      );
      assert.ok(breakdown.netDriverAmount.amount >= 0n, `net must never go negative for ${label}`);
    }
  }
});

test('a fully deducted gross leaves zero for the driver', () => {
  const breakdown = calculateFee(rials(5_000n), { platformFeeBps: 10_000, taxBps: 0 });

  assert.equal(breakdown.netDriverAmount.amount, 0n);
  assert.equal(breakdown.platformFee.amount, 5_000n);
});

test('deductions that would exceed the gross amount are rejected', () => {
  assert.throws(
    () => calculateFee(rials(1n), { platformFeeBps: 10_000, taxBps: 10_000 }),
    TldDomainError,
  );
});

test('gross amounts must be non-negative and within the bigint maximum', () => {
  assert.throws(() => calculateFee(rials(-1n), DEFAULT_FEE_CONFIG), TldDomainError);
  assert.throws(() => calculateFee(rials(MAX_PG_BIGINT + 1n), DEFAULT_FEE_CONFIG), TldDomainError);
});

test('basis points must be integers between 0 and 10000', () => {
  for (const invalid of [-1, 10_001, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(
      () => calculateFee(rials(1_000n), { platformFeeBps: invalid, taxBps: 0 }),
      TldDomainError,
      `platformFeeBps=${String(invalid)} must be rejected`,
    );
    assert.throws(
      () => calculateFee(rials(1_000n), { platformFeeBps: 500, taxBps: invalid }),
      TldDomainError,
      `taxBps=${String(invalid)} must be rejected`,
    );
  }

  assert.doesNotThrow(() => calculateFee(rials(1_000n), { platformFeeBps: 0, taxBps: 10_000 }));
});

test('the breakdown is deeply frozen and shares the gross currency', () => {
  const gross = rials(2_000_000n);
  const breakdown = calculateFee(gross, DEFAULT_FEE_CONFIG);

  assert.equal(Object.isFrozen(breakdown), true);

  for (const money of [
    breakdown.grossAmount,
    breakdown.platformFee,
    breakdown.taxOnFee,
    breakdown.netDriverAmount,
    breakdown.totalDeductions,
  ]) {
    assert.equal(money.currency, gross.currency);
    assert.equal(Object.isFrozen(money), true);
  }

  assert.throws(() => {
    (breakdown as unknown as { platformFee: unknown }).platformFee = null;
  }, TypeError);
  assert.deepEqual(gross, { amount: 2_000_000n, currency: gross.currency });
});
