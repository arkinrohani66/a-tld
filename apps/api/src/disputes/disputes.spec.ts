import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, test } from 'node:test';
import { HttpException } from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';

import { DisputesController } from './disputes.controller.js';
import { DisputesService } from './disputes.service.js';
import { DISPUTE_MESSAGE_MAP, disputeFailureFor, toHttpException } from './disputes.errors.js';
import {
  assertChallengeBody,
  assertCursor,
  assertLimit,
  assertRulingBody,
  assertStatusFilter,
} from './disputes.validation.js';

interface Call {
  kind: 'rpc';
  target: string;
  args?: Record<string, unknown>;
}

type Result = { data?: unknown; error?: unknown };

function fakeClient(script: Result | ((call: Call) => Result)): { client: SupabaseClient; calls: Call[] } {
  const calls: Call[] = [];
  const client = {
    async rpc(name: string, args?: Record<string, unknown>) {
      const call: Call = { kind: 'rpc', target: name, args };
      calls.push(call);
      return typeof script === 'function' ? script(call) : script;
    },
  } as unknown as SupabaseClient;
  return { client, calls };
}

const service = new DisputesService();

function thrown(error: unknown): { statusCode: number; code: string; message: string } {
  assert.ok(error instanceof HttpException, 'a mapped HttpException is expected');
  const body = error.getResponse() as { statusCode: number; code: string; message: string };
  return body;
}

async function rejection(run: () => Promise<unknown>): Promise<{ statusCode: number; code: string; message: string }> {
  try {
    await run();
  } catch (error) {
    return thrown(error);
  }
  assert.fail('the call was expected to fail');
}

const TRIP = '00000000-0000-4000-8000-000000000001';
const CHALLENGE = '00000000-0000-4000-8000-000000000002';
const HASH = 'a'.repeat(64);

describe('disputes validation', () => {
  test('a challenge body with an unknown field is refused', () => {
    assert.throws(
      () => assertChallengeBody({ intendedOutcome: 'release_approved', contentHash: HASH, ttlSeconds: 300, admin: true }),
      (error: HttpException) => thrown(error).code === 'DISPUTE_UNKNOWN_FIELD',
    );
  });

  test('a challenge body that is not an object is refused', () => {
    assert.throws(
      () => assertChallengeBody(null),
      (error: HttpException) => thrown(error).code === 'DISPUTE_INVALID_BODY',
    );
  });

  test('an unsupported outcome is refused', () => {
    assert.throws(
      () => assertChallengeBody({ intendedOutcome: 'refund_everything', contentHash: HASH, ttlSeconds: 300 }),
      (error: HttpException) => thrown(error).code === 'DISPUTE_OUTCOME_INVALID',
    );
  });

  test('a content hash that is not 64 hex characters is refused', () => {
    for (const bad of ['abc', 'a'.repeat(63), 'A'.repeat(64), 'g'.repeat(64)]) {
      assert.throws(
        () => assertChallengeBody({ intendedOutcome: 'release_approved', contentHash: bad, ttlSeconds: 300 }),
        (error: HttpException) => thrown(error).code === 'DISPUTE_CONTENT_HASH_INVALID',
      );
    }
  });

  test('ttlSeconds must be an integer between 30 and 900', () => {
    for (const bad of [29, 901, 300.5, '300']) {
      assert.throws(
        () => assertChallengeBody({ intendedOutcome: 'release_approved', contentHash: HASH, ttlSeconds: bad }),
        (error: HttpException) => thrown(error).code === 'DISPUTE_TTL_INVALID',
      );
    }
  });

  test('a ruling body with an unknown field is refused', () => {
    assert.throws(
      () =>
        assertRulingBody({
          outcome: 'release_approved',
          reason: 'ok',
          challengeId: CHALLENGE,
          expectedEscrowStatus: 'disputed',
          contentHash: HASH,
          ruledBy: 'x',
        }),
      (error: HttpException) => thrown(error).code === 'DISPUTE_UNKNOWN_FIELD',
    );
  });

  test('a blank or over-long reason is refused', () => {
    for (const bad of ['', '   ', 'x'.repeat(1001)]) {
      assert.throws(
        () =>
          assertRulingBody({
            outcome: 'release_approved',
            reason: bad,
            challengeId: CHALLENGE,
            expectedEscrowStatus: 'disputed',
            contentHash: HASH,
          }),
        (error: HttpException) => thrown(error).code === 'DISPUTE_REASON_REQUIRED',
      );
    }
  });

  test('a settling ruling without a challenge id is refused', () => {
    for (const outcome of ['release_approved', 'release_denied']) {
      assert.throws(
        () => assertRulingBody({ outcome, reason: 'ok', expectedEscrowStatus: 'disputed', contentHash: HASH }),
        (error: HttpException) => thrown(error).code === 'DISPUTE_CHALLENGE_ID_REQUIRED',
      );
    }
  });

  test('a challenge id that is not a uuid is refused', () => {
    assert.throws(
      () =>
        assertRulingBody({
          outcome: 'release_approved',
          reason: 'ok',
          challengeId: 'not-a-uuid',
          expectedEscrowStatus: 'disputed',
          contentHash: HASH,
        }),
      (error: HttpException) => thrown(error).code === 'DISPUTE_CHALLENGE_ID_REQUIRED',
    );
  });

  test('the expected escrow status is required', () => {
    for (const bad of [undefined, '', '   ']) {
      assert.throws(
        () =>
          assertRulingBody({
            outcome: 'release_approved',
            reason: 'ok',
            challengeId: CHALLENGE,
            expectedEscrowStatus: bad,
            contentHash: HASH,
          }),
        (error: HttpException) => thrown(error).code === 'DISPUTE_EXPECTED_STATUS_REQUIRED',
      );
    }
  });

  test('the kept_in_dispute outcome needs no challenge id', () => {
    const body = assertRulingBody({
      outcome: 'kept_in_dispute',
      reason: 'still reviewing',
      expectedEscrowStatus: 'disputed',
      contentHash: HASH,
    });
    assert.equal(body.challengeId, null);
  });

  test('the status filter accepts exactly open, final and all', () => {
    assert.equal(assertStatusFilter(undefined), 'open');
    for (const value of ['open', 'final', 'all']) assert.equal(assertStatusFilter(value), value);
    for (const bad of ['closed', '', 'OPEN']) {
      assert.throws(
        () => assertStatusFilter(bad),
        (error: HttpException) => thrown(error).code === 'DISPUTE_STATUS_INVALID',
      );
    }
  });

  test('the limit defaults to 25 and is bounded to 1..100', () => {
    assert.equal(assertLimit(undefined), 25);
    assert.equal(assertLimit('1'), 1);
    assert.equal(assertLimit('100'), 100);
    for (const bad of ['0', '101', '-1', 'abc', '2.5']) {
      assert.throws(
        () => assertLimit(bad),
        (error: HttpException) => thrown(error).code === 'DISPUTE_LIMIT_INVALID',
      );
    }
  });

  test('an empty cursor is refused', () => {
    assert.equal(assertCursor(undefined), undefined);
    assert.throws(
      () => assertCursor(''),
      (error: HttpException) => thrown(error).code === 'DISPUTE_CURSOR_INVALID',
    );
  });
});

