import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  FinanceShapeError,
  toFinanceEscrowPage,
  toFinanceLedger,
  toFinanceSummary,
} from './finance.contract.js';
import { toFinanceException } from './finance.errors.js';
import { readFinanceEscrows, readFinanceLedger, readFinanceSummary } from './finance.service.js';
import { parseCursor, parseEscrowId, parseLimit, parseStatusFilter } from './finance.validation.js';

const ESCROW = '0b7f6a4c-1a2b-4c3d-8e9f-0a1b2c3d4e5f';
const TRIP = '1c8e7b5d-2b3c-4d4e-9fa0-1b2c3d4e5f60';
const LOAD = '2d9f8c6e-3c4d-4e5f-a0b1-2c3d4e5f6071';

const ESCROW_ROW = {
  escrowId: ESCROW,
  tripId: TRIP,
  loadId: LOAD,
  driverId: '3e0a9d7f-4d5e-4f60-b1c2-3d4e5f607182',
  shipperId: '4f1b0e80-5e6f-4071-c2d3-4e5f60718293',
  status: 'released',
  grossAmountIrr: '5000000',
  platformFeeBps: 500,
  taxBps: 0,
  platformFeeIrr: '250000',
  taxOnFeeIrr: '0',
  netDriverAmountIrr: '4750000',
  createdAt: '2026-12-01T09:00:00.123456+00:00',
  fundedAt: '2026-12-01T09:05:00+00:00',
  lockedAt: '2026-12-01T09:10:00+00:00',
  releasedAt: '2026-12-01T09:15:00+00:00',
  refundedAt: null,
  disputedAt: null,
  disputeReason: null,
};

interface FakeCall {
  name: string;
  args: Record<string, unknown>;
}

function fakeClient(result: { data?: unknown; error?: unknown }): {
  client: SupabaseClient;
  calls: FakeCall[];
} {
  const calls: FakeCall[] = [];
  const client = {
    rpc: (name: string, args: Record<string, unknown>) => {
      calls.push({ name, args });
      return Promise.resolve({ data: result.data ?? null, error: result.error ?? null });
    },
  } as unknown as SupabaseClient;

  return { client, calls };
}

function statusOf(error: unknown): { status: number; code: string } {
  const exception = toFinanceException(error);

  return { status: exception.getStatus(), code: (exception.getResponse() as { code: string }).code };
}

describe('finance query parsing', () => {
  test('status defaults to all and accepts every escrow status', () => {
    assert.equal(parseStatusFilter(undefined), 'all');
    assert.equal(parseStatusFilter(''), 'all');
    for (const status of ['pending', 'funded', 'locked_for_trip', 'released', 'refunded', 'disputed']) {
      assert.equal(parseStatusFilter(status), status);
    }
  });

  test('an unknown status is a 400 before the database sees it', () => {
    assert.throws(() => parseStatusFilter('settled'), (error: unknown) => {
      const response = (error as { getResponse(): { code: string } }).getResponse();
      assert.equal(response.code, 'FINANCE_QUERY_INVALID');
      return true;
    });
    assert.throws(() => parseStatusFilter(['funded', 'released']), /status must be a single value/u);
  });

  test('limit defaults to 25 and refuses 0, 101 and a word', () => {
    assert.equal(parseLimit(undefined), 25);
    assert.equal(parseLimit('1'), 1);
    assert.equal(parseLimit('100'), 100);
    for (const bad of ['0', '101', 'abc', '-1', '1.5']) {
      assert.throws(() => parseLimit(bad), /limit/u, `limit ${bad} must be refused`);
    }
  });

  test('cursor is null unless it is exactly the shape this route issues', () => {
    assert.equal(parseCursor(undefined), null);
    assert.equal(parseCursor(''), null);
    const cursor = '2026-12-01T09:00:00.123456+00:00|0b7f6a4c-1a2b-4c3d-8e9f-0a1b2c3d4e5f';
    assert.equal(parseCursor(cursor), cursor);
    for (const bad of ['2026-12-01T09:00:00Z', 'not-a-cursor', `${ESCROW}`]) {
      assert.throws(() => parseCursor(bad), /cursor/u);
    }
  });

  test('escrow id must be a uuid and is lowercased', () => {
    assert.equal(parseEscrowId(ESCROW.toUpperCase()), ESCROW);
    assert.throws(() => parseEscrowId('escrow-1'), /uuid/u);
    assert.throws(() => parseEscrowId(undefined), /uuid/u);
  });
});

