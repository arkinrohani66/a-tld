import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { HttpException } from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';

import { ConfigController } from './config.controller.js';
import { ConfigService } from './config.service.js';
import { CONFIG_MESSAGE_MAP, configFailureFor, toHttpException } from './config.errors.js';

interface Call {
  kind: 'from' | 'rpc';
  target: string;
  columns?: string;
  filters: Array<[string, unknown]>;
  orders: Array<[string, boolean]>;
  limit?: number;
  args?: Record<string, unknown>;
}

type Result = { data?: unknown; error?: unknown };

function fakeClient(script: Result | ((call: Call) => Result)): { client: SupabaseClient; calls: Call[] } {
  const calls: Call[] = [];
  const resolve = (call: Call): Result => (typeof script === 'function' ? script(call) : script);
  const client = {
    from(table: string) {
      const call: Call = { kind: 'from', target: table, filters: [], orders: [] };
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
        or(filter: string) {
          call.filters.push(['or', filter]);
          return builder;
        },
        order(column: string, options?: { ascending?: boolean }) {
          call.orders.push([column, options?.ascending !== false]);
          return builder;
        },
        limit(count: number) {
          call.limit = count;
          return builder;
        },
        then(onFulfilled: (value: Result) => unknown, onRejected?: (reason: unknown) => unknown) {
          return Promise.resolve(resolve(call)).then(onFulfilled, onRejected);
        },
      };
      return builder;
    },
    async rpc(name: string, args?: Record<string, unknown>) {
      const call: Call = { kind: 'rpc', target: name, filters: [], orders: [], args };
      calls.push(call);
      return resolve(call);
    },
  } as unknown as SupabaseClient;
  return { client, calls };
}

const service = new ConfigService();

const ROW = {
  id: true,
  weight_discrepancy_threshold_bps: 500,
  platform_fee_bps: 600,
  tax_bps: 50,
  carrier_share_bps: 0,
  updated_at: '2026-12-10 19:00:00.123456+00',
};

async function rejection(run: () => Promise<unknown>): Promise<{ status: number; code: string; message: string }> {
  try {
    await run();
  } catch (caught) {
    assert.ok(caught instanceof HttpException, 'expected an HttpException');
    const body = caught.getResponse() as { code?: string; message?: string };
    return { status: caught.getStatus(), code: body.code ?? '', message: body.message ?? '' };
  }
  throw new Error('expected the call to be rejected');
}

describe('the read path', () => {
  test('maps the row to the documented camelCase payload', async () => {
    const { client } = fakeClient({ data: ROW });
    assert.deepEqual(await service.getRates(client), {
      platformFeeBps: 600,
      taxBps: 50,
      carrierShareBps: 0,
      weightDiscrepancyThresholdBps: 500,
      updatedAt: '2026-12-10 19:00:00.123456+00',
    });
  });

  test('updatedAt is the raw string, microseconds included', async () => {
    const { client } = fakeClient({ data: ROW });
    const rates = await service.getRates(client);
    assert.equal(rates.updatedAt, ROW.updated_at);
    assert.equal(typeof rates.updatedAt, 'string');
  });

  test('calls tld_platform_config_get once with no arguments', async () => {
    const { client, calls } = fakeClient({ data: ROW });
    await service.getRates(client);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.target, 'tld_platform_config_get');
    assert.equal(calls[0]!.args, undefined);
  });

  // Corrected expectation: an unnamed 42501 is answered by the shared mapper, so
  // it is the same 403 FORBIDDEN every other module returns, not a config code.
  test('an unnamed 42501 becomes the generic 403 FORBIDDEN', async () => {
    const { client } = fakeClient({ error: { code: '42501', message: 'permission denied for table platform_config' } });
    const out = await rejection(() => service.getRates(client));
    assert.deepEqual(out, { status: 403, code: 'FORBIDDEN', message: 'You are not allowed to perform this action' });
  });

  test('a role refusal keeps its own code', async () => {
    const { client } = fakeClient({ error: { code: '42501', message: 'finance role is required to view platform config' } });
    const out = await rejection(() => service.getRates(client));
    assert.equal(out.status, 403);
    assert.equal(out.code, 'PLATFORM_CONFIG_FORBIDDEN');
  });

  test('a missing row is 503 PLATFORM_CONFIG_MISSING', async () => {
    const { client } = fakeClient({ error: { message: 'platform config row is missing' } });
    const out = await rejection(() => service.getRates(client));
    assert.equal(out.status, 503);
    assert.equal(out.code, 'PLATFORM_CONFIG_MISSING');
  });

  test('an unknown database text is a sanitised 500', async () => {
    const { client } = fakeClient({ error: { code: 'XX000', message: 'could not serialize access due to concurrent update' } });
    const out = await rejection(() => service.getRates(client));
    assert.equal(out.status, 500);
    assert.equal(out.code, 'INTERNAL_ERROR');
    assert.equal(out.message, 'Internal server error');
    assert.equal(JSON.stringify(out).includes('serialize'), false);
  });
});

