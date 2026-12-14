import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  ACCOUNT_LABELS,
  ENTRY_TYPE_LABELS,
  FINANCE_STATUS_FILTERS,
  FINANCE_STATUS_LABELS,
  PURPOSE_LABELS,
  canReadFinance,
  financeFailureMessage,
  formatIrr,
} from '../lib/finance';

test('only an active super admin or finance admin may open the finance screen', () => {
  assert.equal(canReadFinance('super_admin'), true);
  assert.equal(canReadFinance('finance_admin'), true);
  for (const role of ['ops_admin', 'dispute_arbitrator', 'driver', 'individual_shipper', null, undefined, '']) {
    assert.equal(canReadFinance(role), false, `role ${String(role)} must not read finance`);
  }
});

test('every status filter has a Persian label and all is first', () => {
  assert.equal(FINANCE_STATUS_FILTERS[0], 'all');
  for (const status of FINANCE_STATUS_FILTERS) {
    assert.equal(typeof FINANCE_STATUS_LABELS[status], 'string', `label for ${status}`);
    assert.ok((FINANCE_STATUS_LABELS[status] ?? '').length > 0);
  }
  assert.equal(FINANCE_STATUS_FILTERS.length, 7);
});

test('every ledger account, entry type and purpose has a label', () => {
  for (const code of [
    'escrow_cash',
    'shipper_escrow_liability',
    'driver_payable',
    'platform_fee_revenue',
    'tax_payable',
  ]) {
    assert.ok(ACCOUNT_LABELS[code], `label for ${code}`);
  }
  assert.deepEqual(Object.keys(ENTRY_TYPE_LABELS).sort(), ['credit', 'debit']);
  assert.deepEqual(Object.keys(PURPOSE_LABELS).sort(), ['funding', 'release']);
});

test('formatIrr groups digits and never loses a rial', () => {
  assert.equal(formatIrr('5000000'), '5٬000٬000 ریال');
  assert.equal(formatIrr('0'), '0 ریال');
  assert.equal(formatIrr('999'), '999 ریال');
  assert.equal(formatIrr('1000'), '1٬000 ریال');
  assert.equal(formatIrr('-2500000'), '-2٬500٬000 ریال');
  assert.equal(formatIrr('9007199254740993'), '9٬007٬199٬254٬740٬993 ریال');
  assert.equal(formatIrr(null), '—');
  assert.equal(formatIrr(''), '—');
});

test('a refusal and a missing escrow each get their own message', () => {
  assert.match(financeFailureMessage({ code: 'FINANCE_FORBIDDEN' }), /سوپر ادمین/u);
  assert.match(financeFailureMessage({ code: 'FINANCE_ESCROW_NOT_FOUND' }), /پیدا نشد/u);
  assert.match(financeFailureMessage({ code: 'SOMETHING_ELSE' }), /خطا در ارتباط/u);
  assert.match(financeFailureMessage(null), /خطا در ارتباط/u);
});