describe('finance reads', () => {
  test('the summary calls tld_finance_summary with no arguments', async () => {
    const { client, calls } = fakeClient({
      data: {
        escrows: {
          total: 1,
          byStatus: [
            {
              status: 'released',
              count: 1,
              grossIrr: '5000000',
              platformFeeIrr: '250000',
              taxIrr: '0',
              netDriverIrr: '4750000',
            },
          ],
        },
        ledger: {
          transactionCount: 2,
          entryCount: 5,
          debitIrr: '10000000',
          creditIrr: '10000000',
          balanced: true,
        },
      },
    });

    const summary = await readFinanceSummary(client);
    assert.deepEqual(calls, [{ name: 'tld_finance_summary', args: {} }]);
    assert.equal(summary.escrows.total, 1);
    assert.equal(summary.ledger.balanced, true);
    assert.equal(summary.escrows.byStatus[0]?.grossIrr, '5000000');
  });

  test('the escrow page sends null for all and passes the cursor through', async () => {
    const { client, calls } = fakeClient({ data: { items: [ESCROW_ROW], nextCursor: null } });
    const page = await readFinanceEscrows(client, { status: 'all', limit: 25, cursor: null });
    assert.deepEqual(calls, [
      {
        name: 'tld_finance_escrow_page',
        args: { p_status: null, p_limit: 25, p_cursor: null },
      },
    ]);
    assert.equal(page.items.length, 1);
    assert.equal(page.nextCursor, null);

    const second = fakeClient({ data: { items: [], nextCursor: null } });
    await readFinanceEscrows(second.client, {
      status: 'disputed',
      limit: 5,
      cursor: '2026-12-01T09:00:00.123456+00:00|0b7f6a4c-1a2b-4c3d-8e9f-0a1b2c3d4e5f',
    });
    assert.deepEqual(second.calls[0]?.args, {
      p_status: 'disputed',
      p_limit: 5,
      p_cursor: '2026-12-01T09:00:00.123456+00:00|0b7f6a4c-1a2b-4c3d-8e9f-0a1b2c3d4e5f',
    });
  });

  test('the ledger sends the escrow id and returns the shape unchanged', async () => {
    const { client, calls } = fakeClient({
      data: {
        escrow: ESCROW_ROW,
        transactions: [
          {
            id: '5a2c1f91-6f70-4182-d3e4-5f6071829304',
            purpose: 'release',
            idempotencyKey: `release:${ESCROW}`,
            reversesTransactionId: null,
            createdAt: '2026-12-01T09:15:00+00:00',
          },
        ],
        entries: [
          {
            id: '6b3d2fa2-7081-4293-e4f5-607182930415',
            transactionId: '5a2c1f91-6f70-4182-d3e4-5f6071829304',
            accountCode: 'driver_payable',
            entryType: 'credit',
            amountIrr: '4750000',
            createdAt: '2026-12-01T09:15:00+00:00',
          },
        ],
        totalDebitIrr: '5000000',
        totalCreditIrr: '5000000',
        balanced: true,
      },
    });

    const ledger = await readFinanceLedger(client, ESCROW);
    assert.deepEqual(calls, [{ name: 'tld_finance_ledger', args: { p_escrow_id: ESCROW } }]);
    assert.equal(ledger.entries[0]?.entryType, 'credit');
    assert.equal(ledger.balanced, true);
  });
});

describe('finance error mapping', () => {
  test('the read gate is a 403 with its own code', () => {
    assert.deepEqual(
      statusOf({ code: '42501', message: 'finance read role is required' }),
      { status: 403, code: 'FINANCE_FORBIDDEN' },
    );
  });

  test('a malformed query is a 400 and a missing escrow is a 404', () => {
    assert.deepEqual(statusOf({ code: '22023', message: 'finance cursor is invalid' }), {
      status: 400,
      code: 'FINANCE_QUERY_INVALID',
    });
    assert.deepEqual(statusOf({ code: 'P0002', message: 'escrow row is missing' }), {
      status: 404,
      code: 'FINANCE_ESCROW_NOT_FOUND',
    });
  });

  test('a quantity mismatch stays a 422 and an unmapped code stays a 500', () => {
    assert.equal(statusOf({ code: '23514', message: 'check failed' }).status, 422);
    assert.equal(statusOf({ code: 'XX000', message: 'internal' }).status, 500);
  });
});

describe('finance contract', () => {
  test('a non-string amount is a shape error, not a coerced number', () => {
    assert.throws(
      () => toFinanceEscrowPage({ items: [{ ...ESCROW_ROW, grossAmountIrr: 5_000_000 }], nextCursor: null }),
      (error: unknown) => error instanceof FinanceShapeError,
    );
  });

  test('an unknown escrow status is a shape error', () => {
    assert.throws(
      () => toFinanceEscrowPage({ items: [{ ...ESCROW_ROW, status: 'settled' }], nextCursor: null }),
      /is not an escrow status/u,
    );
  });

  test('a summary without the ledger block is a shape error', () => {
    assert.throws(
      () => toFinanceSummary({ escrows: { total: 0, byStatus: [] } }),
      /summary.ledger is not an object/u,
    );
  });

  test('an entry type other than debit or credit is a shape error', () => {
    assert.throws(
      () =>
        toFinanceLedger({
          escrow: ESCROW_ROW,
          transactions: [],
          entries: [
            {
              id: 'x',
              transactionId: 'y',
              accountCode: 'escrow_cash',
              entryType: 'both',
              amountIrr: '1',
              createdAt: 'now',
            },
          ],
          totalDebitIrr: '0',
          totalCreditIrr: '0',
          balanced: true,
        }),
      /is not a type/u,
    );
  });
});