describe('the write path', () => {
  const body = {
    expectedUpdatedAt: '2026-12-10 19:00:00.123456+00',
    platformFeeBps: 600,
    taxBps: 0,
    weightDiscrepancyThresholdBps: 500,
    reason: 'raise the fee',
  };

  test('passes the expected version byte-identical and never as a Date', async () => {
    const { client, calls } = fakeClient({ data: ROW });
    await service.setRates(client, body);
    const args = calls[0]!.args!;
    assert.equal(args.p_expected_updated_at, body.expectedUpdatedAt);
    const token: unknown = args.p_expected_updated_at;
    assert.equal(typeof token, 'string');
    assert.equal(token instanceof Date, false);
  });

  test('sends exactly the five RPC parameters, with no carrier share', async () => {
    const { client, calls } = fakeClient({ data: ROW });
    await service.setRates(client, body);
    assert.equal(calls[0]!.target, 'tld_platform_config_set');
    assert.deepEqual(Object.keys(calls[0]!.args!).sort(), [
      'p_expected_updated_at',
      'p_platform_fee_bps',
      'p_reason',
      'p_tax_bps',
      'p_weight_discrepancy_threshold_bps',
    ]);
  });

  test('returns the new rates', async () => {
    const { client } = fakeClient({ data: ROW });
    const rates = await service.setRates(client, body);
    assert.equal(rates.platformFeeBps, 600);
  });

  test('a stale version is 409 PLATFORM_CONFIG_STALE', async () => {
    const { client } = fakeClient({ error: { code: '55000', message: 'platform config was modified by another change' } });
    const out = await rejection(() => service.setRates(client, body));
    assert.equal(out.status, 409);
    assert.equal(out.code, 'PLATFORM_CONFIG_STALE');
  });

  test('a rate above the ceiling is 422', async () => {
    const { client } = fakeClient({ error: { code: '23514', message: 'platform config rate exceeds the safety ceiling' } });
    const out = await rejection(() => service.setRates(client, body));
    assert.equal(out.status, 422);
    assert.equal(out.code, 'PLATFORM_CONFIG_RATE_CEILING');
  });

  test('an out-of-range rate is 422', async () => {
    const { client } = fakeClient({ error: { code: '23514', message: 'platform config rate is out of range' } });
    assert.equal((await rejection(() => service.setRates(client, body))).code, 'PLATFORM_CONFIG_RATE_INVALID');
  });

  test('a missing reason is 422', async () => {
    const { client } = fakeClient({ error: { code: '23514', message: 'platform config change reason is required' } });
    assert.equal((await rejection(() => service.setRates(client, body))).code, 'CONFIG_REASON_REQUIRED');
  });

  test('a no-op change is 422', async () => {
    const { client } = fakeClient({ error: { code: '23514', message: 'platform config change must alter at least one value' } });
    assert.equal((await rejection(() => service.setRates(client, body))).code, 'PLATFORM_CONFIG_NO_CHANGE');
  });

  test('a missing expected version is 422', async () => {
    const { client } = fakeClient({ error: { code: '23514', message: 'platform config expected version is required' } });
    assert.equal((await rejection(() => service.setRates(client, body))).code, 'PLATFORM_CONFIG_VERSION_REQUIRED');
  });

  test('a write refusal is 403', async () => {
    const { client } = fakeClient({ error: { code: '42501', message: 'finance role is required to change platform config' } });
    assert.equal((await rejection(() => service.setRates(client, body))).status, 403);
  });

  test('an unknown write error is a sanitised 500', async () => {
    const { client } = fakeClient({ error: { code: '40001', message: 'deadlock detected' } });
    const out = await rejection(() => service.setRates(client, body));
    assert.equal(out.status, 500);
    assert.equal(out.message, 'Internal server error');
  });
});

