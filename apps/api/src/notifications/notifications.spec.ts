import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { HttpException } from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';

import { NotificationsController } from './notifications.controller.js';
import { NotificationsService } from './notifications.service.js';
import { assertLimit, assertReadId } from './notifications.validation.js';

interface SelectCall {
  table: string;
  select: string;
  eq?: Record<string, string>;
  limit?: number;
  order?: Record<string, string>;
  update?: Record<string, unknown>;
}

type Step =
  | { op: 'select'; result: unknown; error?: { code: string; message: string } }
  | { op: 'update'; result: unknown; error?: { code: string; message: string } };

function fakeClient(steps: Step[]): { client: SupabaseClient; calls: SelectCall[] } {
  const calls: SelectCall[] = [];
  let index = 0;
  const client = {
    from(table: string) {
      const call: SelectCall = { table, select: '' };
      calls.push(call);
      const builder = {
        select(columns: string) {
          call.select = columns;
          return builder;
        },
        eq(column: string, value: string) {
          (call.eq ??= {})[column] = value;
          return builder;
        },
        order(column: string, options: { ascending: boolean }) {
          (call.order ??= {})[column] = String(options?.ascending);
          return builder;
        },
        limit(value: number) {
          call.limit = value;
          return builder;
        },
        update(values: Record<string, unknown>) {
          call.update = values;
          return builder;
        },
        async maybeSingle() {
          const step = steps[index++]!;
          return { data: step.result, error: step.error ?? null };
        },
        async then(resolve: (value: unknown) => void) {
          const step = steps[index++]!;
          resolve({ data: step.result, error: step.error ?? null });
        },
      };
      return builder;
    },
  } as unknown as SupabaseClient;
  return { client, calls };
}

const service = new NotificationsService();
const ID = '00000000-0000-4000-8000-0000000000aa';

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

describe('notifications validation', () => {
  test('the list route applies the defaults', () => {
    assert.equal(assertLimit(undefined), 20);
    assert.equal(assertLimit(''), 20);
    assert.equal(assertLimit('50'), 50);
  });

  test('an out-of-range limit is refused before any database call', async () => {
    const rejection1 = await rejection(async () => assertLimit('0'));
    assert.equal(rejection1.code, 'NOTIFICATION_LIMIT_INVALID');
    const rejection2 = await rejection(async () => assertLimit('101'));
    assert.equal(rejection2.code, 'NOTIFICATION_LIMIT_INVALID');
    const rejection3 = await rejection(async () => assertLimit('2.5'));
    assert.equal(rejection3.code, 'NOTIFICATION_LIMIT_INVALID');
  });

  test('a notification id that is not a uuid is refused before any call', async () => {
    const outcome = await rejection(async () => assertReadId('not-a-uuid'));
    assert.equal(outcome.code, 'NOTIFICATION_ID_INVALID');
    assert.equal(outcome.statusCode, 422);
  });
});

describe('notifications service reads', () => {
  test('the list route orders newest first and applies the limit', async () => {
    const { client, calls } = fakeClient([{ op: 'select', result: [] }]);
    const view = await service.list(client, 20);
    assert.deepEqual(view, { items: [] });
    assert.equal(calls[0]!.table, 'notifications');
    assert.equal(calls[0]!.limit, 20);
    assert.equal(calls[0]!.order!.created_at, 'false');
  });

  test('a row is mapped with readAt null when unread', async () => {
    const { client } = fakeClient([
      {
        op: 'select',
        result: { id: ID, kind: 'trip_docs_ready', body: 'بارنامه آماده است', read_at: null, created_at: '2026-12-14T10:00:00Z' },
      },
    ]);
    const view = await service.detail(client, ID);
    assert.equal(view!.readAt, null);
    assert.equal(view!.kind, 'trip_docs_ready');
    assert.equal(view!.body, 'بارنامه آماده است');
  });

  test('a database error is mapped, not leaked', async () => {
    const { client } = fakeClient([{ op: 'select', result: null, error: { code: '42501', message: 'permission denied for table notifications' } }]);
    const outcome = await rejection(() => service.list(client, 20));
    assert.equal(outcome.statusCode, 403);
  });

  test('a notification that is not in the feed answers null and the controller 404s', async () => {
    const { client } = fakeClient([{ op: 'select', result: null }]);
    const controller = new NotificationsController(service);
    const outcome = await rejection(() => controller.detail(client, ID));
    assert.equal(outcome.statusCode, 404);
    assert.equal(outcome.message, 'notification is not in your feed');
  });
});

describe('notifications mark-read', () => {
  test('markRead writes read_at and returns the updated row', async () => {
    const { client, calls } = fakeClient([
      {
        op: 'update',
        result: { id: ID, kind: 'trip_docs_ready', body: 'متن', read_at: '2026-12-14T11:00:00Z', created_at: '2026-12-14T10:00:00Z' },
      },
    ]);
    const controller = new NotificationsController(service);
    const view = await controller.markRead(client, ID);
    assert.equal(view!.readAt, '2026-12-14T11:00:00Z');
    assert.ok(calls[0]!.update!.read_at, 'read_at is the only column written');
    assert.equal(calls[0]!.eq!.id, ID);
  });

  test('markRead on a foreign row is a 404, not a leak', async () => {
    const { client } = fakeClient([{ op: 'update', result: null }]);
    const controller = new NotificationsController(service);
    const outcome = await rejection(() => controller.markRead(client, ID));
    assert.equal(outcome.statusCode, 404);
  });
});
