/**
 * Wire shapes for the finance surface.
 *
 * Every amount is a string: an `int8` sum above 2^53 cannot survive a JSON
 * number in JavaScript, and the panel must print the exact rial figure. Every
 * timestamp is the opaque string the database returned; nothing here parses or
 * reformats a date, so the panel decides how to render it in the reader's zone.
 *
 * The validators below exist because the RPC returns `jsonb`: a shape mistake
 * in SQL would otherwise reach the panel as `undefined` in a table cell. A
 * malformed answer is a 500 here, never a half-rendered screen.
 */

export const ESCROW_STATUSES = [
  'pending',
  'funded',
  'locked_for_trip',
  'released',
  'refunded',
  'disputed',
] as const;

export type EscrowStatus = (typeof ESCROW_STATUSES)[number];

export const FINANCE_STATUS_FILTERS = ['all', ...ESCROW_STATUSES] as const;

export type FinanceStatusFilter = (typeof FINANCE_STATUS_FILTERS)[number];

export interface FinanceEscrowItem {
  escrowId: string;
  tripId: string;
  loadId: string;
  driverId: string;
  shipperId: string;
  status: EscrowStatus;
  grossAmountIrr: string;
  platformFeeBps: number;
  taxBps: number;
  platformFeeIrr: string;
  taxOnFeeIrr: string;
  netDriverAmountIrr: string;
  createdAt: string;
  fundedAt: string | null;
  lockedAt: string | null;
  releasedAt: string | null;
  refundedAt: string | null;
  disputedAt: string | null;
  disputeReason: string | null;
}

export interface FinanceEscrowPage {
  items: FinanceEscrowItem[];
  nextCursor: string | null;
}

export interface FinanceStatusGroup {
  status: EscrowStatus;
  count: number;
  grossIrr: string;
  platformFeeIrr: string;
  taxIrr: string;
  netDriverIrr: string;
}

export interface FinanceSummary {
  escrows: {
    total: number;
    byStatus: FinanceStatusGroup[];
  };
  ledger: {
    transactionCount: number;
    entryCount: number;
    debitIrr: string;
    creditIrr: string;
    balanced: boolean;
  };
}

export interface FinanceLedgerTransaction {
  id: string;
  purpose: string;
  idempotencyKey: string;
  reversesTransactionId: string | null;
  createdAt: string;
}

export interface FinanceLedgerEntry {
  id: string;
  transactionId: string;
  accountCode: string;
  entryType: 'debit' | 'credit';
  amountIrr: string;
  createdAt: string;
}

export interface FinanceLedger {
  escrow: FinanceEscrowItem;
  transactions: FinanceLedgerTransaction[];
  entries: FinanceLedgerEntry[];
  totalDebitIrr: string;
  totalCreditIrr: string;
  balanced: boolean;
}

export class FinanceShapeError extends Error {
  constructor(readonly detail: string) {
    super(`the database returned an unexpected finance shape: ${detail}`);
    this.name = 'FinanceShapeError';
  }
}

function record(value: unknown, where: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new FinanceShapeError(`${where} is not an object`);
  }

  return value as Record<string, unknown>;
}

function text(value: unknown, where: string): string {
  if (typeof value !== 'string') {
    throw new FinanceShapeError(`${where} is not a string`);
  }

  return value;
}

function optionalText(value: unknown, where: string): string | null {
  if (value === null || value === undefined) {
    return null;
  }

  return text(value, where);
}

function integer(value: unknown, where: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new FinanceShapeError(`${where} is not an integer`);
  }

  return value;
}

function array(value: unknown, where: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new FinanceShapeError(`${where} is not an array`);
  }

  return value;
}

function status(value: unknown, where: string): EscrowStatus {
  const candidate = text(value, where);

  if (!(ESCROW_STATUSES as readonly string[]).includes(candidate)) {
    throw new FinanceShapeError(`${where} is not an escrow status`);
  }

  return candidate as EscrowStatus;
}

export function toFinanceEscrowItem(value: unknown, where = 'escrow'): FinanceEscrowItem {
  const row = record(value, where);

  return {
    escrowId: text(row['escrowId'], `${where}.escrowId`),
    tripId: text(row['tripId'], `${where}.tripId`),
    loadId: text(row['loadId'], `${where}.loadId`),
    driverId: text(row['driverId'], `${where}.driverId`),
    shipperId: text(row['shipperId'], `${where}.shipperId`),
    status: status(row['status'], `${where}.status`),
    grossAmountIrr: text(row['grossAmountIrr'], `${where}.grossAmountIrr`),
    platformFeeBps: integer(row['platformFeeBps'], `${where}.platformFeeBps`),
    taxBps: integer(row['taxBps'], `${where}.taxBps`),
    platformFeeIrr: text(row['platformFeeIrr'], `${where}.platformFeeIrr`),
    taxOnFeeIrr: text(row['taxOnFeeIrr'], `${where}.taxOnFeeIrr`),
    netDriverAmountIrr: text(row['netDriverAmountIrr'], `${where}.netDriverAmountIrr`),
    createdAt: text(row['createdAt'], `${where}.createdAt`),
    fundedAt: optionalText(row['fundedAt'], `${where}.fundedAt`),
    lockedAt: optionalText(row['lockedAt'], `${where}.lockedAt`),
    releasedAt: optionalText(row['releasedAt'], `${where}.releasedAt`),
    refundedAt: optionalText(row['refundedAt'], `${where}.refundedAt`),
    disputedAt: optionalText(row['disputedAt'], `${where}.disputedAt`),
    disputeReason: optionalText(row['disputeReason'], `${where}.disputeReason`),
  };
}