describe('the history page', () => {
  const rows = [
    { id: 'id-2', actor_id: 'actor', reason: 'second', before_rates: { platform_fee_bps: 500 }, after_rates: { platform_fee_bps: 600 }, changed_at: '2026-12-10 19:00:00.2+00' },
    { id: 'id-1', actor_id: 'actor', reason: 'first', before_rates: { platform_fee_bps: 400 }, after_rates: { platform_fee_bps: 500 }, changed_at: '2026-12-10 18:00:00.1+00' },
  ];

  test('selects an explicit column list', async () => {
    const { client, calls } = fakeClient({ data: rows });
    await service.listHistory(client, 25, undefined);
    assert.equal(calls[0]!.columns, 'id,actor_id,reason,before_rates,after_rates,changed_at');
    assert.equal(calls[0]!.columns!.includes('*'), false);
  });

  test('asks for one row more than the page size', async () => {
    const { client, calls } = fakeClient({ data: rows });
    await service.listHistory(client, 25, undefined);
    assert.equal(calls[0]!.limit, 26);
  });

  test('orders newest first', async () => {
    const { client, calls } = fakeClient({ data: rows });
    await service.listHistory(client, 25, undefined);
    assert.deepEqual(calls[0]!.orders, [
      ['changed_at', false],
      ['id', false],
    ]);
  });

  test('maps the rows and drops the extra one', async () => {
    const { client } = fakeClient({ data: rows });
    const page = await service.listHistory(client, 1, undefined);
    assert.equal(page.items.length, 1);
    assert.equal(page.items[0]!.beforeRates.platform_fee_bps, 500);
    assert.equal(page.items[0]!.actorId, 'actor');
  });

  test('a full page carries a next cursor', async () => {
    const { client } = fakeClient({ data: rows });
    const page = await service.listHistory(client, 1, undefined);
    assert.equal(typeof page.nextCursor, 'string');
    assert.equal(Buffer.from(page.nextCursor!, 'base64url').toString('utf8').startsWith('2026-12-10 19:00:00.2+00|id-2'), true);
  });

  test('the last page has no cursor', async () => {
    const { client } = fakeClient({ data: rows });
    const page = await service.listHistory(client, 5, undefined);
    assert.equal(page.nextCursor, null);
  });

  test('a cursor narrows the query with a boundary condition', async () => {
    const { client, calls } = fakeClient({ data: rows });
    const cursor = Buffer.from('2026-12-10 19:00:00.2+00|id-2', 'utf8').toString('base64url');
    await service.listHistory(client, 25, cursor);
    assert.deepEqual(calls[0]!.filters, [
      ['or', 'changed_at.lt.2026-12-10 19:00:00.2+00,and(changed_at.eq.2026-12-10 19:00:00.2+00,id.lt.id-2)'],
    ]);
  });

  // Corrected expectation, same reason as the read path above.
  test('a permission error is the generic 403 FORBIDDEN', async () => {
    const { client } = fakeClient({ error: { code: '42501', message: 'permission denied for table platform_config_history' } });
    const out = await rejection(() => service.listHistory(client, 25, undefined));
    assert.deepEqual(out, { status: 403, code: 'FORBIDDEN', message: 'You are not allowed to perform this action' });
  });
});

