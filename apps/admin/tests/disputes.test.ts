import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  DISPUTE_READ_ROLES,
  DISPUTE_RULE_ROLES,
  canReadDisputes,
  canRuleDisputes,
  disputeFailureMessage,
} from '../lib/disputes';

const ROOT = join(import.meta.dirname, '..');
const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8');

const QUEUE = 'app/disputes/page.tsx';
const DETAIL = 'app/disputes/[tripId]/page.tsx';
const ACTIONS = 'app/disputes/[tripId]/actions.ts';
const LIB = 'lib/disputes.ts';
const NAV = 'app/page.tsx';
const MIDDLEWARE = 'middleware.ts';

const DISPUTE_SOURCES = [QUEUE, DETAIL, ACTIONS, LIB];

test('the dashboard links to the dispute queue', () => {
  const nav = read(NAV);
  assert.ok(nav.includes("href: '/disputes'"));
  assert.ok(nav.includes('صف اختلاف‌ها'));
});

test('the dispute routes are in the protected list and the middleware matcher', () => {
  const middleware = read(MIDDLEWARE);
  assert.ok(middleware.includes("'/disputes'"));
  assert.ok(middleware.includes("'/disputes/:path*'"));
});

test('the queue page carries the Persian labels and the status filter', () => {
  const queue = read(QUEUE);
  assert.ok(queue.includes('صف اختلاف‌ها'));
  assert.ok(queue.includes('دلیل اختلاف'));
  assert.ok(queue.includes('وضعیت وجه'));
  assert.ok(queue.includes("['open', 'final', 'all']"));
  assert.ok(queue.includes('DISPUTE_STATUS_LABELS'));
});

test('the ruling form is gated to super_admin and dispute_arbitrator only', () => {
  assert.deepEqual([...DISPUTE_RULE_ROLES], ['super_admin', 'dispute_arbitrator']);
  assert.equal(canRuleDisputes('super_admin'), true);
  assert.equal(canRuleDisputes('dispute_arbitrator'), true);
  assert.equal(canRuleDisputes('finance_admin'), false);
  assert.equal(canRuleDisputes('ops_admin'), false);
  assert.equal(canRuleDisputes(null), false);
  const detail = read(DETAIL);
  assert.ok(detail.includes('canRuleDisputes(role)'));
  assert.ok(detail.includes('only path that settles money'));
});

test('finance_admin reads everything and gets no ruling form', () => {
  assert.deepEqual([...DISPUTE_READ_ROLES], ['super_admin', 'dispute_arbitrator', 'finance_admin']);
  assert.equal(canReadDisputes('finance_admin'), true);
  assert.equal(canReadDisputes('ops_admin'), false);
  const detail = read(DETAIL);
  assert.ok(detail.includes('mayRule ?'), 'the form is behind the ruling predicate');
  assert.ok(detail.includes('فقط اجازه مشاهده دارد'), 'a read-only sentence exists for the other roles');
});

test('the content hash and the expected escrow status travel as hidden, unparsed fields', () => {
  const detail = read(DETAIL);
  for (const field of ['contentHash', 'expectedEscrowStatus', 'challengeId']) {
    assert.ok(detail.includes(`type="hidden" name="${field}"`), `${field} is a hidden field`);
  }
  const actions = read(ACTIONS);
  for (const source of [detail, actions]) {
    assert.ok(!source.includes('new Date('), 'no Date is constructed');
    assert.ok(!source.includes('toISOString'), 'no timestamp is re-serialised');
    assert.ok(!source.includes('toLocale'), 'no locale formatting');
    assert.ok(!source.includes('parseInt('), 'no numeric parsing of the carried values');
  }
});

test('a conflict maps to the Persian reload message and is never auto-retried', () => {
  assert.equal(
    disputeFailureMessage({ code: 'DISPUTE_STALE', status: 409 }),
    'این پرونده تغییر کرده است. صفحه را دوباره بارگذاری کنید.',
  );
  assert.equal(
    disputeFailureMessage({ code: 'DISPUTE_CHALLENGE_EXPIRED', status: 422 }),
    'کد یک‌بارمصرف منقضی شده است. کد تازه بگیرید.',
  );
  const actions = read(ACTIONS);
  assert.ok(actions.includes('never retried automatically'));
  assert.ok(!actions.includes('retry('));
});

test('the carrier share is rendered read-only, never as an input', () => {
  const detail = read(DETAIL);
  assert.ok(detail.includes('سهم شرکت حمل'));
  assert.ok(!/name="carrier/i.test(detail));
  assert.ok(!/name="carrierShareBps"/.test(detail));
});

test('the panel never talks to Supabase directly', () => {
  for (const file of DISPUTE_SOURCES) {
    const source = read(file);
    assert.ok(!source.includes('@supabase/supabase-js'), `${file} imports no Supabase client`);
    assert.ok(!source.includes('createClient'), `${file} creates no client`);
    assert.ok(!source.includes('service_role'), `${file} names no service role`);
    assert.ok(!source.includes('SUPABASE_SERVICE'), `${file} reads no service key`);
  }
});

test('the panel keeps nothing in browser storage', () => {
  for (const file of DISPUTE_SOURCES) {
    const source = read(file);
    assert.ok(!source.includes('localStorage'), `${file} uses no localStorage`);
    assert.ok(!source.includes('sessionStorage'), `${file} uses no sessionStorage`);
  }
});

test('the ruling request sends the five documented fields', () => {
  const actions = read(ACTIONS);
  for (const field of ['outcome', 'reason', 'challengeId', 'expectedEscrowStatus', 'contentHash']) {
    assert.ok(actions.includes(`${field}: String(formData.get('${field}')`), `${field} is forwarded`);
  }
  assert.ok(actions.includes('ttlSeconds: 300'));
});

test('every dispute call goes through the staff API proxy with the session cookie', () => {
  const lib = read(LIB);
  assert.ok(lib.includes('/staff/disputes'));
  assert.ok(!/\bfetch\(/.test(lib), 'the lib uses staffRequest, not raw fetch');
  const actions = read(ACTIONS);
  assert.ok(actions.includes('SESSION_COOKIE'));
});
