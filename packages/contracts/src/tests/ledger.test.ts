import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { LedgerEntry, Money } from '../index.js';
import {
  Currency,
  DEFAULT_FEE_CONFIG,
  LedgerAccountCode,
  LedgerEntryType,
  MAX_PG_BIGINT,
  TldDomainError,
  assertLedgerBalanced,
  buildEscrowFundedEntries,
  buildFeeReleaseEntries,
  calculateFee,
  moneyFromRials,
} from '../index.js';

const createdAt = '2026-01-01T00:00:00.000Z';
const grossAmount = moneyFromRials(1_000_000n);
const ID_A = '11111111-1111-4111-8111-111111111111';
const ID_B = '22222222-2222-4222-8222-222222222222';

function entryFixture(overrides: Partial<LedgerEntry> = {}): LedgerEntry {
  return {
    id: ID_A,
    transactionRef: 'manual',
    accountCode: LedgerAccountCode.ESCROW_CASH,
    entryType: LedgerEntryType.DEBIT,
    amount: moneyFromRials(1_000n),
    description: 'fixture',
    createdAt,
    ...overrides,
  };
}

function creditFixture(transactionRef: string, overrides: Partial<LedgerEntry> = {}): LedgerEntry {
  return entryFixture({
    id: ID_B,
    transactionRef,
    accountCode: LedgerAccountCode.SHIPPER_ESCROW_LIABILITY,
    entryType: LedgerEntryType.CREDIT,
    ...overrides,
  });
}

test('funding the escrow is balanced and deeply frozen', () => {
  const transaction = buildEscrowFundedEntries({
    transactionRef: 'escrow-fund-1',
    grossAmount,
    createdAt,
  });

  assert.equal(transaction.ref, 'escrow-fund-1');
  assert.equal(transaction.entries.length, 2);
  assert.deepEqual(
    transaction.entries.map((entry) => [entry.entryType, entry.accountCode]),
    [
      [LedgerEntryType.DEBIT, LedgerAccountCode.ESCROW_CASH],
      [LedgerEntryType.CREDIT, LedgerAccountCode.SHIPPER_ESCROW_LIABILITY],
    ],
  );

  for (const entry of transaction.entries) {
    assert.equal(entry.amount.amount, grossAmount.amount);
    assert.equal(entry.transactionRef, 'escrow-fund-1');
    assert.equal(entry.createdAt, createdAt);
    assert.ok(entry.description.trim().length > 0);
    assert.equal(Object.isFrozen(entry), true);
    assert.equal(Object.isFrozen(entry.amount), true);
  }

  assert.equal(Object.isFrozen(transaction), true);
  assert.equal(Object.isFrozen(transaction.entries), true);
  assert.doesNotThrow(() => assertLedgerBalanced(transaction));

  assert.throws(() => {
    (transaction.entries as unknown as unknown[]).push(null);
  }, TypeError);

  assert.throws(() => {
    (transaction.entries[0] as unknown as { description: string }).description = 'tampered';
  }, TypeError);
});

test('every entry gets a fresh UUID v4 identifier', () => {
  const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
  const transaction = buildEscrowFundedEntries({
    transactionRef: 'escrow-fund-2',
    grossAmount,
    createdAt,
  });

  for (const entry of transaction.entries) {
    assert.match(entry.id, uuidV4);
  }

  assert.notEqual(transaction.entries[0]?.id, transaction.entries[1]?.id);
});

test('releasing with the default config is balanced and tax free', () => {
  const breakdown = calculateFee(grossAmount, DEFAULT_FEE_CONFIG);
  const transaction = buildFeeReleaseEntries({
    transactionRef: 'escrow-release-1',
    breakdown,
    createdAt,
  });

  assert.equal(transaction.entries.length, 3);
  assert.equal(
    transaction.entries.some((entry) => entry.accountCode === LedgerAccountCode.TAX_PAYABLE),
    false,
  );

  const [liability, driver, fee] = transaction.entries;

  assert.equal(liability?.entryType, LedgerEntryType.DEBIT);
  assert.equal(liability?.accountCode, LedgerAccountCode.SHIPPER_ESCROW_LIABILITY);
  assert.equal(liability?.amount.amount, 1_000_000n);
  assert.equal(driver?.accountCode, LedgerAccountCode.DRIVER_PAYABLE);
  assert.equal(driver?.amount.amount, 950_000n);
  assert.equal(fee?.accountCode, LedgerAccountCode.PLATFORM_FEE_REVENUE);
  assert.equal(fee?.amount.amount, 50_000n);
  assert.doesNotThrow(() => assertLedgerBalanced(transaction));
});

