import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  isEligibleCommercialFreightPlate,
  isValidIban,
  isValidIranianMobile,
  isValidIranianPlate,
  isValidIranianPlateFormat,
  isValidISODate,
  isValidLegalId,
  isValidNationalId,
  isValidRialAmount,
  normalizeIranianPlate,
  normalizePersianDigits,
  normalizePersianLetters,
} from '../index.js';

const ARABIC_KAF = '\u0643';
const PERSIAN_KAF = '\u06a9';

test('Persian and Arabic-Indic digits are normalised to ASCII', () => {
  assert.equal(normalizePersianDigits('۰۱۲۳۴۵۶۷۸۹'), '0123456789');
  assert.equal(normalizePersianDigits('٠١٢٣٤٥٦٧٨٩'), '0123456789');
  assert.equal(normalizePersianDigits('کد ۱۲۳'), 'کد 123');
  assert.equal(normalizePersianDigits('abc'), 'abc');
});

test('Arabic yeh and kaf are normalised to Persian letters', () => {
  assert.equal(normalizePersianLetters(` ${'\u0639'}\u0644\u064a `), '\u0639\u0644\u06cc');
  assert.equal(normalizePersianLetters(`${ARABIC_KAF}\u0631\u064a\u0645`), `${PERSIAN_KAF}\u0631\u06cc\u0645`);
});

test('Iranian mobile numbers accept 09, +98 and 0098 forms', () => {
  for (const valid of [
    '09121234567',
    '+989121234567',
    '00989121234567',
    '۰۹۱۲۱۲۳۴۵۶۷',
    '0912 123 4567',
    '0912-123-4567',
  ]) {
    assert.equal(isValidIranianMobile(valid), true, `${valid} must be valid`);
  }

  for (const invalid of ['08121234567', '0912123456', '091212345678', '+981121234567', '', 'abc']) {
    assert.equal(isValidIranianMobile(invalid), false, `${invalid} must be invalid`);
  }
});

test('national IDs pass the official weighted checksum', () => {
  // 0012345679: weights 10..2 over the first nine digits give
  // 0+0+8+14+18+20+20+18+14 = 112; 112 mod 11 = 2; 11 - 2 = 9 = last digit.
  for (const valid of ['0012345679', '0499370899', '1234567891', '۰۰۱۲۳۴۵۶۷۹']) {
    assert.equal(isValidNationalId(valid), true, `${valid} must be valid`);
  }

  for (const invalid of ['0012345678', '0000000000', '1111111111', '12345', 'abcdefghij']) {
    assert.equal(isValidNationalId(invalid), false, `${invalid} must be invalid`);
  }
});

test('legal entity IDs pass the 11-digit checksum', () => {
  // 10101010103: aux = digit[9] + 2 = 0 + 2 = 2. Weighted sum with
  // 29,27,23,19,17,29,27,23,19,17 over (digit + aux):
  // 3*29 + 2*27 + 3*23 + 2*19 + 3*17 + 2*29 + 3*27 + 2*23 + 3*19 + 2*17
  // = 87 + 54 + 69 + 38 + 51 + 58 + 81 + 46 + 57 + 34 = 575.
  // 575 mod 11 = 3, and 3 !== 10, so the check digit is 3 = digit[10].
  assert.equal(isValidLegalId('10101010103'), true);
  // 10860000006: aux = 2. 3*29 + 2*27 + 10*23 + 8*19 + 2*17 + 2*29 + 2*27
  // + 2*23 + 2*19 + 2*17 = 87+54+230+152+34+58+54+46+38+34 = 787.
  // 787 mod 11 = 6, so the check digit is 6 = digit[10].
  assert.equal(isValidLegalId('10860000006'), true);
  // 12345678906: aux = 2. 3*29 + 4*27 + 5*23 + 6*19 + 7*17 + 8*29 + 9*27
  // + 10*23 + 11*19 + 2*17 = 87+108+115+114+119+232+243+230+209+34 = 1491.
  // 1491 mod 11 = 6, so the check digit is 6 = digit[10].
  assert.equal(isValidLegalId('12345678906'), true);

  for (const invalid of ['10101010104', '10860000007', '123', '1010101010a']) {
    assert.equal(isValidLegalId(invalid), false, `${invalid} must be invalid`);
  }
});