describe('the controller', () => {
  function controllerWith(result: Result): { controller: ConfigController; client: SupabaseClient; calls: Call[] } {
    const { client, calls } = fakeClient(result);
    return { controller: new ConfigController(new ConfigService()), client, calls };
  }

  const validBody = {
    expectedUpdatedAt: '2026-12-10 19:00:00.123456+00',
    platformFeeBps: 600,
    taxBps: 0,
    weightDiscrepancyThresholdBps: 500,
    reason: 'raise',
  };

  test('an unknown body field performs zero database calls', async () => {
    const { controller, client, calls } = controllerWith({ data: ROW });
    await rejection(() => controller.change(client, { ...validBody, extra: 1 }));
    assert.equal(calls.length, 0);
  });

  test('a float rate performs zero database calls', async () => {
    const { controller, client, calls } = controllerWith({ data: ROW });
    await rejection(() => controller.change(client, { ...validBody, taxBps: 1.5 }));
    assert.equal(calls.length, 0);
  });

  test('an empty reason performs zero database calls', async () => {
    const { controller, client, calls } = controllerWith({ data: ROW });
    await rejection(() => controller.change(client, { ...validBody, reason: '' }));
    assert.equal(calls.length, 0);
  });

  test('a missing expected version performs zero database calls', async () => {
    const { controller, client, calls } = controllerWith({ data: ROW });
    await rejection(() =>
      controller.change(client, {
        platformFeeBps: 600,
        taxBps: 0,
        weightDiscrepancyThresholdBps: 500,
        reason: 'raise',
      }),
    );
    assert.equal(calls.length, 0);
  });

  test('a valid body reaches the RPC once', async () => {
    const { controller, client, calls } = controllerWith({ data: ROW });
    const rates = await controller.change(client, validBody);
    assert.equal(rates.platformFeeBps, 600);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.target, 'tld_platform_config_set');
  });

  test('the history route validates the limit before the service runs', async () => {
    const { controller, client, calls } = controllerWith({ data: [] });
    await rejection(() => controller.history(client, '0', undefined));
    assert.equal(calls.length, 0);
  });

  test('the history route passes the default limit through', async () => {
    const { controller, client, calls } = controllerWith({ data: [] });
    const page = await controller.history(client, undefined, undefined);
    assert.equal(page.items.length, 0);
    assert.equal(calls[0]!.limit, 26);
  });

  test('the read route delegates to the RPC', async () => {
    const { controller, client, calls } = controllerWith({ data: ROW });
    await controller.current(client);
    assert.equal(calls[0]!.target, 'tld_platform_config_get');
  });
});

describe('the error map', () => {
  test('has exactly ten entries', () => {
    assert.equal(CONFIG_MESSAGE_MAP.size, 10);
  });

  test('every key is the whole database message', () => {
    for (const key of CONFIG_MESSAGE_MAP.keys()) {
      assert.equal(key.startsWith('platform config') || key.startsWith('finance role'), true, key);
      assert.equal(key.endsWith('.'), false, `trailing full stop in ${key}`);
    }
  });

  test('lookup is exact, never a prefix', () => {
    assert.equal(configFailureFor('platform config was modified'), null);
    assert.equal(configFailureFor('platform config rate is out of range because x'), null);
    assert.notEqual(configFailureFor('platform config rate is out of range'), null);
  });

  test('the stale entry is 409 PLATFORM_CONFIG_STALE', () => {
    const failure = configFailureFor('platform config was modified by another change');
    assert.equal(failure?.status, 409);
    assert.equal(failure?.code, 'PLATFORM_CONFIG_STALE');
  });

  test('an unknown message is a 500 with no database text', () => {
    const caught = toHttpException('boom from the database');
    assert.equal(caught.getStatus(), 500);
    assert.equal(JSON.stringify(caught.getResponse()).includes('boom'), false);
  });
});
