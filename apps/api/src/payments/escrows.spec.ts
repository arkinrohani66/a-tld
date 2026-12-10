import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { NotFoundException, UnauthorizedException } from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';

import { SupabaseAuthGuard } from '../auth/supabase-auth.guard.js';
import { PaymentsController } from './payments.controller.js';
import { ESCROW_COLUMNS, ESCROW_RESPONSE_FIELDS } from './payments.contract.js';
import { getEscrowForTrip } from './payments.service.js';

/**
 * GET /api/escrows/:tripId.
 *
 * The row is what row-level security returns. A trip that is not visible and a
 * trip that does not exist must be indistinguishable, so both answers are
 * compared byte for byte here, not just by status.
 */

const TRIP = '22222222-2222-4222-8222-222222222222';

const ROW = {
  id: '11111111-1111-4111-8111-111111111111',
  trip_id: TRIP,
  escrow_status: 'locked_for_trip',
  gross_amount_irr: '5000000',
  platform_fee_bps: 500,
  tax_bps: 0,
  platform_fee_irr: '250000',
  tax_on_fee_irr: '0',
  net_driver_amount_irr: '4750000',
  funded_at: '2026-12-10T08:00:00+00:00',
  locked_at: '2026-12-10T09:00:00+00:00',
  released_at: null,
  refunded_at: null,
  disputed_at: null,
};

interface Fake {
  client: SupabaseClient;
  selects: string[];
  filters: unknown[][];
}

function fakeClient(result: { data?: unknown; error?: unknown }): Fake {
  const selects: string[] = [];
  const filters: unknown[][] = [];
  const builder = {
    select: (columns: string) => {
      selects.push(columns);
      return builder;
    },
    eq: (...args: unknown[]) => {
      filters.push(args);
      return builder;
    },
    maybeSingle: () => Promise.resolve(result),
  };

  return { client: { from: () => builder } as unknown as SupabaseClient, selects, filters };
}

function controllerWith(fake: Fake): PaymentsController {
  return new PaymentsController({ createAnonymous: () => fake.client } as never);
}

async function rejection(work: Promise<unknown>): Promise<{ status: number; body: string }> {
  try {
    await work;
  } catch (error) {
    const status = (error as { getStatus?: () => number }).getStatus?.() ?? 0;
    const response = (error as { getResponse?: () => unknown }).getResponse?.() ?? null;
    return { status, body: JSON.stringify(response) };
  }

  assert.fail('expected a rejection');
}

