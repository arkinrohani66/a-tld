import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  currencyLabel,
  groupDigits,
  jalaliDate,
  renderWaybill,
  rtlLine,
  tripStatusLabel,
  waybillNumber,
  type WaybillInput,
} from './waybill.pdf.js';

const TRIP_ID = '3f2a91c4-8b7e-4d61-9c55-0a1b2c3d4e5f';
const ISSUED_AT = new Date('2026-12-19T18:30:00Z');

function input(overrides: Partial<WaybillInput> = {}): WaybillInput {
  return {
    tripId: TRIP_ID,
    issuedAt: ISSUED_AT,
    tripStatus: 'en_route',
    shipper: { role: 'صاحب بار', name: 'علی رضایی', phone: '09121234567', company: 'باربری البرز' },
    driver: { role: 'راننده', name: 'محمد کریمی', phone: '09351112233', company: null },
    load: {
      cargoTitle: 'ورق فولادی',
      cargoDescription: null,
      weightKg: 22000,
      pickup: 'تهران، اسلامشهر',
      delivery: 'اصفهان، نجف‌آباد',
    },
    vehicle: { plateText: '۱۲ ع ۳۴۵ ایران ۱۱', vehicleType: 'diesel_tractor', trailerPlateText: null },
    fare: { amountIrr: '125000000', currency: 'irr' },
    tareWeightKg: '12600',
    ladenWeightKg: null,
    consignmentNoteNumber: null,
    issuingCompany: null,
    ...overrides,
  };
}

test('rtlLine shapes Persian letters into their joined presentation forms', () => {
  // «ب» at the start of a word joins to its initial form, never the isolated one.
  const isolated = rtlLine('ب');
  const joined = rtlLine('بارنامه');

  assert.notEqual(joined, 'بارنامه', 'the output must be shaped, not the raw input');
  assert.equal(joined.length > 0, true);
  assert.notEqual(isolated, '');
});

test('rtlLine puts a Latin token on the left of an RTL line', () => {
  // In an RTL paragraph the first logical word sits rightmost, and the visual
  // string is written left to right: so "TLD", first in logical order, must be
  // the LAST characters of the reordered string.
  const display = rtlLine('TLD بارنامه');

  assert.equal(display.endsWith('TLD'), true, `expected a trailing TLD, got ${JSON.stringify(display)}`);
  // The Persian text must be shaped into presentation forms, not left as is.
  assert.equal(display.includes('بارنامه'), false, 'the Persian run must be reshaped');
});

test('the waybill number is stable for one trip and date', () => {
  const a = waybillNumber(TRIP_ID, ISSUED_AT);

  assert.equal(a, 'TLD-WB-20261219-3F2A91C4');
  assert.equal(waybillNumber(TRIP_ID, new Date('2026-12-19T00:00:01Z')), a);
  assert.notEqual(waybillNumber('00000000-0000-4000-8000-000000000000', ISSUED_AT), a);
});

test('jalaliDate converts to the Persian calendar with Latin digits', () => {
  // 2026-12-19 is 1405/09/28 in the Solar Hijri calendar (after Nowruz 1405).
  assert.equal(jalaliDate(ISSUED_AT), '1405/09/28');
});

test('groupDigits groups thousands without touching the digits', () => {
  assert.equal(groupDigits('125000000'), '125,000,000');
  assert.equal(groupDigits('999'), '999');
  assert.equal(groupDigits('1000'), '1,000');
  assert.equal(groupDigits('-125000'), '-125,000');
});

test('currency and status labels fall back to the raw value', () => {
  assert.equal(currencyLabel('irr'), 'ریال');
  assert.equal(currencyLabel('xyz'), 'XYZ');
  assert.equal(tripStatusLabel('en_route'), 'در مسیر');
  assert.equal(tripStatusLabel('future_status'), 'future_status');
});

test('the rendered waybill is a one-page PDF with the Persian font embedded', async () => {
  const { number, pdf } = await renderWaybill(input());

  assert.equal(number, 'TLD-WB-20261219-3F2A91C4');
  assert.equal(pdf.subarray(0, 5).toString('latin1'), '%PDF-');

  const text = pdf.toString('latin1');
  const pages = (text.match(/\/Type \/Page[^s]/gu) ?? []).length;
  assert.equal(pages, 1, 'the waybill must stay on one page');
  assert.match(text, /Vazirmatn/u, 'the Persian font must be embedded');
  assert.match(text, /TLD-WB-20261219-3F2A91C4/u, 'the document title carries the number');
});

test('optional rows are omitted without breaking the render', async () => {
  const bare = input({
    shipper: { role: 'صاحب بار', name: null, phone: null, company: null },
    driver: { role: 'راننده', name: null, phone: null, company: null },
    load: {
      cargoTitle: 'بار',
      cargoDescription: null,
      weightKg: null,
      pickup: 'تهران، تهران',
      delivery: 'مرز',
    },
    vehicle: { plateText: null, vehicleType: null, trailerPlateText: null },
    tareWeightKg: null,
    ladenWeightKg: null,
  });

  const { pdf } = await renderWaybill(bare);
  assert.equal(pdf.subarray(0, 5).toString('latin1'), '%PDF-');
});