test('Iranian IBANs are validated with Mod-97-10', () => {
  assert.equal(isValidIban('IR820540102680020817909002'), true);
  assert.equal(isValidIban('IR82 0540 1026 8002 0817 9090 02'), true);
  assert.equal(isValidIban('IR۸۲۰۵۴۰۱۰۲۶۸۰۰۲۰۸۱۷۹۰۹۰۰۲'), true);

  assert.equal(isValidIban('ir820540102680020817909002'), false, 'lower-case prefix');
  assert.equal(isValidIban('IR830540102680020817909002'), false, 'wrong check digits');
  assert.equal(isValidIban('IR82054010268002081790900'), false, 'too short');
  assert.equal(isValidIban('820540102680020817909002'), false, 'missing prefix');
  assert.equal(isValidIban('DE820540102680020817909002'), false, 'wrong country');
});

test('plate text: canonical freight plates are format-valid and text-eligible', () => {
  for (const valid of ['10-ع-205-20', '10 ع 205 20', '10ع20520', '۱۰-ع-۲۰۵-۲۰']) {
    assert.equal(isValidIranianPlateFormat(valid), true, `${valid} must be format-valid`);
    assert.equal(isEligibleCommercialFreightPlate(valid), true, `${valid} must be text-eligible`);
  }
});

test('plate text: Persian digits normalise to the canonical NN-L-NNN-NN form', () => {
  assert.equal(normalizeIranianPlate('۱۰-ع-۲۰۵-۲۰'), '10-ع-205-20');
  assert.equal(normalizeIranianPlate('10 ع 205 20'), '10-ع-205-20');
  assert.equal(normalizeIranianPlate('10ع20520'), '10-ع-205-20');
});

test('plate text: other letters are format-valid but not freight-eligible', () => {
  const otherLetters = [`10-ت-205-20`, `10-ب-205-20`, `10-${PERSIAN_KAF}-205-20`, `10-${ARABIC_KAF}-205-20`];

  for (const plate of otherLetters) {
    assert.equal(isValidIranianPlateFormat(plate), true, `${plate} must be format-valid`);
    assert.equal(isEligibleCommercialFreightPlate(plate), false, `${plate} must not be text-eligible`);
  }
});

test('plate text: an all-zero digit group is rejected', () => {
  for (const plate of ['00-ع-205-20', '10-ع-000-20', '10-ع-205-00']) {
    assert.equal(isValidIranianPlateFormat(plate), false, `${plate} must be format-invalid`);
    assert.equal(isEligibleCommercialFreightPlate(plate), false, `${plate} must not be text-eligible`);
  }
});

test('plate text: normalizeIranianPlate falls back to compact text when invalid', () => {
  assert.equal(normalizeIranianPlate('00-ع-205-20'), '00ع20520');
  assert.equal(normalizeIranianPlate('not a plate'), 'notaplate');
});

test('legacy isValidIranianPlate reports text eligibility only', () => {
  for (const plate of ['10-ع-205-20', '۱۰-ع-۲۰۵-۲۰']) {
    assert.equal(isValidIranianPlate(plate), true, `${plate} must be accepted`);
  }

  for (const plate of ['10-ب-345-67', '10-ت-205-20', '00-ع-205-20', '12آ34567', '12ب3456', '']) {
    assert.equal(isValidIranianPlate(plate), false, `${plate} must be rejected`);
  }
});

test('rial amounts are non-negative bigints only', () => {
  assert.equal(isValidRialAmount(0n), true);
  assert.equal(isValidRialAmount(1_000n), true);
  assert.equal(isValidRialAmount(-1n), false);
  assert.equal(isValidRialAmount(1 as unknown), false);
  assert.equal(isValidRialAmount('1' as unknown), false);
  assert.equal(isValidRialAmount(null as unknown), false);
});

test('ISO dates are validated as real calendar dates', () => {
  for (const valid of ['2026-01-01', '2024-02-29', '2000-02-29', '2026-12-31']) {
    assert.equal(isValidISODate(valid), true, `${valid} must be valid`);
  }

  for (const invalid of [
    '2023-02-29',
    '1900-02-29',
    '2026-13-01',
    '2026-04-31',
    '2026-00-10',
    '2026-01-00',
    '2026-1-01',
    '01-01-2026',
    '2026/01/01',
    'yesterday',
  ]) {
    assert.equal(isValidISODate(invalid), false, `${invalid} must be invalid`);
  }
});
