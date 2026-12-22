import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { Currency } from '../enums.js';
import { TldDomainError } from '../errors.js';
import { DEFAULT_PRICING_RATES, suggestFare } from '../finance/pricing.js';
import { estimateRoadDistanceKm, haversineKm, provinceCapital } from '../geo/provinces.js';

describe('suggestFare: the deterministic rule', () => {
  test('the formula is base fee plus per-ton-km, with no surcharge', () => {
    const result = suggestFare({ distanceKm: 100, weightKg: 10_000 }, DEFAULT_PRICING_RATES);

    // 5,000,000 + 3,000 × 10 tonnes × 100 km = 8,000,000, then the minimum
    // fare (15,000,000) clamps it.
    assert.equal(result.computedBeforeMinimum, 8_000_000n);
    assert.equal(result.amount.amount, DEFAULT_PRICING_RATES.minimumFareIrr);
    assert.equal(result.amount.currency, Currency.IRR);
    assert.deepEqual(result.factors, []);
  });

  test('the same inputs always give the same amount', () => {
    const input = { distanceKm: 420.4, weightKg: 18_700, isHazardous: true };
    assert.equal(suggestFare(input).amount.amount, suggestFare(input).amount.amount);
  });

  test('a partial tonne and a partial kilometre round up', () => {
    const result = suggestFare({ distanceKm: 50.2, weightKg: 1 }, DEFAULT_PRICING_RATES);

    // one tonne, 51 km: 5,000,000 + 3,000 × 1 × 51 = 5,153,000 before the minimum.
    assert.equal(result.computedBeforeMinimum, 5_153_000n);
  });

  test('an undeclared weight is priced as one tonne', () => {
    const declared = suggestFare({ distanceKm: 80, weightKg: 1000 }, DEFAULT_PRICING_RATES);
    const undeclared = suggestFare({ distanceKm: 80, weightKg: null }, DEFAULT_PRICING_RATES);

    assert.equal(undeclared.amount.amount, declared.amount.amount);
  });

  test('the surcharges stack multiplicatively: refrigerated, hazardous, oversized', () => {
    const base = suggestFare({ distanceKm: 200, weightKg: 20_000 }, DEFAULT_PRICING_RATES).amount.amount;
    const all = suggestFare(
      { distanceKm: 200, weightKg: 20_000, requiresRefrigeration: true, isHazardous: true, isOversized: true },
      DEFAULT_PRICING_RATES,
    );

    // 1.20 × 1.15 × 1.10 = 1.518, floored at each step.
    assert.equal(all.factors.length, 3);
    let expected = base;
    for (const factor of all.factors) {
      expected = (expected * BigInt(factor.percent)) / 100n;
    }
    assert.equal(all.amount.amount, expected);
  });

  test('the minimum fare clamps a short light haul', () => {
    const result = suggestFare({ distanceKm: 1, weightKg: 100 }, DEFAULT_PRICING_RATES);

    assert.equal(result.amount.amount, DEFAULT_PRICING_RATES.minimumFareIrr);
    assert.ok(result.computedBeforeMinimum < result.amount.amount, 'the clamp really applied');
  });

  test('a zero or negative distance is a validation error', () => {
    for (const distanceKm of [0, -5, Number.NaN]) {
      assert.throws(() => suggestFare({ distanceKm, weightKg: 1000 }), TldDomainError);
    }
  });

  test('a non-positive weight is a validation error', () => {
    assert.throws(() => suggestFare({ distanceKm: 10, weightKg: 0 }), TldDomainError);
  });
});

describe('province geography', () => {
  test('the capital lookup ignores case and spaces', () => {
    assert.deepEqual(provinceCapital(' Tehran'), provinceCapital('tehran'));
    assert.equal(provinceCapital('atlantis'), null);
  });

  test('haversine Tehran-Tabriz is plausible', () => {
    const tehran = provinceCapital('tehran');
    const tabriz = provinceCapital('tabriz');
    assert.ok(tehran && tabriz);
    const km = haversineKm(tehran, tabriz);

    // ~520 km straight-line; the exact value depends on the rounded capitals.
    assert.ok(km > 450 && km < 650, `unexpected distance ${km}`);
  });

  test('the road estimate applies the road factor and is deterministic', () => {
    const first = estimateRoadDistanceKm('tehran', 'mashhad');
    const second = estimateRoadDistanceKm('Tehran', 'Mashhad');

    assert.equal(first, second);
    assert.ok(first !== null && first > 700 && first < 1100, `unexpected estimate ${first}`);
  });

  test('an unknown province gives no estimate rather than a wrong one', () => {
    assert.equal(estimateRoadDistanceKm('tehran', 'atlantis'), null);
  });

  test('Persian province and capital names resolve to the same capitals', () => {
    assert.deepEqual(provinceCapital('تهران'), provinceCapital('tehran'));
    assert.deepEqual(provinceCapital('آذربایجان شرقی'), provinceCapital('tabriz'));
    assert.deepEqual(provinceCapital('خرم آباد'), provinceCapital('khormabad'), 'spaces are ignored');
    assert.deepEqual(provinceCapital('خرم‌آباد'), provinceCapital('khormabad'), 'the half-space is ignored');
    assert.deepEqual(provinceCapital('خرمآباد'), provinceCapital('khormabad'), 'no space at all is fine');
    assert.equal(
      estimateRoadDistanceKm('تهران', 'تبریز'),
      estimateRoadDistanceKm('tehran', 'tabriz'),
      'a Persian pair gives the same estimate as the English one',
    );
    assert.equal(provinceCapital('استان ناموجود'), null);
  });
});
