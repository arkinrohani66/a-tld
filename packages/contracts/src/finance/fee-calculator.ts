import { Currency } from '../enums.js';
import { TldDomainError, TldErrorCode } from '../errors.js';
import type { Money } from '../types.js';

const BASIS_POINTS_DENOMINATOR = 10_000n;
const MAX_BASIS_POINTS = 10_000;

export const FEE_ROUNDING_MODE = 'floor' as const;

export interface FeeConfig {
  platformFeeBps: number;
  taxBps: number;
}

export interface FeeBreakdown {
  grossAmount: Money;
  platformFee: Money;
  taxOnFee: Money;
  netDriverAmount: Money;
  totalDeductions: Money;
}

export const DEFAULT_FEE_CONFIG: Readonly<FeeConfig> = Object.freeze({
  platformFeeBps: 500,
  taxBps: 0,
});

function validationError(fa: string, tr: string, en: string, field: string | null): TldDomainError {
  return new TldDomainError(TldErrorCode.VALIDATION_ERROR, { fa, tr, en }, field);
}

function assertBasisPoints(value: number, field: string): void {
  if (!Number.isInteger(value) || value < 0 || value > MAX_BASIS_POINTS) {
    throw validationError(
      `${field} باید عدد صحیحی بین ۰ و ۱۰۰۰۰ باشد.`,
      `${field} 0 ile 10000 arasında bir tam sayı olmalıdır.`,
      `${field} must be an integer between 0 and 10000.`,
      field,
    );
  }
}

function frozenMoney(amount: bigint, currency: Currency): Money {
  return Object.freeze({ amount, currency });
}

export function calculateFee(grossAmount: Money, config: FeeConfig): FeeBreakdown {
  if (grossAmount.amount < 0n) {
    throw validationError(
      'مبلغ ناخالص نمی‌تواند منفی باشد.',
      'Brüt tutar negatif olamaz.',
      'The gross amount cannot be negative.',
      'grossAmount',
    );
  }

  assertBasisPoints(config.platformFeeBps, 'platformFeeBps');
  assertBasisPoints(config.taxBps, 'taxBps');

  const currency = grossAmount.currency;
  const gross = grossAmount.amount;
  const platformFee = (gross * BigInt(config.platformFeeBps)) / BASIS_POINTS_DENOMINATOR;
  const taxOnFee = (platformFee * BigInt(config.taxBps)) / BASIS_POINTS_DENOMINATOR;
  const totalDeductions = platformFee + taxOnFee;
  const netDriverAmount = gross - totalDeductions;

  if (netDriverAmount < 0n) {
    throw validationError(
      'کسر کارمزد و مالیات از مبلغ ناخالص بیشتر است.',
      'Kesintiler brüt tutarı aşıyor.',
      'The deductions exceed the gross amount.',
      'netDriverAmount',
    );
  }

  return Object.freeze({
    grossAmount: frozenMoney(gross, currency),
    platformFee: frozenMoney(platformFee, currency),
    taxOnFee: frozenMoney(taxOnFee, currency),
    netDriverAmount: frozenMoney(netDriverAmount, currency),
    totalDeductions: frozenMoney(totalDeductions, currency),
  });
}
