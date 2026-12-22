import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { SupabaseClient } from '@supabase/supabase-js';

import { OutboxWorker, type OutboxRow } from './outbox.worker.js';
import type { ServiceRoleClientFactory } from '../supabase/service-role.factory.js';

interface Call {
  kind: 'rpc' | 'insert';
  name?: string;
  args?: Record<string, unknown>;
  row?: Record<string, unknown>;
}

interface Script {
  claim?: { data: OutboxRow[] | null; error: { message: string } | null };
  insert?: { error: { message: string } | null };
  markSent?: { error: { message: string } | null };
  markFailed?: { error: { message: string } | null };
}

function fakeClient(script: Script = {}) {
  const calls: Call[] = [];
  const client = {
    async rpc(name: string, args: Record<string, unknown>) {
      calls.push({ kind: 'rpc', name, args });
      if (name === 'tld_outbox_claim') {
        return script.claim ?? { data: [], error: null };
      }
      if (name === 'tld_outbox_mark_sent') {
        return script.markSent ?? { data: null, error: null };
      }
      if (name === 'tld_outbox_mark_failed') {
        return script.markFailed ?? { data: null, error: null };
      }
      return { data: null, error: { message: `unexpected rpc ${name}` } };
    },
    from(table: string) {
      assert.equal(table, 'notifications');
      return {
        insert(row: Record<string, unknown>) {
          calls.push({ kind: 'insert', name: table, row });
          return Promise.resolve(script.insert ?? { error: null });
        },
      };
    },
  } as unknown as SupabaseClient;
  return { client, calls };
}

function factoryReturning(client: SupabaseClient | null): ServiceRoleClientFactory {
  return { create: () => client } as unknown as ServiceRoleClientFactory;
}

const ROW: OutboxRow = {
  id: '00000000-0000-4000-8000-0000000000b1',
  kind: 'notification',
  recipient_id: '00000000-0000-4000-8000-0000000000b2',
  payload: { body: 'بارنامه آماده است', kind: 'trip_docs_ready' },
  attempts: 1,
};

