import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  CommercialFreightIneligibilityReason,
  Currency,
  DisputeStatus,
  EscrowStatus,
  IntegrationsMode,
  KycStatus,
  Language,
  LedgerAccountCode,
  LedgerEntryType,
  LoadStatus,
  NotificationChannel,
  NotificationStatus,
  OfferStatus,
  OutboxStatus,
  PlateBackgroundColor,
  PlateType,
  TripStatus,
  UserRole,
  UserRoleStatus,
  VehicleStatus,
  VehicleType,
} from '../index.js';

const allEnums: ReadonlyArray<[string, Record<string, string>, readonly string[]]> = [
  ['UserRole', UserRole, ['driver', 'individual_shipper', 'company_shipper', 'super_admin', 'ops_admin', 'finance_admin', 'dispute_arbitrator']],
  ['UserRoleStatus', UserRoleStatus, ['active', 'suspended', 'revoked']],
  ['KycStatus', KycStatus, ['pending', 'under_review', 'approved', 'rejected', 'expired']],
  ['PlateType', PlateType, ['public', 'private', 'other']],
  ['VehicleType', VehicleType, ['tractor_unit', 'truck_10w', 'truck_6w', 'truck_single_axle', 'truck_double_axle', 'trailer', 'semi_trailer']],
  ['VehicleStatus', VehicleStatus, ['pending_docs', 'under_review', 'approved', 'suspended', 'retired']],
  ['LoadStatus', LoadStatus, ['draft', 'posted', 'offer_accepted', 'in_progress', 'delivered', 'disputed', 'cancelled']],
  ['OfferStatus', OfferStatus, ['pending', 'accepted', 'rejected', 'withdrawn', 'expired']],
  ['TripStatus', TripStatus, ['scheduled', 'en_route', 'arrived', 'completed', 'cancelled', 'disputed']],
  ['EscrowStatus', EscrowStatus, ['pending', 'funded', 'locked_for_trip', 'released', 'refunded', 'disputed']],
  ['DisputeStatus', DisputeStatus, ['open', 'under_review', 'resolved_for_shipper', 'resolved_for_driver', 'resolved_split', 'withdrawn']],
  ['NotificationChannel', NotificationChannel, ['sms', 'push', 'in_app']],
  ['NotificationStatus', NotificationStatus, ['pending', 'sent', 'delivered', 'failed']],
  ['OutboxStatus', OutboxStatus, ['pending', 'processed', 'failed', 'dead_letter']],
  ['LedgerEntryType', LedgerEntryType, ['debit', 'credit']],
  ['LedgerAccountCode', LedgerAccountCode, ['escrow_cash', 'shipper_escrow_liability', 'driver_payable', 'platform_fee_revenue', 'tax_payable', 'refund_payable']],
  ['Currency', Currency, ['irr']],
  ['Language', Language, ['fa', 'tr', 'en']],
  ['IntegrationsMode', IntegrationsMode, ['sandbox', 'live']],
  ['PlateBackgroundColor', PlateBackgroundColor, ['white', 'yellow', 'red', 'blue', 'green', 'other']],
  ['CommercialFreightIneligibilityReason', CommercialFreightIneligibilityReason, ['invalid_plate_format', 'not_public_plate', 'not_yellow_plate', 'invalid_public_freight_letter', 'vehicle_documents_not_verified']],
];

test('there are exactly 21 domain enums', () => {
  assert.equal(allEnums.length, 21);
});

test('every member value is the lowercase snake_case form of its name', () => {
  const wireValuePattern = /^[a-z][a-z0-9_]*$/u;

  for (const [name, members] of allEnums) {
    for (const [key, value] of Object.entries(members)) {
      assert.equal(value, key.toLowerCase(), `${name}.${key} must be "${key.toLowerCase()}"`);
      assert.match(value, wireValuePattern, `${name}.${key} must be lowercase snake_case`);
    }
  }
});

test('every enum has the exact agreed members in declaration order', () => {
  for (const [name, members, expected] of allEnums) {
    assert.deepEqual(Object.values(members), expected, `${name} members drifted`);
    assert.equal(new Set(expected).size, expected.length, `${name} must not repeat values`);
  }
});

test('ledger accounts use the corrected chart of accounts', () => {
  assert.deepEqual(Object.values(LedgerAccountCode), [
    'escrow_cash',
    'shipper_escrow_liability',
    'driver_payable',
    'platform_fee_revenue',
    'tax_payable',
    'refund_payable',
  ]);
  assert.equal('SHIPPER_ESCROW' in LedgerAccountCode, false);
  assert.equal('PLATFORM_FEE' in LedgerAccountCode, false);
});
