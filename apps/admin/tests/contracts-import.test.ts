import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  API_CONTRACT_VERSION,
  TLD_CONTRACTS_PACKAGE_NAME,
  TLD_CONTRACTS_VERSION,
} from '@tld/contracts';

test('@tld/contracts resolves from the admin workspace', () => {
  assert.equal(TLD_CONTRACTS_PACKAGE_NAME, '@tld/contracts');
  assert.match(TLD_CONTRACTS_VERSION, /^\d+\.\d+\.\d+$/u);
  assert.ok(Number.isInteger(API_CONTRACT_VERSION) && API_CONTRACT_VERSION >= 1);
});

/* ------------------------------------------------------------------------- */
/* 4-A staff panel: source-level guarantees                                  */
/* ------------------------------------------------------------------------- */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..');

const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8');

const ADMIN_SOURCES = [
  'app/layout.tsx',
  'app/page.tsx',
  'app/login/page.tsx',
  'app/kyc/page.tsx',
  'app/kyc/[id]/page.tsx',
  'app/fleet/page.tsx',
  'app/fleet/[type]/[id]/page.tsx',
  'app/reviews/page.tsx',
  'app/api/session/route.ts',
  'app/api/review/[...path]/route.ts',
  'middleware.ts',
  'lib/staff-api.ts',
  'lib/config-api.ts',
  'app/config/page.tsx',
  'app/api/config/route.ts',
  'app/api/config/history/route.ts',
];

test('1: the root layout is a Persian RTL document', () => {
  const layout = read('app/layout.tsx');
  assert.match(layout, /dir="rtl"/u);
  assert.match(layout, /lang="fa"/u);
  assert.match(layout, /\{children\}/u);
});

test('2: the login page carries Persian staff token copy', () => {
  const login = read('app/login/page.tsx');
  for (const phrase of ['ورود کارکنان', 'توکن دسترسی', 'ورود به پنل']) {
    assert.ok(login.includes(phrase), `missing "${phrase}"`);
  }
});

test('3: the dashboard links to the KYC and fleet queues', () => {
  const page = read('app/page.tsx');
  assert.ok(page.includes("href: '/kyc'"), 'no KYC link');
  assert.ok(page.includes("href: '/fleet'"), 'no fleet link');
  assert.ok(page.includes('صف احراز هویت'));
});

test('4: the API wrapper uses TLD_API_BASE_URL and a bearer header', () => {
  const api = read('lib/staff-api.ts');
  assert.ok(api.includes('process.env.TLD_API_BASE_URL'), 'base url must come from the environment');
  assert.ok(api.includes('`Bearer ${token}`'), 'the caller token must be sent as a bearer header');
});

test('5: the API wrapper never references a service-role key', () => {
  for (const file of ADMIN_SOURCES) {
    assert.ok(!read(file).includes('SERVICE_ROLE'), `${file} mentions a service-role key`);
  }
});

test('6: no app file imports a Supabase client', () => {
  for (const file of ADMIN_SOURCES) {
    assert.ok(!read(file).includes('@supabase/'), `${file} imports Supabase`);
  }
});

test('7: the session route stores an httpOnly cookie', () => {
  const route = read('app/api/session/route.ts');
  assert.match(route, /httpOnly:\s*true/u);
  assert.match(route, /sameSite/u);
  assert.ok(route.includes('maxAge'));
});

test('8: the session route proves the token against /api/me, not Supabase', () => {
  const route = read('app/api/session/route.ts');
  assert.ok(route.includes('/api/me'), 'must call the platform API');
  assert.ok(!route.includes('@supabase/'));
  assert.ok(route.includes('roleStatus'), 'an inactive staff role must be refused');
});

test('9: the KYC queue page renders Persian queue labels', () => {
  const page = read('app/kyc/page.tsx');
  for (const phrase of ['صف احراز هویت', 'نام متقاضی', 'وضعیت', 'تاریخ ارسال', 'تاریخ بررسی']) {
    assert.ok(page.includes(phrase), `missing "${phrase}"`);
  }
});

test('10: the KYC detail page carries the approve and reject form', () => {
  const page = read('app/kyc/[id]/page.tsx');
  assert.ok(page.includes('تأیید پرونده'), 'no approve button');
  assert.ok(page.includes('رد پرونده'), 'no reject button');
  assert.ok(page.includes('name="reason"'), 'no reason field');
  assert.ok(page.includes('value="approved"') && page.includes('value="rejected"'));
});

test('11: the fleet page renders the vehicle and trailer sections', () => {
  const page = read('app/fleet/page.tsx');
  assert.ok(page.includes('خودروها'));
  assert.ok(page.includes('تریلی‌ها'));
  assert.ok(page.includes('کشنده'));
  assert.ok(page.includes('نیمه‌تریلی'));
});

test('12: the fleet detail page carries approve and needs_changes', () => {
  const page = read('app/fleet/[type]/[id]/page.tsx');
  assert.ok(page.includes('تأیید مدارک'));
  assert.ok(page.includes('نیاز به اصلاح مدارک'));
  assert.ok(page.includes('value="approved"') && page.includes('value="needs_changes"'));
});