describe('disputes message mapping', () => {
  for (const [message, expected] of DISPUTE_MESSAGE_MAP.entries()) {
    test(`maps "${message}" to ${expected.status} ${expected.code}`, () => {
      const failure = disputeFailureFor(message);
      assert.deepEqual(failure, expected);
      const exception = toHttpException(message);
      assert.equal(exception.getStatus(), expected.status);
      assert.equal(thrown(exception).code, expected.code);
      assert.equal(thrown(exception).message, expected.bodyMessage);
      if (expected.code === 'INTERNAL_ERROR') {
        assert.equal(thrown(exception).message, 'Internal server error');
      } else {
        assert.equal(thrown(exception).message, message);
      }
    });
  }

  test('an append-only arbitration message is a sanitised 500 with no database text', async () => {
    const { client } = fakeClient({ error: { code: 'P0004', message: 'arbitration rulings are append-only' } });
    const body = await rejection(() => service.rulings(client, TRIP));
    assert.equal(body.statusCode, 500);
    assert.equal(body.code, 'INTERNAL_ERROR');
    assert.equal(body.message, 'Internal server error');
  });

  test('an append-only challenge message is a sanitised 500', async () => {
    const { client } = fakeClient({ error: { code: '23514', message: 'mfa challenges are append-only' } });
    const body = await rejection(() => service.issueChallenge(client, TRIP, {
      intendedOutcome: 'release_approved',
      contentHash: HASH,
      ttlSeconds: 300,
    }));
    assert.equal(body.statusCode, 500);
  });

  test('an unnamed 42501 is the shared mapper\'s 403', async () => {
    const { client } = fakeClient({ error: { code: '42501', message: 'permission denied for function tld_dispute_rule' } });
    const body = await rejection(() => service.rule(client, TRIP, {
      outcome: 'release_approved',
      reason: 'ok',
      challengeId: CHALLENGE,
      expectedEscrowStatus: 'disputed',
      contentHash: HASH,
    }));
    assert.equal(body.statusCode, 403);
    assert.equal(body.code, 'FORBIDDEN');
  });

  test('a near-miss message is not matched by the allowlist', () => {
    assert.equal(disputeFailureFor('ruling reason is required '), null);
    assert.equal(disputeFailureFor('Ruling reason is required'), null);
    assert.equal(disputeFailureFor(undefined), null);
  });
});

