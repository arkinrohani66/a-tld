import { LedgerAccountCode, LedgerEntryType } from '../enums.js';
import { TldDomainError, TldErrorCode } from '../errors.js';
import type { Money } from '../types.js';
import { MAX_PG_BIGINT } from './money.js';
import type { FeeBreakdown } from './fee-calculator.js';

const UUID_V4_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const ISO_INSTANT_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/u;

export interface LedgerEntry {
  /** Client generated UUID v4; database rows use it as their primary key. */
  id: string;
  transactionRef: string;
  accountCode: LedgerAccountCode;
  entryType: LedgerEntryType;
  amount: Money;
  description: string;
  /** ISO 8601 instant with an explicit offset or Z. */
  createdAt: string;
}

export interface LedgerTransaction {
  ref: string;
  entries: LedgerEntry[];
}

export interface EscrowFundingParams {
  transactionRef: string;
  grossAmount: Money;
  createdAt: string;
}

export interface FeeReleaseParams {
  transactionRef: string;
  breakdown: FeeBreakdown;
  createdAt: string;
}

function validationError(fa: string, tr: string, en: string, field: string | null): TldDomainError {
  return new TldDomainError(TldErrorCode.VALIDATION_ERROR, { fa, tr, en }, field);
}

function newEntryId(): string {
  const cryptoSource = (globalThis as unknown as {
    crypto?: { randomUUID?: () => string };
  }).crypto;
  const randomUUID = cryptoSource?.randomUUID;

  if (typeof randomUUID !== 'function') {
    throw new TldDomainError(TldErrorCode.INTERNAL_ERROR, {
      fa: 'تولید شناسه یکتا در این محیط ممکن نیست.',
      tr: 'Bu ortamda benzersiz kimlik üretilemiyor.',
      en: 'A unique identifier cannot be generated in this environment.',
    });
  }

  return randomUUID.call(cryptoSource);
}