test('13: middleware redirects a protected route when the cookie is missing', () => {
  const middleware = read('middleware.ts');
  assert.ok(middleware.includes('SESSION_COOKIE'));
  assert.ok(middleware.includes("url.pathname = '/login'"));
  for (const path of ['/kyc', '/fleet', '/reviews', '/config']) {
    assert.ok(middleware.includes(path), `missing protected path ${path}`);
  }
});

test('14: no admin file stores a token in web storage', () => {
  for (const file of ADMIN_SOURCES) {
    const source = read(file);
    assert.ok(!source.includes('localStorage'), `${file} uses localStorage`);
    assert.ok(!source.includes('sessionStorage'), `${file} uses sessionStorage`);
  }
});

/* ------------------------------------------------------------------------- */
/* 4-B rate page: source-level guarantees                                    */
/* ------------------------------------------------------------------------- */

test('15: the session role list carries the finance roles', () => {
  const route = read('app/api/session/route.ts');
  for (const role of ['super_admin', 'ops_admin', 'finance_admin', 'dispute_arbitrator']) {
    assert.ok(route.includes(role), `the session route does not admit ${role}`);
  }
  assert.ok(route.includes('STAFF_SESSION_ROLES'));
});

test('16: the rate page speaks Persian', () => {
  const page = read('app/config/page.tsx');
  for (const label of ['کارمزد پلتفرم', 'مالیات', 'آستانه اختلاف وزن', 'دلیل تغییر', 'تاریخچه تغییرات']) {
    assert.ok(page.includes(label), `missing Persian label ${label}`);
  }
});

test('17: the reason field is required and bounded', () => {
  const page = read('app/config/page.tsx');
  assert.ok(page.includes('name="reason"'));
  assert.ok(page.includes('required'));
  assert.ok(page.includes('maxLength={1000}'));
});

test('18: the version token travels exactly as received', () => {
  const page = read('app/config/page.tsx');
  assert.ok(page.includes('name="expectedUpdatedAt"'));
  assert.ok(page.includes('value={rates.updatedAt}'), 'the hidden field must carry the raw string');
  const hidden = page.slice(page.indexOf('name="expectedUpdatedAt"'), page.indexOf('/>', page.indexOf('name="expectedUpdatedAt"')));
  for (const forbidden of ['new Date', 'toISOString', 'toLocaleString', 'Date.parse']) {
    assert.equal(hidden.includes(forbidden), false, `the hidden token passes through ${forbidden}`);
  }
  const route = read('app/api/config/route.ts');
  assert.ok(route.includes("form.get('expectedUpdatedAt')"));
  assert.equal(route.includes('new Date'), false);
});

test('19: the carrier share is displayed, never editable', () => {
  const page = read('app/config/page.tsx');
  assert.ok(page.includes('carrierShareBps'));
  assert.equal(page.includes('name="carrierShareBps"'), false, 'the form must not post a carrier share');
  const api = read('lib/config-api.ts');
  assert.equal(api.includes('carrierShareBps: number;\n  reason'), false);
  assert.equal(api.includes('p_carrier_share_bps'), false);
});

test('20: a stale write has its own Persian message', () => {
  const api = read('lib/config-api.ts');
  assert.ok(api.includes('PLATFORM_CONFIG_STALE'));
  const line = api.slice(api.indexOf('PLATFORM_CONFIG_STALE'), api.indexOf('\n', api.indexOf('PLATFORM_CONFIG_STALE')));
  assert.ok(/[\u0600-\u06FF]/u.test(line), 'the stale message is not Persian');
  assert.ok(line.includes('صفحه را تازه کنید'));
  const route = read('app/api/config/route.ts');
  assert.ok(route.includes('configMessage'));
});

test('21: the panel holds no Supabase client and no service-role key', () => {
  for (const file of ADMIN_SOURCES) {
    const source = read(file);
    for (const forbidden of ['@supabase/supabase-js', 'createClient', 'SERVICE_ROLE', 'service_role']) {
      assert.equal(source.includes(forbidden), false, `${file} mentions ${forbidden}`);
    }
  }
});

test('22: every config call goes through the API base URL', () => {
  const api = read('lib/config-api.ts');
  assert.ok(api.includes('staffRequest'));
  for (const path of ['staff/config', 'staff/config/history']) {
    assert.ok(api.includes(path), `missing ${path}`);
  }
  assert.equal(api.includes('fetch('), false, 'no raw fetch bypasses the wrapper');
});

test('23: the review forms are gated on the reviewer roles', () => {
  for (const file of ['app/kyc/[id]/page.tsx', 'app/fleet/[type]/[id]/page.tsx']) {
    const page = read(file);
    assert.ok(page.includes('REVIEW_ROLES'), `${file} is not role-aware`);
    assert.ok(page.includes('hasRole'), `${file} does not test the role`);
    assert.ok(page.includes('currentRole'), `${file} does not read the signed-in role`);
  }
  const lib = read('lib/staff-api.ts');
  assert.ok(lib.includes('REVIEW_ROLES'));
  assert.ok(lib.includes('CONFIG_ROLES'));
});
