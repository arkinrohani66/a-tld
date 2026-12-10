import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  ESCROW_TRANSITIONS,
  EscrowStatus,
  TldDomainError,
  TldErrorCode,
  assertEscrowTransition,
  assertTransition,
  canTransition,
  getValidNextStatuses,
  moneyFromRials,
} from '../index.js';

const edges: ReadonlyArray<[EscrowStatus, EscrowStatus]> = [
  [EscrowStatus.PENDING, EscrowStatus.FUNDED],
  [EscrowStatus.FUNDED, EscrowStatus.LOCKED_FOR_TRIP],
  [EscrowStatus.FUNDED, EscrowStatus.REFUNDED],
  [EscrowStatus.LOCKED_FOR_TRIP, EscrowStatus.RELEASED],
  [EscrowStatus.LOCKED_FOR_TRIP, EscrowStatus.DISPUTED],
  [EscrowStatus.DISPUTED, EscrowStatus.RELEASED],
  [EscrowStatus.DISPUTED, EscrowStatus.REFUNDED],
];

test('the transition table holds seven distinct edges in eight rows', () => {
  assert.equal(ESCROW_TRANSITIONS.length, 8);
  assert.equal(Object.isFrozen(ESCROW_TRANSITIONS), true);

  for (const row of ESCROW_TRANSITIONS) {
    assert.equal(Object.isFrozen(row), true);
  }

  for (const [from, to] of edges) {
    assert.equal(canTransition(from, to), true, `${from} -> ${to} must be allowed`);
    assert.doesNotThrow(() => assertTransition(from, to));
  }
});

test('a locked escrow can no longer be refunded directly', () => {
  assert.equal(canTransition(EscrowStatus.LOCKED_FOR_TRIP, EscrowStatus.REFUNDED), false);
  assert.equal(
    ESCROW_TRANSITIONS.some(
      (row) => row.from === EscrowStatus.LOCKED_FOR_TRIP && row.to === EscrowStatus.REFUNDED,
    ),
    false,
  );
  assert.deepEqual(getValidNextStatuses(EscrowStatus.LOCKED_FOR_TRIP), [
    EscrowStatus.RELEASED,
    EscrowStatus.DISPUTED,
  ]);
});

test('states cannot be skipped, reversed or repeated', () => {
  const forbidden: ReadonlyArray<[EscrowStatus, EscrowStatus]> = [
    [EscrowStatus.PENDING, EscrowStatus.LOCKED_FOR_TRIP],
    [EscrowStatus.PENDING, EscrowStatus.RELEASED],
    [EscrowStatus.PENDING, EscrowStatus.REFUNDED],
    [EscrowStatus.PENDING, EscrowStatus.DISPUTED],
    [EscrowStatus.FUNDED, EscrowStatus.RELEASED],
    [EscrowStatus.FUNDED, EscrowStatus.DISPUTED],
    [EscrowStatus.DISPUTED, EscrowStatus.FUNDED],
    [EscrowStatus.LOCKED_FOR_TRIP, EscrowStatus.PENDING],
    [EscrowStatus.RELEASED, EscrowStatus.REFUNDED],
    [EscrowStatus.REFUNDED, EscrowStatus.RELEASED],
  ];

  for (const [from, to] of forbidden) {
    assert.equal(canTransition(from, to), false, `${from} -> ${to} must be rejected`);
  }

  for (const status of Object.values(EscrowStatus)) {
    assert.equal(canTransition(status, status), false, `${status} must not loop to itself`);
  }
});

test('RELEASED and REFUNDED are terminal', () => {
  assert.deepEqual(getValidNextStatuses(EscrowStatus.RELEASED), []);
  assert.deepEqual(getValidNextStatuses(EscrowStatus.REFUNDED), []);
  assert.deepEqual(getValidNextStatuses(EscrowStatus.PENDING), [EscrowStatus.FUNDED]);
  assert.deepEqual(getValidNextStatuses(EscrowStatus.FUNDED), [
    EscrowStatus.LOCKED_FOR_TRIP,
    EscrowStatus.REFUNDED,
  ]);
  assert.deepEqual(getValidNextStatuses(EscrowStatus.DISPUTED), [
    EscrowStatus.RELEASED,
    EscrowStatus.REFUNDED,
  ]);
});

