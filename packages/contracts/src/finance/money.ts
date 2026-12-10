import { Currency } from '../enums.js';
import { TldDomainError, TldErrorCode } from '../errors.js';
import type { Money, MoneyJSON } from '../types.js';

/** Largest integer a PostgreSQL `bigint` column can store. */
export const MAX_PG_BIGINT = 9223372036854775807n;

const CANONICAL_AMOUNT_PATTERN = /^(0|[1-9][0-9]*)$/u;

function domainError(fa: string, tr: string, en: string, field: string | null = null): TldDomainError {
  return new TldDomainError(TldErrorCode.VALIDATION_ERROR, { fa, tr, en }, field);
}

function assertCurrency(currency: Currency): void {
  if (currency !== Currency.IRR) {
    throw domainError(
      `واحد پول پشتیبانی نمی‌شود: ${String(currency)}.`,
      `Para birimi desteklenmiyor: ${String(currency)}.`,
      `Unsupported currency: ${String(currency)}.`,
      'currency',
    );
  }
}

function assertAmount(amount: bigint, field: string): void {
  if (typeof amount !== 'bigint') {
    throw domainError(
      'مبلغ باید از نوع bigint باشد.',
      'Tutar bigint türünde olmalıdır.',
      'The amount must be a bigint.',
      field,
    );
  }

  if (amount < 0n) {
    throw domainError(
      'مبلغ نمی‌تواند منفی باشد.',
      'Tutar negatif olamaz.',
      'The amount cannot be negative.',
      field,
    );
  }

  if (amount > MAX_PG_BIGINT) {
    throw domainError(
      'مبلغ از سقف مجاز پایگاه داده بیشتر است.',
      'Tutar veritabanı sınırının üzerinde.',
      'The amount exceeds the database maximum.',
      field,
    );
  }
}

function createMoney(amount: bigint, currency: Currency, field: string): Money {
  assertAmount(amount, field);
  assertCurrency(currency);

  return Object.freeze({ amount, currency });
}

function assertSameCurrency(a: Money, b: Money): void {
  if (a.currency !== b.currency) {
    throw domainError(
      `واحد پول دو مبلغ یکسان نیست (${a.currency} و ${b.currency}).`,
      `İki tutarın para birimi aynı değil (${a.currency} ve ${b.currency}).`,
      `The two amounts do not share the same currency (${a.currency} and ${b.currency}).`,
      'currency',
    );
  }
}

export function moneyFromRials(rials: bigint): Money {
  return createMoney(rials, Currency.IRR, 'amount');
}

export function moneyToJSON(money: Money): MoneyJSON {
  return Object.freeze({ amount: money.amount.toString(), currency: money.currency });
}

export function moneyFromJSON(json: MoneyJSON): Money {
  if (typeof json.amount !== 'string' || !CANONICAL_AMOUNT_PATTERN.test(json.amount)) {
    throw domainError(
      'مبلغ ارسالی یک عدد صحیح غیرمنفی و بدون صفر پیشرو نیست.',
      'Gönderilen tutar negatif olmayan, başında sıfır bulunmayan bir tam sayı değil.',
      'The submitted amount is not a canonical non-negative integer string.',
      'amount',
    );
  }

  const amount = BigInt(json.amount);

  if (amount > MAX_PG_BIGINT) {
    throw domainError(
      'مبلغ از سقف مجاز پایگاه داده بیشتر است.',
      'Tutar veritabanı sınırının üzerinde.',
      'The amount exceeds the database maximum.',
      'amount',
    );
  }

  return createMoney(amount, json.currency, 'amount');
}

export function addMoney(a: Money, b: Money): Money {
  assertSameCurrency(a, b);

  const amount = a.amount + b.amount;

  if (amount > MAX_PG_BIGINT) {
    throw domainError(
      'جمع دو مبلغ از سقف مجاز پایگاه داده بیشتر می‌شود.',
      'İki tutarın toplamı veritabanı sınırını aşıyor.',
      'The sum of the two amounts exceeds the database maximum.',
      'amount',
    );
  }

  return createMoney(amount, a.currency, 'amount');
}

export function subtractMoney(a: Money, b: Money): Money {
  assertSameCurrency(a, b);

  const amount = a.amount - b.amount;

  if (amount < 0n) {
    throw domainError(
      'نتیجه تفریق مبلغ منفی می‌شود.',
      'Çıkarma sonucu negatif bir tutar veriyor.',
      'The subtraction would produce a negative amount.',
      'amount',
    );
  }

  return createMoney(amount, a.currency, 'amount');
}

export function compareMoney(a: Money, b: Money): -1 | 0 | 1 {
  assertSameCurrency(a, b);

  if (a.amount < b.amount) {
    return -1;
  }

  if (a.amount > b.amount) {
    return 1;
  }

  return 0;
}

export function isZeroMoney(money: Money): boolean {
  return money.amount === 0n;
}