test('a taxed release adds a TAX_PAYABLE credit and stays balanced', () => {
  const breakdown = calculateFee(grossAmount, { platformFeeBps: 500, taxBps: 900 });
  const transaction = buildFeeReleaseEntries({
    transactionRef: 'escrow-release-2',
    breakdown,
    createdAt,
  });

  const tax = transaction.entries.find(
    (entry) => entry.accountCode === LedgerAccountCode.TAX_PAYABLE,
  );

  assert.equal(transaction.entries.length, 4);
  assert.equal(tax?.entryType, LedgerEntryType.CREDIT);
  assert.equal(tax?.amount.amount, 4_500n);
});

test('an unbalanced transaction is rejected', () => {
  assert.throws(
    () =>
      assertLedgerBalanced({
        ref: 'broken-1',
        entries: [
          entryFixture({ transactionRef: 'broken-1' }),
          creditFixture('broken-1', { amount: moneyFromRials(900n) }),
        ],
      }),
    TldDomainError,
  );
});

test('an empty transaction is rejected', () => {
  assert.throws(() => assertLedgerBalanced({ ref: 'empty', entries: [] }), TldDomainError);
});

test('entry id must be a UUID v4', () => {
  assert.throws(
    () =>
      assertLedgerBalanced({
        ref: 'bad-id',
        entries: [
          entryFixture({ id: 'not-a-uuid', transactionRef: 'bad-id' }),
          creditFixture('bad-id'),
        ],
      }),
    TldDomainError,
  );
});

test('entry createdAt must be an ISO instant with an offset', () => {
  for (const badTimestamp of [
    '2026-01-01',
    '2026-01-01T00:00:00',
    '01/01/2026',
    '2026-13-01T00:00:00Z',
  ]) {
    assert.throws(
      () =>
        assertLedgerBalanced({
          ref: 'bad-time',
          entries: [
            entryFixture({ transactionRef: 'bad-time', createdAt: badTimestamp }),
            creditFixture('bad-time'),
          ],
        }),
      TldDomainError,
      `${badTimestamp} must be rejected`,
    );
  }

  assert.doesNotThrow(() =>
    assertLedgerBalanced({
      ref: 'good-time',
      entries: [
        entryFixture({ transactionRef: 'good-time', createdAt: '2026-01-01T03:30:00+03:30' }),
        creditFixture('good-time', { createdAt: '2026-01-01T03:30:00+03:30' }),
      ],
    }),
  );
});

test('entries must reference their own transaction', () => {
  assert.throws(
    () =>
      assertLedgerBalanced({
        ref: 'ref-mismatch',
        entries: [entryFixture({ transactionRef: 'other-ref' }), creditFixture('other-ref')],
      }),
    TldDomainError,
  );
});

test('negative and oversized amounts are rejected', () => {
  const negative = { amount: -1n, currency: Currency.IRR } as unknown as Money;
  const oversized = { amount: MAX_PG_BIGINT + 1n, currency: Currency.IRR } as unknown as Money;

  for (const amount of [negative, oversized]) {
    assert.throws(
      () =>
        assertLedgerBalanced({
          ref: 'bad-amount',
          entries: [
            entryFixture({ transactionRef: 'bad-amount', amount }),
            creditFixture('bad-amount', { amount }),
          ],
        }),
      TldDomainError,
    );
  }
});

test('debit and credit currencies must match', () => {
  assert.throws(
    () =>
      assertLedgerBalanced({
        ref: 'mixed-currency',
        entries: [
          entryFixture({ transactionRef: 'mixed-currency' }),
          creditFixture('mixed-currency', {
            amount: { amount: 1_000n, currency: 'TRY' } as unknown as Money,
          }),
        ],
      }),
    TldDomainError,
  );
});

test('builders reject a negative gross amount', () => {
  const negative = { amount: -5n, currency: Currency.IRR } as unknown as Money;

  assert.throws(
    () =>
      buildEscrowFundedEntries({
        transactionRef: 'negative',
        grossAmount: negative,
        createdAt,
      }),
    TldDomainError,
  );
});

test('builders copy the input money instead of sharing it', () => {
  const gross: Money = moneyFromRials(2_500_000n);
  const breakdown = calculateFee(gross, DEFAULT_FEE_CONFIG);
  const funded = buildEscrowFundedEntries({
    transactionRef: 'copy-1',
    grossAmount: gross,
    createdAt,
  });

  assert.notEqual(funded.entries[0]?.amount, gross);
  assert.deepEqual(funded.entries[0]?.amount, gross);

  const release = buildFeeReleaseEntries({
    transactionRef: 'copy-2',
    breakdown,
    createdAt,
  });

  assert.notEqual(release.entries[0]?.amount, breakdown.grossAmount);
  assert.deepEqual(release.entries[0]?.amount, breakdown.grossAmount);
});