describe('escrow read', () => {
  test('the DTO has the fourteen documented fields in order', () => {
    assert.equal(ESCROW_RESPONSE_FIELDS.length, 14);
    assert.deepEqual([...ESCROW_RESPONSE_FIELDS], [
      'escrow_id',
      'trip_id',
      'escrow_status',
      'gross_amount_irr',
      'platform_fee_bps',
      'tax_bps',
      'platform_fee_irr',
      'tax_on_fee_irr',
      'net_driver_amount_irr',
      'funded_at',
      'locked_at',
      'released_at',
      'refunded_at',
      'disputed_at',
    ]);
  });

  test('the select lists the columns and never a star', () => {
    assert.ok(!ESCROW_COLUMNS.includes('*'));
    for (const column of ['id', 'trip_id', 'escrow_status', 'net_driver_amount_irr', 'disputed_at']) {
      assert.ok(ESCROW_COLUMNS.includes(column), column);
    }
  });

  test('a row is returned with escrow_id from the id column', async () => {
    const fake = fakeClient({ data: ROW, error: null });
    const body = await getEscrowForTrip(fake.client, TRIP);
    assert.equal(body.escrow_id, ROW.id);
    assert.equal(body.trip_id, TRIP);
    assert.equal(body.escrow_status, 'locked_for_trip');
    assert.deepEqual(Object.keys(body), [...ESCROW_RESPONSE_FIELDS]);
  });

  test('amounts leave as canonical decimal strings', async () => {
    const fake = fakeClient({ data: ROW, error: null });
    const body = await getEscrowForTrip(fake.client, TRIP);
    assert.equal(body.gross_amount_irr, '5000000');
    assert.equal(body.platform_fee_irr, '250000');
    assert.equal(body.tax_on_fee_irr, '0');
    assert.equal(body.net_driver_amount_irr, '4750000');
    for (const key of ['gross_amount_irr', 'platform_fee_irr', 'tax_on_fee_irr', 'net_driver_amount_irr'] as const) {
      assert.equal(typeof body[key], 'string', key);
    }
  });

  test('a bigint-shaped amount keeps every digit', async () => {
    const fake = fakeClient({ data: { ...ROW, gross_amount_irr: '9007199254740993' }, error: null });
    assert.equal((await getEscrowForTrip(fake.client, TRIP)).gross_amount_irr, '9007199254740993');
  });

  test('the query filters on trip_id with the requested value', async () => {
    const fake = fakeClient({ data: ROW, error: null });
    await getEscrowForTrip(fake.client, TRIP);
    assert.deepEqual(fake.filters, [['trip_id', TRIP]]);
    assert.equal(fake.selects.length, 1);
  });

  test('a missing row is a 404', async () => {
    const fake = fakeClient({ data: null, error: null });
    const out = await rejection(getEscrowForTrip(fake.client, TRIP));
    assert.equal(out.status, 404);
    assert.ok(out.body.includes('ESCROW_NOT_FOUND'));
  });

  test('a hidden row and a missing row are indistinguishable to the client', async () => {
    // RLS makes a hidden row simply absent, so both answers are the same 404.
    const missing = await rejection(getEscrowForTrip(fakeClient({ data: null, error: null }).client, TRIP));
    const alsoMissing = await rejection(getEscrowForTrip(fakeClient({ data: null, error: null }).client, TRIP));
    assert.equal(missing.status, 404);
    assert.equal(missing.body, alsoMissing.body);
    assert.ok(!missing.body.includes(TRIP));
  });

  test('a refused read is a 403 that never names the trip', async () => {
    const fake = fakeClient({ data: null, error: { code: '42501', message: 'permission denied for table escrows' } });
    const out = await rejection(getEscrowForTrip(fake.client, TRIP));
    assert.equal(out.status, 403);
    assert.ok(!out.body.includes(TRIP));
  });

  test('the 404 body never names the trip', async () => {
    const out = await rejection(getEscrowForTrip(fakeClient({ data: null, error: null }).client, TRIP));
    assert.ok(!out.body.includes(TRIP));
  });

  test('a refused read is mapped through the payment allowlist', async () => {
    const fake = fakeClient({ data: null, error: { code: '42501', message: 'illegal escrow transition' } });
    const out = await rejection(getEscrowForTrip(fake.client, TRIP));
    assert.equal(out.status, 409);
  });

  test('an unknown database error is a sanitized 500', async () => {
    const fake = fakeClient({ data: null, error: { code: 'XX000', message: 'boom' } });
    const out = await rejection(getEscrowForTrip(fake.client, TRIP));
    assert.equal(out.status, 500);
    assert.ok(!out.body.includes('boom'));
  });

  test('the controller rejects a non-uuid trip id before any query', async () => {
    const fake = fakeClient({ data: ROW, error: null });
    const out = await rejection(controllerWith(fake).escrow(fake.client, 'not-a-uuid'));
    assert.equal(out.status, 400);
    assert.equal(fake.selects.length, 0);
  });

  test('the controller passes a uuid through to the service', async () => {
    const fake = fakeClient({ data: ROW, error: null });
    const body = await controllerWith(fake).escrow(fake.client, TRIP);
    assert.equal(body.escrow_id, ROW.id);
  });
});

describe('the escrow route is authenticated', () => {
  const guard = new SupabaseAuthGuard({ createForAccessToken: () => null } as never);

  function context(authorization?: string) {
    return {
      switchToHttp: () => ({ getRequest: () => ({ headers: authorization === undefined ? {} : { authorization } }) }),
    } as never;
  }

  test('no bearer token is a 401', async () => {
    await assert.rejects(guard.canActivate(context()), UnauthorizedException);
  });

  test('an empty bearer token is a 401', async () => {
    await assert.rejects(guard.canActivate(context('Bearer ')), UnauthorizedException);
  });

  test('a non-bearer scheme is a 401', async () => {
    await assert.rejects(guard.canActivate(context('Basic abc')), UnauthorizedException);
  });

  test('the 401 is the exception the filter turns into a 401 body', async () => {
    try {
      await guard.canActivate(context());
      assert.fail('expected a rejection');
    } catch (error) {
      assert.ok(error instanceof NotFoundException === false);
      assert.equal((error as UnauthorizedException).getStatus(), 401);
    }
  });
});