export function toFinanceEscrowPage(value: unknown): FinanceEscrowPage {
  const page = record(value, 'page');

  return {
    items: array(page['items'], 'page.items').map((item, index) =>
      toFinanceEscrowItem(item, `page.items[${String(index)}]`),
    ),
    nextCursor: optionalText(page['nextCursor'], 'page.nextCursor'),
  };
}

export function toFinanceSummary(value: unknown): FinanceSummary {
  const summary = record(value, 'summary');
  const escrows = record(summary['escrows'], 'summary.escrows');
  const ledger = record(summary['ledger'], 'summary.ledger');

  return {
    escrows: {
      total: integer(escrows['total'], 'summary.escrows.total'),
      byStatus: array(escrows['byStatus'], 'summary.escrows.byStatus').map((group, index) => {
        const row = record(group, `summary.escrows.byStatus[${String(index)}]`);

        return {
          status: status(row['status'], `summary.escrows.byStatus[${String(index)}].status`),
          count: integer(row['count'], `summary.escrows.byStatus[${String(index)}].count`),
          grossIrr: text(row['grossIrr'], `summary.escrows.byStatus[${String(index)}].grossIrr`),
          platformFeeIrr: text(
            row['platformFeeIrr'],
            `summary.escrows.byStatus[${String(index)}].platformFeeIrr`,
          ),
          taxIrr: text(row['taxIrr'], `summary.escrows.byStatus[${String(index)}].taxIrr`),
          netDriverIrr: text(
            row['netDriverIrr'],
            `summary.escrows.byStatus[${String(index)}].netDriverIrr`,
          ),
        };
      }),
    },
    ledger: {
      transactionCount: integer(ledger['transactionCount'], 'summary.ledger.transactionCount'),
      entryCount: integer(ledger['entryCount'], 'summary.ledger.entryCount'),
      debitIrr: text(ledger['debitIrr'], 'summary.ledger.debitIrr'),
      creditIrr: text(ledger['creditIrr'], 'summary.ledger.creditIrr'),
      balanced: ledger['balanced'] === true,
    },
  };
}

export function toFinanceLedger(value: unknown): FinanceLedger {
  const ledger = record(value, 'ledger');

  return {
    escrow: toFinanceEscrowItem(ledger['escrow'], 'ledger.escrow'),
    transactions: array(ledger['transactions'], 'ledger.transactions').map((entry, index) => {
      const row = record(entry, `ledger.transactions[${String(index)}]`);

      return {
        id: text(row['id'], `ledger.transactions[${String(index)}].id`),
        purpose: text(row['purpose'], `ledger.transactions[${String(index)}].purpose`),
        idempotencyKey: text(
          row['idempotencyKey'],
          `ledger.transactions[${String(index)}].idempotencyKey`,
        ),
        reversesTransactionId: optionalText(
          row['reversesTransactionId'],
          `ledger.transactions[${String(index)}].reversesTransactionId`,
        ),
        createdAt: text(row['createdAt'], `ledger.transactions[${String(index)}].createdAt`),
      };
    }),
    entries: array(ledger['entries'], 'ledger.entries').map((entry, index) => {
      const row = record(entry, `ledger.entries[${String(index)}]`);
      const entryType = text(row['entryType'], `ledger.entries[${String(index)}].entryType`);

      if (entryType !== 'debit' && entryType !== 'credit') {
        throw new FinanceShapeError(`ledger.entries[${String(index)}].entryType is not a type`);
      }

      return {
        id: text(row['id'], `ledger.entries[${String(index)}].id`),
        transactionId: text(
          row['transactionId'],
          `ledger.entries[${String(index)}].transactionId`,
        ),
        accountCode: text(row['accountCode'], `ledger.entries[${String(index)}].accountCode`),
        entryType,
        amountIrr: text(row['amountIrr'], `ledger.entries[${String(index)}].amountIrr`),
        createdAt: text(row['createdAt'], `ledger.entries[${String(index)}].createdAt`),
      };
    }),
    totalDebitIrr: text(ledger['totalDebitIrr'], 'ledger.totalDebitIrr'),
    totalCreditIrr: text(ledger['totalCreditIrr'], 'ledger.totalCreditIrr'),
    balanced: ledger['balanced'] === true,
  };
}