describe('disputes service calls', () => {
  test('the challenge RPC receives the validated arguments and returns the opaque expiry', async () => {
    const expires = '2026-12-10T21:05:00.123456+00:00';
    const { client, calls } = fakeClient({ data: { id: CHALLENGE, expires_at: expires } });
    const body = await service.issueChallenge(client, TRIP, {
      intendedOutcome: 'release_approved',
      contentHash: HASH,
      ttlSeconds: 300,
    });
    assert.deepEqual(body, { challengeId: CHALLENGE, expiresAt: expires });
    assert.equal(typeof body.expiresAt, 'string');
    assert.deepEqual(calls[0], {
      kind: 'rpc',
      target: 'tld_mfa_challenge_issue',
      args: { p_trip_id: TRIP, p_intended_outcome: 'release_approved', p_content_hash: HASH, p_ttl_seconds: 300 },
    });
  });

  test('the ruling RPC returns the ruling and the resulting escrow status', async () => {
    const { client, calls } = fakeClient({
      data: {
        ruling: {
          id: '00000000-0000-4000-8000-000000000003',
          tripId: TRIP,
          ruling: 'release_approved',
          ruledBy: '00000000-0000-4000-8000-000000000009',
          mfaVerified: true,
          reason: 'ok',
          ruledAt: '2026-12-10T21:00:00.000001+00:00',
        },
        escrowStatus: 'released',
      },
    });
    const body = await service.rule(client, TRIP, {
      outcome: 'release_approved',
      reason: 'ok',
      challengeId: CHALLENGE,
      expectedEscrowStatus: 'disputed',
      contentHash: HASH,
    });
    assert.equal(body.escrowStatus, 'released');
    assert.equal(body.ruling.mfaVerified, true);
    assert.equal(body.ruling.ruledAt, '2026-12-10T21:00:00.000001+00:00');
    assert.equal(calls[0]!.target, 'tld_dispute_rule');
    assert.equal(calls[0]!.args!.p_challenge_id, CHALLENGE);
  });

  test('the list RPC forwards the filter and maps snake_case rows', async () => {
    const { client, calls } = fakeClient({
      data: {
        items: [
          {
            trip_id: TRIP,
            escrow_id: '00000000-0000-4000-8000-000000000004',
            escrow_status: 'disputed',
            trip_status: 'disputed',
            dispute_reason: 'damage',
            disputed_at: '2026-12-10T20:00:00.000001+00:00',
            gross_amount_irr: 5000000,
            platform_fee_bps: 500,
            tax_bps: 0,
            platform_fee_irr: 250000,
            tax_on_fee_irr: 0,
            net_driver_amount_irr: 4750000,
          },
        ],
        nextCursor: '2026-12-09T10:00:00.000002+00:00',
      },
    });
    const page = await service.list(client, { status: 'open', limit: 10, cursor: undefined });
    assert.equal(page.items.length, 1);
    assert.equal(page.items[0]!.tripId, TRIP);
    assert.equal(page.items[0]!.grossAmountIrr, '5000000');
    assert.equal(page.nextCursor, '2026-12-09T10:00:00.000002+00:00');
    assert.deepEqual(calls[0]!.args, { p_status: 'open', p_limit: 10, p_cursor: null });
  });

  test('the cursor is forwarded byte-identically, microseconds intact', async () => {
    const cursor = '2026-12-09T10:00:00.123456+00:00';
    const { client, calls } = fakeClient({ data: { items: [], nextCursor: null } });
    await service.list(client, { status: 'all', limit: 25, cursor });
    assert.equal(calls[0]!.args!.p_cursor, cursor);
  });

  test('a missing nextCursor becomes null', async () => {
    const { client } = fakeClient({ data: { items: [] } });
    const page = await service.list(client, { status: 'open', limit: 25, cursor: undefined });
    assert.deepEqual(page, { items: [], nextCursor: null });
  });

  test('the detail RPC maps documents, confirmations and the snapshot', async () => {
    const { client } = fakeClient({
      data: {
        trip: { id: TRIP, tripStatus: 'disputed' },
        escrow: { id: 'e1', platformFeeBps: 500 },
        consignmentNoteNumber: 'CN-9',
        documents: [
          {
            id: 'd1',
            documentType: 'consignment_note',
            storageKey: 'trips/x/note.pdf',
            contentSha256: HASH,
            consignmentNoteNumber: 'CN-9',
            weightKg: null,
            mimeType: 'application/pdf',
            recordedBy: 'u1',
            recordedAt: '2026-12-10T20:00:00.000001+00:00',
          },
        ],
        electronicConfirmations: [
          {
            id: 'c1',
            confirmationType: 'weight_discrepancy_confirmation',
            decision: 'accepted',
            contentHash: HASH,
            confirmedBy: 'u2',
            confirmedAt: '2026-12-10T20:01:00.000001+00:00',
          },
        ],
        rulingCount: 1,
      },
    });
    const detail = await service.detail(client, TRIP);
    assert.equal(detail.consignmentNoteNumber, 'CN-9');
    assert.equal(detail.documents[0]!.contentSha256, HASH);
    assert.equal(detail.electronicConfirmations[0]!.decision, 'accepted');
    assert.equal(detail.rulingCount, 1);
  });

  test('the ledger RPC maps totals and the balance flag', async () => {
    const { client } = fakeClient({
      data: {
        escrowId: 'e1',
        transactions: [
          {
            id: 't1',
            purpose: 'release',
            idempotencyKey: 'release:e1',
            reversesTransactionId: null,
            createdAt: '2026-12-10T20:02:00.000001+00:00',
          },
        ],
        entries: [{ transactionId: 't1', accountCode: 'driver_payable', entryType: 'credit', amountIrr: 4750000 }],
        totalDebitIrr: 5000000,
        totalCreditIrr: 5000000,
        balanced: true,
      },
    });
    const ledger = await service.ledger(client, TRIP);
    assert.equal(ledger.balanced, true);
    assert.equal(ledger.totalDebitIrr, '5000000');
    assert.equal(ledger.entries[0]!.amountIrr, '4750000');
  });

  test('the rulings RPC maps the append-only history', async () => {
    const { client } = fakeClient({
      data: [
        {
          id: 'r1',
          tripId: TRIP,
          ruling: 'kept_in_dispute',
          ruledBy: 'u1',
          mfaVerified: false,
          reason: 'first',
          ruledAt: '2026-12-10T19:00:00.000001+00:00',
        },
      ],
    });
    const history = await service.rulings(client, TRIP);
    assert.equal(history.length, 1);
    assert.equal(history[0]!.ruling, 'kept_in_dispute');
  });

  test('a non-array rulings payload becomes an empty list', async () => {
    const { client } = fakeClient({ data: null });
    assert.deepEqual(await service.rulings(client, TRIP), []);
  });
});

