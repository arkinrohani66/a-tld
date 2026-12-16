import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { HttpException } from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  AUDIT_COLUMNS,
  LOADS_COLUMNS,
  NOTIFICATION_COLUMNS,
  OVERSIGHT_ROLES,
  StaffOversightService,
  TRIPS_COLUMNS,
  USERS_COLUMNS,
  assertPageLimit,
} from './staff-oversight.service.js';

/**
 * The admin panel's oversight reads, at the service boundary: the role gate,
 * the explicit column lists, the newest-first order and the clamping of the
 * page limit. The client is a fake, so every "no select *" claim is checked on
 * the columns it actually received.
 */

interface Call {
  table: string;
  columns?: string;
  filters: Array<[string, unknown]>;
  orders: Array<[string, { ascending: boolean } | undefined]>;
  limit?: number;
}

type Result = { data?: unknown; error?: unknown };

function fakeClient(script: (call: Call) => Result): { client: SupabaseClient; calls: Call[] } {
  const calls: Call[] = [];

  const client = {
    from(table: string) {
      const call: Call = { table, filters: [], orders: [] };
      calls.push(call);
      const builder = {
        select(columns: string) {
          call.columns = columns;
          return builder;
        },
        eq(column: string, value: unknown) {
          call.filters.push([column, value]);
          return builder;
        },
        order(column: string, options?: { ascending: boolean }) {
          call.orders.push([column, options]);
          return builder;
        },
        limit(value: number) {
          call.limit = value;
          return builder;
        },
        async maybeSingle() {
          return script(call);
        },
        then(onFulfilled: (value: Result) => unknown, onRejected?: (reason: unknown) => unknown) {
          return Promise.resolve(script(call)).then(onFulfilled, onRejected);
        },
      };
      return builder;
    },
  } as unknown as SupabaseClient;

  return { client, calls };
}

const service = new StaffOversightService();

const STAFF_ID = '99999999-9999-4999-8999-999999999999';

function roleClient(role: string, status = 'active'): { client: SupabaseClient; calls: Call[] } {
  return fakeClient(() => ({ data: { role, role_status: status }, error: null }));
}

async function rejection(promise: Promise<unknown>): Promise<{ status: number; code: string }> {
  try {
    await promise;
  } catch (caught) {
    assert.ok(caught instanceof HttpException, 'expected an HttpException');
    const response = caught.getResponse() as { code?: string };
    return { status: caught.getStatus(), code: response.code ?? '' };
  }
  throw new Error('expected a rejection, got success');
}

describe('staff oversight: the role gate', () => {
  test('every staff role is admitted', () => {
    for (const role of ['super_admin', 'ops_admin', 'finance_admin', 'dispute_arbitrator']) {
      assert.ok(OVERSIGHT_ROLES.has(role), role);
    }
  });

  test('a driver is refused with STAFF_ROLE_REQUIRED', async () => {
    const { client } = roleClient('driver');
    assert.deepEqual(await rejection(service.assertStaff(client, STAFF_ID)), {
      status: 403,
      code: 'STAFF_ROLE_REQUIRED',
    });
  });

  test('a suspended staff member is refused', async () => {
    const { client } = roleClient('ops_admin', 'suspended');
    assert.equal((await rejection(service.assertStaff(client, STAFF_ID))).status, 403);
  });

  test('a caller with no platform row is UNAUTHENTICATED', async () => {
    const { client } = fakeClient(() => ({ data: null, error: null }));
    assert.deepEqual(await rejection(service.assertStaff(client, STAFF_ID)), {
      status: 401,
      code: 'UNAUTHENTICATED',
    });
  });
});

describe('staff oversight: the reads', () => {
  const reads: Array<{
    name: string;
    run: (client: SupabaseClient) => Promise<unknown>;
    table: string;
    columns: string;
  }> = [
    { name: 'users', run: (c) => service.listUsers(c, 10), table: 'users', columns: USERS_COLUMNS },
    { name: 'loads', run: (c) => service.listLoads(c, 10), table: 'loads', columns: LOADS_COLUMNS },
    { name: 'trips', run: (c) => service.listTrips(c, 10), table: 'trips', columns: TRIPS_COLUMNS },
    { name: 'audit', run: (c) => service.listAudit(c, 10), table: 'audit_log', columns: AUDIT_COLUMNS },
    {
      name: 'notifications',
      run: (c) => service.listNotifications(c, 10),
      table: 'notifications',
      columns: NOTIFICATION_COLUMNS,
    },
  ];

  for (const read of reads) {
    test(`${read.name}: explicit columns, newest first, the limit applied`, async () => {
      const { client, calls } = fakeClient(() => ({ data: [], error: null }));
      await read.run(client);

      assert.equal(calls.length, 1);
      assert.equal(calls[0]!.table, read.table);
      assert.equal(calls[0]!.columns, read.columns);
      assert.ok(!(calls[0]!.columns ?? '').includes('*'), 'no select *');
      assert.deepEqual(calls[0]!.orders, [['created_at', { ascending: false }]]);
      assert.equal(calls[0]!.limit, 10);
    });
  }

  test('a user row is mapped to camelCase', async () => {
    const { client } = fakeClient(() => ({
      data: [
        { id: STAFF_ID, phone: '09120000000', role: 'driver', role_status: 'active', created_at: '2026-12-16T00:00:00Z' },
      ],
      error: null,
    }));
    const { items } = await service.listUsers(client, 5);
    assert.deepEqual(items[0], {
      id: STAFF_ID,
      phone: '09120000000',
      role: 'driver',
      roleStatus: 'active',
      createdAt: '2026-12-16T00:00:00Z',
    });
  });

  test('the load route joins the two provinces into one route string', async () => {
    const { client } = fakeClient(() => ({
      data: [
        {
          id: '11111111-1111-4111-8111-111111111111',
          shipper_id: STAFF_ID,
          load_status: 'posted',
          cargo_title: 'steel',
          pickup_province: 'tehran',
          pickup_city: 'tehran',
          delivery_province: 'tabriz',
          delivery_city: 'tabriz',
          weight_kg: 1000,
          amount_irr: '5000000',
          posted_at: null,
        },
      ],
      error: null,
    }));
    const { items } = await service.listLoads(client, 5);
    assert.equal(items[0]?.route, 'tehran ← tabriz');
    assert.equal(items[0]?.weightKg, '1000');
  });
});

describe('staff oversight: the page limit', () => {
  test('a valid limit is kept and anything else falls back to the default', () => {
    assert.equal(assertPageLimit('25'), 25);
    assert.equal(assertPageLimit('200'), 200);
    for (const bad of ['0', '201', '-1', 'abc', '', undefined, 25]) {
      assert.equal(assertPageLimit(bad), 100, String(bad));
    }
  });
});