describe('outbox worker dispatch', () => {
  test('a notification row becomes a notifications row and is marked sent', async () => {
    const { client, calls } = fakeClient({ claim: { data: [ROW], error: null } });
    const worker = new OutboxWorker(factoryReturning(client));

    const run = await worker.runOnce(client);

    assert.deepEqual(run, { claimed: 1, sent: 1, failed: 0, claimFailed: false });
    const insert = calls.find((call) => call.kind === 'insert')!;
    assert.deepEqual(insert.row, {
      user_id: ROW.recipient_id,
      kind: 'trip_docs_ready',
      body: 'بارنامه آماده است',
    });
    const sentCall = calls.find((call) => call.name === 'tld_outbox_mark_sent')!;
    assert.deepEqual(sentCall.args, { p_id: ROW.id });
    assert.ok(!calls.some((call) => call.name === 'tld_outbox_mark_failed'));
  });

  test('an unknown kind is parked with a reason and never inserted', async () => {
    const { client, calls } = fakeClient({
      claim: { data: [{ ...ROW, kind: 'sms' }], error: null },
    });
    const worker = new OutboxWorker(factoryReturning(client));

    const run = await worker.runOnce(client);

    assert.equal(run.failed, 1);
    assert.equal(run.sent, 0);
    assert.ok(!calls.some((call) => call.kind === 'insert'));
    const failedCall = calls.find((call) => call.name === 'tld_outbox_mark_failed')!;
    assert.equal(failedCall.args!['p_error'], 'unsupported outbox kind: sms');
  });

  test('a load_match row (auto dispatch, Migration #35) becomes a notification', async () => {
    const loadMatch: OutboxRow = {
      ...ROW,
      kind: 'load_match',
      payload: {
        body: 'بار جدیدی مناسب ناوگان شما منتشر شد.',
        kind: 'load_match',
        loadId: '00000000-0000-4000-8000-0000000000c1',
      },
    };
    const { client, calls } = fakeClient({ claim: { data: [loadMatch], error: null } });
    const worker = new OutboxWorker(factoryReturning(client));

    const run = await worker.runOnce(client);

    assert.deepEqual(run, { claimed: 1, sent: 1, failed: 0, claimFailed: false });
    const insert = calls.find((call) => call.kind === 'insert')!;
    assert.deepEqual(insert.row, {
      user_id: ROW.recipient_id,
      kind: 'load_match',
      body: 'بار جدیدی مناسب ناوگان شما منتشر شد.',
    });
    assert.ok(calls.some((call) => call.name === 'tld_outbox_mark_sent'));
    assert.ok(!calls.some((call) => call.name === 'tld_outbox_mark_failed'));
  });

  test('a load_match row without a payload body is parked, not sent empty', async () => {
    const { client, calls } = fakeClient({
      claim: { data: [{ ...ROW, kind: 'load_match', payload: { loadId: 'x' } }], error: null },
    });
    const worker = new OutboxWorker(factoryReturning(client));

    const run = await worker.runOnce(client);

    assert.equal(run.failed, 1);
    assert.ok(!calls.some((call) => call.kind === 'insert'));
  });

  test('a row without a body is parked, not sent empty', async () => {
    const { client, calls } = fakeClient({
      claim: { data: [{ ...ROW, payload: {} }], error: null },
    });
    const worker = new OutboxWorker(factoryReturning(client));

    await worker.runOnce(client);

    assert.ok(!calls.some((call) => call.kind === 'insert'));
    const failedCall = calls.find((call) => call.name === 'tld_outbox_mark_failed')!;
    assert.equal(failedCall.args!['p_error'], 'payload.body is required for a notification');
  });

  test('an insert error is reported to the retry path with its message', async () => {
    const { client, calls } = fakeClient({
      claim: { data: [ROW], error: null },
      insert: { error: { message: 'duplicate key value violates unique constraint' } },
    });
    const worker = new OutboxWorker(factoryReturning(client));

    const run = await worker.runOnce(client);

    assert.equal(run.failed, 1);
    const failedCall = calls.find((call) => call.name === 'tld_outbox_mark_failed')!;
    assert.equal(failedCall.args!['p_error'], 'duplicate key value violates unique constraint');
    assert.ok(!calls.some((call) => call.name === 'tld_outbox_mark_sent'));
  });

  test('a claim failure dispatches nothing and says so', async () => {
    const { client, calls } = fakeClient({
      claim: { data: null, error: { message: 'connection reset' } },
    });
    const worker = new OutboxWorker(factoryReturning(client));

    const run = await worker.runOnce(client);

    assert.deepEqual(run, { claimed: 0, sent: 0, failed: 0, claimFailed: true });
    assert.equal(calls.length, 1, 'only the claim itself ran');
  });

  test('a mark_sent failure leaves the row on the retry path', async () => {
    const { client, calls } = fakeClient({
      claim: { data: [ROW], error: null },
      markSent: { error: { message: 'row is not in processing state' } },
    });
    const worker = new OutboxWorker(factoryReturning(client));

    const run = await worker.runOnce(client);

    assert.equal(run.failed, 1);
    assert.equal(run.sent, 0);
    assert.ok(calls.some((call) => call.name === 'tld_outbox_mark_sent'));
  });

  test('the claim limit is passed through', async () => {
    const { client, calls } = fakeClient({ claim: { data: [], error: null } });
    const worker = new OutboxWorker(factoryReturning(client));

    await worker.runOnce(client, 25);

    const claimCall = calls.find((call) => call.name === 'tld_outbox_claim')!;
    assert.deepEqual(claimCall.args, { p_limit: 25 });
  });
});

describe('outbox worker lifecycle', () => {
  test('without a service-role client the loop does not start', () => {
    const worker = new OutboxWorker(factoryReturning(null));
    assert.equal(worker.start(1000), false);
    worker.stop();
  });

  test('with a service-role client the loop starts once and stops cleanly', () => {
    const { client } = fakeClient({ claim: { data: [], error: null } });
    const worker = new OutboxWorker(factoryReturning(client));
    assert.equal(worker.start(60_000), true);
    assert.equal(worker.start(60_000), true, 'a second start is a no-op');
    worker.stop();
    assert.equal(worker.start(60_000), true, 'start after stop is allowed');
    worker.stop();
  });
});