test('illegal transitions raise a conflict domain error', () => {
  assert.throws(
    () => assertTransition(EscrowStatus.LOCKED_FOR_TRIP, EscrowStatus.REFUNDED),
    (error: unknown) => error instanceof TldDomainError && error.code === TldErrorCode.CONFLICT,
  );
  assert.throws(
    () => assertTransition(EscrowStatus.RELEASED, EscrowStatus.REFUNDED),
    TldDomainError,
  );
});

test('funding requires a verified payment with an exact amount match', () => {
  const context = {
    trigger: 'shipper_funded',
    providerVerified: true,
    expectedAmount: moneyFromRials(1_000_000n),
    receivedAmount: moneyFromRials(1_000_000n),
  };

  assert.doesNotThrow(() =>
    assertEscrowTransition(EscrowStatus.PENDING, EscrowStatus.FUNDED, context),
  );

  assert.throws(
    () =>
      assertEscrowTransition(EscrowStatus.PENDING, EscrowStatus.FUNDED, {
        ...context,
        providerVerified: false,
      }),
    TldDomainError,
  );

  assert.throws(
    () =>
      assertEscrowTransition(EscrowStatus.PENDING, EscrowStatus.FUNDED, {
        ...context,
        receivedAmount: moneyFromRials(999_999n),
      }),
    TldDomainError,
  );

  assert.throws(
    () =>
      assertEscrowTransition(EscrowStatus.PENDING, EscrowStatus.FUNDED, {
        trigger: 'shipper_funded',
        providerVerified: true,
      }),
    TldDomainError,
  );

  assert.throws(
    () =>
      assertEscrowTransition(EscrowStatus.PENDING, EscrowStatus.FUNDED, {
        ...context,
        trigger: 'trip_started',
      }),
    (error: unknown) => error instanceof TldDomainError && error.code === TldErrorCode.CONFLICT,
  );
});

test('leaving DISPUTED requires a ruling id and arbitrator MFA', () => {
  const ruling = {
    trigger: 'dispute_resolved_driver',
    arbitratorRulingId: 'ruling-1',
    arbitratorMfaVerified: true,
  };

  assert.doesNotThrow(() =>
    assertEscrowTransition(EscrowStatus.DISPUTED, EscrowStatus.RELEASED, ruling),
  );

  for (const context of [
    { ...ruling, arbitratorRulingId: '   ' },
    { ...ruling, arbitratorMfaVerified: false },
    { trigger: 'dispute_resolved_driver' },
  ]) {
    assert.throws(
      () => assertEscrowTransition(EscrowStatus.DISPUTED, EscrowStatus.RELEASED, context),
      TldDomainError,
    );
  }

  assert.doesNotThrow(() =>
    assertEscrowTransition(EscrowStatus.DISPUTED, EscrowStatus.RELEASED, {
      ...ruling,
      trigger: 'dispute_resolved_split',
    }),
  );

  assert.throws(
    () =>
      assertEscrowTransition(EscrowStatus.DISPUTED, EscrowStatus.RELEASED, {
        ...ruling,
        trigger: 'shipper_cancelled',
      }),
    (error: unknown) => error instanceof TldDomainError && error.code === TldErrorCode.CONFLICT,
  );
});

test('every transition table row is fully described', () => {
  for (const transition of ESCROW_TRANSITIONS) {
    assert.ok(Object.values(EscrowStatus).includes(transition.from));
    assert.ok(Object.values(EscrowStatus).includes(transition.to));
    assert.ok(transition.trigger.trim().length > 0, 'every transition needs a trigger');
  }
});
