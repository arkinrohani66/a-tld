/**
 * The finance surface of the panel, server-side only.
 *
 * The role list below is a rendering convenience. The database gate
 * (tld_finance_require_reader, Migration #26) re-reads the caller's role row and
 * is the only authority on who may read a rial; a hidden card is not a
 * permission.
 *
 * Amounts stay strings end to end. A rial figure above 2^53 loses precision as
 * a JSON number, so nothing here does arithmetic on an amount; the panel groups
 * digits and prints them.
 */

import { staffRequest } from './staff-api';

export const FINANCE_READ_ROLES: readonly string[] = ['super_admin', 'finance_admin'];

export function canReadFinance(role: string | null | undefined): boolean {
  return typeof role === 'string' && FINANCE_READ_ROLES.includes(role);
}

export interface FinanceStatusGroup {
  status: string;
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

export interface FinanceEscrowItem {
  escrowId: string;
  tripId: string;
  loadId: string;
  driverId: string;
  shipperId: string;
  status: string;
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
  entryType: string;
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

export const FINANCE_STATUS_FILTERS: readonly string[] = [
  'all',
  'pending',
  'funded',
  'locked_for_trip',
  'disputed',
  'released',
  'refunded',
];

export const FINANCE_STATUS_LABELS: Record<string, string> = {
  all: 'همه',
  pending: 'در انتظار پرداخت',
  funded: 'تأمین‌شده',
  locked_for_trip: 'قفل‌شده برای سفر',
  disputed: 'در اختلاف',
  released: 'آزادشده به راننده',
  refunded: 'بازگشت به صاحب بار',
};

export const ACCOUNT_LABELS: Record<string, string> = {
  escrow_cash: 'نقد امانی',
  shipper_escrow_liability: 'بدهی به صاحب بار',
  driver_payable: 'بستانکاری راننده',
  platform_fee_revenue: 'درآمد کارمزد پلتفرم',
  tax_payable: 'مالیات پرداختنی',
};

export const ENTRY_TYPE_LABELS: Record<string, string> = {
  debit: 'بدهکار',
  credit: 'بستانکار',
};

export const PURPOSE_LABELS: Record<string, string> = {
  funding: 'تأمین وجه',
  release: 'آزادسازی',
};

/** Groups a rial figure with the Persian thousands separator, no arithmetic. */
export function formatIrr(value: string | null | undefined): string {
  if (typeof value !== 'string' || value.length === 0) {
    return '—';
  }

  const negative = value.startsWith('-');
  const digits = (negative ? value.slice(1) : value).replace(/[^0-9]/gu, '');
  if (digits.length === 0) {
    return '—';
  }

  const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/gu, '٬');

  return `${negative ? '-' : ''}${grouped} ریال`;
}

export function financeFailureMessage(error: unknown): string {
  const code = (error as { code?: string } | null)?.code;

  if (code === 'FINANCE_FORBIDDEN') {
    return 'این بخش تنها برای سوپر ادمین و کارشناس مالی است.';
  }
  if (code === 'FINANCE_ESCROW_NOT_FOUND') {
    return 'این امانت‌نامه پیدا نشد یا برای شما قابل مشاهده نیست.';
  }

  return 'خطا در ارتباط با سرور. دوباره تلاش کنید.';
}

export async function fetchFinanceSummary(token: string): Promise<FinanceSummary> {
  return staffRequest<FinanceSummary>('/finance/summary', token);
}

export async function fetchFinanceEscrows(
  token: string,
  filter: { status?: string; limit?: number; cursor?: string } = {},
): Promise<FinanceEscrowPage> {
  const query = new URLSearchParams();
  if (filter.status !== undefined) query.set('status', filter.status);
  if (filter.limit !== undefined) query.set('limit', String(filter.limit));
  if (filter.cursor !== undefined) query.set('cursor', filter.cursor);
  const suffix = query.toString();

  return staffRequest<FinanceEscrowPage>(`/finance/escrows${suffix ? `?${suffix}` : ''}`, token);
}

export async function fetchFinanceLedger(token: string, escrowId: string): Promise<FinanceLedger> {
  return staffRequest<FinanceLedger>(`/finance/escrows/${escrowId}/ledger`, token);
}