describe('disputes controller wiring', () => {
  const controller = new DisputesController(service);

  test('a trip id that is not a uuid is refused before any call', async () => {
    const { client, calls } = fakeClient({ data: [] });
    const body = await rejection(() => controller.detail(client, 'nope'));
    assert.equal(body.code, 'DISPUTE_TRIP_ID_INVALID');
    assert.equal(calls.length, 0);
  });

  test('the list route applies the defaults', async () => {
    const { client, calls } = fakeClient({ data: { items: [], nextCursor: null } });
    await controller.list(client, undefined, undefined, undefined);
    assert.deepEqual(calls[0]!.args, { p_status: 'open', p_limit: 25, p_cursor: null });
  });

  test('the module has no wildcard select, no SQLSTATE literal and no role literal', () => {
    const dir = fileURLToPath(new URL('.', import.meta.url));
    for (const file of [
      'disputes.contract.ts',
      'disputes.controller.ts',
      'disputes.errors.ts',
      'disputes.module.ts',
      'disputes.service.ts',
      'disputes.validation.ts',
    ]) {
      const source = readFileSync(join(dir, file), 'utf8');
      assert.ok(!source.includes(".select('*'"), `${file} must not select every column`);
      assert.ok(!/['"](42501|23514|55000|23505|P0004)['"]/.test(source), `${file} must not interpret a SQLSTATE`);
      assert.ok(!source.includes('super_admin'), `${file} must not carry a JavaScript role check`);
      assert.ok(!source.includes('dispute_arbitrator'), `${file} must not carry a JavaScript role check`);
    }
  });

  test('the module is registered in the application module', () => {
    const source = readFileSync(join(fileURLToPath(new URL('.', import.meta.url)), '..', 'app.module.ts'), 'utf8');
    assert.ok(source.includes('DisputesModule'));
    assert.ok(source.includes('import { DisputesModule }'));
  });
});
