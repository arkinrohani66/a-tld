import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  assessCommercialFreightEligibility,
  CommercialFreightIneligibilityReason,
  PlateBackgroundColor,
  PlateType,
} from '../index.js';
import type {
  CommercialFreightEligibilityInput,
  CommercialFreightEligibilityResult,
} from '../index.js';

const publicYellowVerified: Omit<CommercialFreightEligibilityInput, 'plate'> = {
  plateType: PlateType.PUBLIC,
  backgroundColor: PlateBackgroundColor.YELLOW,
  vehicleDocumentsVerified: true,
};

function assess(plate: string, overrides: Partial<CommercialFreightEligibilityInput> = {}) {
  return assessCommercialFreightEligibility({ plate, ...publicYellowVerified, ...overrides });
}

test('eligibility 1: freight plate, public, yellow and verified is eligible', () => {
  const result = assess('10-ع-205-20');

  assert.equal(result.eligible, true);
  assert.equal(result.normalizedPlate, '10-ع-205-20');
  assert.deepEqual(result.reasons, []);
});

test('eligibility 2: Persian digits normalise and stay eligible', () => {
  const result = assess('۱۰-ع-۲۰۵-۲۰');

  assert.equal(result.eligible, true);
  assert.equal(result.normalizedPlate, '10-ع-205-20');
  assert.deepEqual(result.reasons, []);
});

test('eligibility 3: a non-ع letter is the only reason', () => {
  const result = assess('10-ت-205-20');

  assert.equal(result.eligible, false);
  assert.equal(result.normalizedPlate, '10-ت-205-20');
  assert.deepEqual(result.reasons, [
    CommercialFreightIneligibilityReason.INVALID_PUBLIC_FREIGHT_LETTER,
  ]);
});

test('eligibility 4: private white plate reports every reason in enum order', () => {
  const result = assess('10-ب-205-20', {
    plateType: PlateType.PRIVATE,
    backgroundColor: PlateBackgroundColor.WHITE,
  });

  assert.equal(result.eligible, false);
  assert.deepEqual(result.reasons, [
    CommercialFreightIneligibilityReason.NOT_PUBLIC_PLATE,
    CommercialFreightIneligibilityReason.NOT_YELLOW_PLATE,
    CommercialFreightIneligibilityReason.INVALID_PUBLIC_FREIGHT_LETTER,
  ]);
});

test('eligibility 5: ع does not imply a yellow background', () => {
  const result = assess('10-ع-205-20', { backgroundColor: PlateBackgroundColor.WHITE });

  assert.equal(result.eligible, false);
  assert.deepEqual(result.reasons, [CommercialFreightIneligibilityReason.NOT_YELLOW_PLATE]);
});

test('eligibility 6: unverified documents block eligibility', () => {
  const result = assess('10-ع-205-20', { vehicleDocumentsVerified: false });

  assert.equal(result.eligible, false);
  assert.deepEqual(result.reasons, [
    CommercialFreightIneligibilityReason.VEHICLE_DOCUMENTS_NOT_VERIFIED,
  ]);
});

test('eligibility 7: an invalid plate reports only the format reason and no normalised plate', () => {
  const result = assess('00-ع-205-20');

  assert.equal(result.eligible, false);
  assert.equal(result.normalizedPlate, null);
  assert.deepEqual(result.reasons, [CommercialFreightIneligibilityReason.INVALID_PLATE_FORMAT]);
});

test('eligibility 8: result and reasons are frozen', () => {
  const result = assess('10-ع-205-20', { backgroundColor: PlateBackgroundColor.WHITE });

  assert.equal(Object.isFrozen(result), true);
  assert.equal(Object.isFrozen(result.reasons), true);

  assert.throws(() => {
    (result.reasons as CommercialFreightIneligibilityReason[]).push(
      CommercialFreightIneligibilityReason.NOT_PUBLIC_PLATE,
    );
  }, TypeError);

  assert.throws(() => {
    (result as { eligible: boolean }).eligible = true;
  }, TypeError);
});

test('eligibility: junk input is reported as reasons, never thrown', () => {
  const junk = {
    plate: 42,
    plateType: 'not_a_plate_type',
    backgroundColor: null,
    vehicleDocumentsVerified: 'yes',
  } as unknown as CommercialFreightEligibilityInput;

  const result: CommercialFreightEligibilityResult = assessCommercialFreightEligibility(junk);

  assert.equal(result.eligible, false);
  assert.equal(result.normalizedPlate, null);
  assert.deepEqual(result.reasons, [
    CommercialFreightIneligibilityReason.INVALID_PLATE_FORMAT,
    CommercialFreightIneligibilityReason.NOT_PUBLIC_PLATE,
    CommercialFreightIneligibilityReason.NOT_YELLOW_PLATE,
    CommercialFreightIneligibilityReason.VEHICLE_DOCUMENTS_NOT_VERIFIED,
  ]);
});

test('eligibility: an invalid plate never also reports the freight letter', () => {
  const result = assess('10-آ-205-20');

  assert.deepEqual(result.reasons, [CommercialFreightIneligibilityReason.INVALID_PLATE_FORMAT]);
});

test('eligibility: trailer and semi-trailer text is not a registration plate', () => {
  for (const text of ['1234567', 'TR-1234', '۱۰-۱۲۳۴۵-۶۷']) {
    const result = assess(text);

    assert.equal(result.eligible, false, `${text} must not be eligible`);
    assert.equal(result.normalizedPlate, null, `${text} must not normalise to a plate`);
    assert.deepEqual(result.reasons, [
      CommercialFreightIneligibilityReason.INVALID_PLATE_FORMAT,
    ]);
  }
});

test('eligibility: inputs are not mutated', () => {
  const input: CommercialFreightEligibilityInput = {
    plate: '۱۰-ع-۲۰۵-۲۰',
    ...publicYellowVerified,
  };
  const snapshot = { ...input };

  assessCommercialFreightEligibility(input);

  assert.deepEqual(input, snapshot);
});
