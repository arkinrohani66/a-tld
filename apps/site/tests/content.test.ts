import assert from 'node:assert/strict';
import { test } from 'node:test';

import { SITE } from '../content.js';

/**
 * The site's copy is data, so it can be checked without rendering: no claim
 * that the early-stage platform cannot back, no placeholder text, and the
 * fleet line names every vehicle class the business serves.
 */
test('the copy has no invented metrics, placeholders or empty sections', () => {
  const all = JSON.stringify(SITE);

  assert.doesNotMatch(all, /\d{2,}\s*(\+|هزار|میلیون|نفر|شرکت|راننده)/u, 'no made-up counts');
  assert.doesNotMatch(all, /(TODO|FIXME|lorem|اینجا)/iu, 'no placeholder text');

  assert.ok(SITE.features.length >= 6);
  assert.ok(SITE.steps.length === 6);
  assert.ok(SITE.trust.length >= 3);
  assert.ok(SITE.faq.length >= 5);
});

test('the fleet description covers 6, 10 and 18 wheels and the trailer', () => {
  const fleetText = SITE.strip.join(' ') + ' ' + SITE.features.map((f) => f.body).join(' ') + ' ' + SITE.trust.map((t) => t.body).join(' ');

  for (const part of ['۶ چرخ', '۱۰ چرخ', '۱۸ چرخ', 'تریلی']) {
    assert.ok(fleetText.includes(part), `fleet description must mention ${part}`);
  }
});

test('the fee story says 5% and only at release', () => {
  const feeText = SITE.features.map((f) => f.body).join(' ') + SITE.strip.join(' ');

  assert.match(feeText, /۵٪/u);
  assert.match(feeText, /آزادسازی|تسویه/u);
});

test('the hero states what the platform is, in one sentence', () => {
  assert.ok(SITE.hero.sub.includes('بار'));
  assert.ok(SITE.hero.sub.length >= 60, 'the subline must explain, not just slogan');
});

test('every FAQ answer exists and no question repeats', () => {
  const questions = new Set<string>();
  for (const item of SITE.faq) {
    assert.ok(item.q.trim() !== '' && item.a.trim().length >= 30, item.q);
    assert.ok(!questions.has(item.q), `duplicate question: ${item.q}`);
    questions.add(item.q);
  }
});