function isRealCalendarDate(year: number, month: number, day: number): boolean {
  if (year < 1 || month < 1 || month > 12 || day < 1) {
    return false;
  }

  const isLeapYear = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysPerMonth = [31, isLeapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

  return day <= (daysPerMonth[month - 1] ?? 0);
}

function isIsoInstant(value: string): boolean {
  const match = ISO_INSTANT_PATTERN.exec(value);

  if (match === null) {
    return false;
  }

  return (
    isRealCalendarDate(Number(match[1]), Number(match[2]), Number(match[3])) &&
    Number(match[4]) <= 23 &&
    Number(match[5]) <= 59 &&
    Number(match[6]) <= 59
  );
}

function frozenMoney(amount: bigint, currency: Money['currency']): Money {
  return Object.freeze({ amount, currency });
}

function createEntry(
  transactionRef: string,
  accountCode: LedgerAccountCode,
  entryType: LedgerEntryType,
  amount: Money,
  description: string,
  createdAt: string,
): LedgerEntry {
  return Object.freeze({
    id: newEntryId(),
    transactionRef,
    accountCode,
    entryType,
    amount: frozenMoney(amount.amount, amount.currency),
    description,
    createdAt,
  });
}

function freezeTransaction(transaction: LedgerTransaction): LedgerTransaction {
  const entries = transaction.entries.map((entry) =>
    Object.freeze({ ...entry, amount: frozenMoney(entry.amount.amount, entry.amount.currency) }),
  );

  return Object.freeze({
    ref: transaction.ref,
    entries: Object.freeze(entries) as unknown as LedgerEntry[],
  });
}

export function assertLedgerBalanced(transaction: LedgerTransaction): void {
  if (transaction.entries.length === 0) {
    throw validationError(
      'تراکنش دفتری بدون قلم است و قابل ثبت نیست.',
      'Kayıt işlemi kalemi olmayan bir muhasebe işlemi kaydedilemez.',
      'A ledger transaction without entries cannot be recorded.',
      'entries',
    );
  }

  const currency = transaction.entries[0]?.amount.currency;
  let debits = 0n;
  let credits = 0n;

  for (const entry of transaction.entries) {
    if (!UUID_V4_PATTERN.test(entry.id)) {
      throw validationError(
        'شناسه هر قلم دفتری باید UUID نسخه ۴ باشد.',
        'Her muhasebe kaleminin kimliği UUID v4 olmalıdır.',
        'Every ledger entry id must be a UUID v4.',
        'id',
      );
    }

    if (entry.transactionRef !== transaction.ref) {
      throw validationError(
        'ارجاع قلم دفتری با ارجاع تراکنش یکسان نیست.',
        'Muhasebe kaleminin referansı işlem referansıyla aynı değil.',
        'The entry transaction reference does not match the transaction ref.',
        'transactionRef',
      );
    }

    if (!isIsoInstant(entry.createdAt)) {
      throw validationError(
        'زمان ساخت قلم دفتری باید یک ISO 8601 با منطقه زمانی باشد.',
        'Muhasebe kaleminin oluşturulma zamanı saat dilimli ISO 8601 olmalıdır.',
        'The entry createdAt must be an ISO 8601 instant with an offset.',
        'createdAt',
      );
    }

    if (typeof entry.amount.amount !== 'bigint') {
      throw validationError(
        'مبلغ قلم دفتری باید از نوع bigint باشد.',
        'Muhasebe kalemi tutarı bigint olmalıdır.',
        'The entry amount must be a bigint.',
        'amount',
      );
    }

    if (entry.amount.amount < 0n || entry.amount.amount > MAX_PG_BIGINT) {
      throw validationError(
        'مبلغ قلم دفتری باید بین صفر و سقف bigint پایگاه داده باشد.',
        'Muhasebe kalemi tutarı sıfır ile veritabanı bigint sınırı arasında olmalıdır.',
        'The entry amount must be between zero and the database bigint maximum.',
        'amount',
      );
    }

    if (entry.amount.currency !== currency) {
      throw validationError(
        'واحد پول قلم‌های تراکنش دفتری باید یکسان باشد.',
        'Muhasebe işlemindeki kalemlerin para birimi aynı olmalıdır.',
        'All entries of a ledger transaction must share the same currency.',
        'currency',
      );
    }

    if (entry.entryType === LedgerEntryType.DEBIT) {
      debits += entry.amount.amount;
    } else {
      credits += entry.amount.amount;
    }
  }

  if (debits !== credits) {
    throw validationError(
      'جمع بدهکار و بستانکار تراکنش دفتری برابر نیست.',
      'Muhasebe işleminde borç ve alacak toplamı eşit değil.',
      'The debit and credit totals of the ledger transaction are not equal.',
      'entries',
    );
  }
}

export function buildEscrowFundedEntries(params: EscrowFundingParams): LedgerTransaction {
  const { transactionRef, grossAmount, createdAt } = params;

  const transaction = freezeTransaction({
    ref: transactionRef,
    entries: [
      createEntry(
        transactionRef,
        LedgerAccountCode.ESCROW_CASH,
        LedgerEntryType.DEBIT,
        grossAmount,
        'Cash received into platform escrow',
        createdAt,
      ),
      createEntry(
        transactionRef,
        LedgerAccountCode.SHIPPER_ESCROW_LIABILITY,
        LedgerEntryType.CREDIT,
        grossAmount,
        'Liability owed back to the shipper while funds are held',
        createdAt,
      ),
    ],
  });

  assertLedgerBalanced(transaction);

  return transaction;
}

export function buildFeeReleaseEntries(params: FeeReleaseParams): LedgerTransaction {
  const { transactionRef, breakdown, createdAt } = params;

  const entries: LedgerEntry[] = [
    createEntry(
      transactionRef,
      LedgerAccountCode.SHIPPER_ESCROW_LIABILITY,
      LedgerEntryType.DEBIT,
      breakdown.grossAmount,
      'Escrow liability settled on release',
      createdAt,
    ),
    createEntry(
      transactionRef,
      LedgerAccountCode.DRIVER_PAYABLE,
      LedgerEntryType.CREDIT,
      breakdown.netDriverAmount,
      'Net amount payable to the driver',
      createdAt,
    ),
    createEntry(
      transactionRef,
      LedgerAccountCode.PLATFORM_FEE_REVENUE,
      LedgerEntryType.CREDIT,
      breakdown.platformFee,
      'Platform service fee',
      createdAt,
    ),
  ];

  if (breakdown.taxOnFee.amount > 0n) {
    entries.push(
      createEntry(
        transactionRef,
        LedgerAccountCode.TAX_PAYABLE,
        LedgerEntryType.CREDIT,
        breakdown.taxOnFee,
        'Tax charged on the platform fee',
        createdAt,
      ),
    );
  }

  const transaction = freezeTransaction({ ref: transactionRef, entries });

  assertLedgerBalanced(transaction);

  return transaction;
}
