import { Currency } from '../enums.js';
import { TldDomainError, TldErrorCode } from '../errors.js';
import type { Money } from '../types.js';

/**
 * A deterministic fare suggestion for a load.
 *
 * This is a rule-based estimate, not a market model: the same inputs always
 * give the same output, nothing is learned, and the suggested amount is an
 * opening number the shipper may edit and the driver may under- or over-bid.
 * Every factor is a plain multiplier with a documented default, so the
 * platform's behavior is auditable and testable.
 */

export interface PricingRates {
  /** Base cost of moving one tonne over one kilometre, in rials. */
  perTonKmIrr: bigint;
  /** Fixed platform cost per load, in rials (documenting, matching, dispatch). */
  baseFeeIrr: bigint;
  /** Minimum fare for any load, in rials. */
  minimumFareIrr: bigint;
}

export const DEFAULT_PRICING_RATES: Readonly<PricingRates> = Object.freeze({
  perTonKmIrr: 3_000n,
  baseFeeIrr: 5_000_000n,
  minimumFareIrr: 15_000_000n,
});

export interface PricingInput {
  /** Straight-line or road distance in kilometres, already estimated by the caller. */
  distanceKm: number;
  /** Cargo weight in kilograms; null means the shipper did not declare it. */
  weightKg: number | null;
  requiresRefrigeration?: boolean;
  isHazardous?: boolean;
  isOversized?: boolean;
}

export interface PricingFactor {
  code: string;
  label: string;
  /** Multiplier applied to the running amount, in hundredths (120 = x1.20). */
  percent: number;
}

export interface PricingSuggestion {
  amount: Money;
  factors: readonly PricingFactor[];
  /** The raw rule output before the minimum fare clamp. */
  computedBeforeMinimum: bigint;
}

const PERCENT = 100n;

function factor(code: string, label: string, percent: number): PricingFactor {
  return { code, label, percent };
}

/**
 * Suggests a fare. The formula:
 *
 *   amount = base fee
 *          + per-ton-km × tonnes × km
 *          then multiplied by each surcharge factor
 *          then clamped to the minimum fare.
 *
 * Tonnes are rounded up to the next whole tonne (a partial tonne is billed as
 * one), and the distance is rounded up to the next whole kilometre. Both
 * roundings are deliberate: they keep the suggestion deterministic and never
 * undercut cost by a fraction.
 */
export function suggestFare(
  input: PricingInput,
  rates: PricingRates = DEFAULT_PRICING_RATES,
): PricingSuggestion {
  if (!Number.isFinite(input.distanceKm) || input.distanceKm <= 0) {
    throw new TldDomainError(
      TldErrorCode.VALIDATION_ERROR,
      {
        fa: 'فاصله باید عددی مثبت باشد.',
        tr: 'Mesafe pozitif olmalıdır.',
        en: 'The distance must be a positive number.',
      },
      'distanceKm',
    );
  }

  if (input.weightKg !== null && (!Number.isFinite(input.weightKg) || input.weightKg <= 0)) {
    throw new TldDomainError(
      TldErrorCode.VALIDATION_ERROR,
      {
        fa: 'وزن باید عددی مثبت باشد.',
        tr: 'Ağırlık pozitif olmalıdır.',
        en: 'The weight must be a positive number.',
      },
      'weightKg',
    );
  }

  const factors: PricingFactor[] = [];
  const km = BigInt(Math.ceil(input.distanceKm));

  // An undeclared weight is priced as the smallest billable load: one tonne.
  const tonnes =
    input.weightKg === null ? 1n : BigInt(Math.max(1, Math.ceil(input.weightKg / 1000)));

  let amount = rates.baseFeeIrr + rates.perTonKmIrr * tonnes * km;

  if (input.requiresRefrigeration === true) {
    factors.push(factor('refrigerated', 'یخچالی', 120));
  }
  if (input.isHazardous === true) {
    factors.push(factor('hazardous', 'مواد خطرناک', 115));
  }
  if (input.isOversized === true) {
    factors.push(factor('oversized', 'فوق‌سنگین/حجیم', 110));
  }

  for (const entry of factors) {
    amount = (amount * BigInt(entry.percent)) / PERCENT;
  }

  const computedBeforeMinimum = amount;
  if (amount < rates.minimumFareIrr) {
    amount = rates.minimumFareIrr;
  }

  return Object.freeze({
    amount: Object.freeze({ amount, currency: Currency.IRR }),
    factors: Object.freeze(factors),
    computedBeforeMinimum,
  });
}
