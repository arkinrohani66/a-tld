/**
 * Suite 26 — Migration #26: the finance read surface.
 *
 * Applies #1-#26 from zero. Every assertion is scoped to the rows the case
 * creates, or compared against the ground truth the same caller can read
 * directly; no case pins a migration count with `==`.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { PGlite } from '@electric-sql/pglite';
import {
  applyMigrations,
  applySqlFixture,
  createDatabase,
  listMigrations,
  queryRows,
} from './helpers/pglite.js';

const M22 = '20261210180000_psp_events_escrow_settlement.sql';
const M23 = '20261211100000_staff_review_workflows.sql';
const M24 = '20261211120000_platform_config_rate_history.sql';
const M25 = '20261212100000_dispute_ruling_mfa_challenges.sql';
const M26 = '20261212120000_finance_read_dashboard.sql';

const HASH_22 = '56bcd74f7c5d612fe8805b101576beb9ce5d3a4065a9bbe86601e54c9930557c';
const HASH_23 = '17c56a16bf9df065af721287d37196030887d2403abc40c1e77fd5c021e71d45';
const HASH_24 = 'a68484542dcc1ed55ece3ef656a81026088fcb520bf32dbed2b622e85c1fbdbf';
const HASH_25 = '7105ffdea75acae26ea24878d0fed6981ded5fbd18b325219b7b45360b15fe8b';

const SHIPPER = '11111111-1111-4111-8111-111111111111';
const DRIVER = '22222222-2222-4222-8222-222222222222';
const SUPER = '33333333-3333-4333-8333-333333333333';
const OPS = '44444444-4444-4444-8444-444444444444';
const FIN = '55555555-5555-4555-8555-555555555555';
const ARB = '66666666-6666-4666-8666-666666666666';
const FIN_OFF = '99999999-9999-4999-8999-999999999998';

const VEHICLE = '99999999-9999-4999-8999-999999999999';

let db: PGlite;
let seq = 0;

function uuid(): string {
  seq += 1;
  return `00000000-0000-4000-8000-${seq.toString(16).padStart(12, '0')}`;
}

async function rows<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
  return queryRows<T>(db, sql, params);
}

async function column(sql: string, params: unknown[] = []): Promise<string | null> {
  const out = await rows<Record<string, unknown>>(sql, params);
  const first = out[0];
  if (!first) return null;
  const value = Object.values(first)[0];
  return value === null || value === undefined ? null : String(value);
}

type Outcome = { ok: true; value: unknown } | { ok: false; code: string; message: string };

async function asUser(userId: string | null, fn: () => Promise<unknown>, commit = false): Promise<Outcome> {
  await db.exec('begin');
  await db.exec('set local role authenticated');
  if (userId !== null) {
    await db.exec(`select set_config('app.current_user_id', '${userId}', true)`);
  }
  try {
    const value = await fn();
    await db.exec(commit ? 'commit' : 'rollback');
    return { ok: true, value };
  } catch (error) {
    const err = error as { code?: string; message?: string };
    try {
      await db.exec('rollback');
    } catch {
      // already aborted
    }
    return { ok: false, code: err.code ?? '', message: String(err.message ?? '').split('\n')[0] ?? '' };
  }
}

function assertRejected(outcome: Outcome, code: string, needle: string): void {
  assert.equal(outcome.ok, false, `expected rejection ${code} / ${needle}`);
  if (outcome.ok) return;
  assert.equal(outcome.code, code, `SQLSTATE for ${needle}`);
  assert.ok(
    outcome.message.includes(needle),
    `expected message to contain "${needle}", got "${outcome.message}"`,
  );
}

interface Seeded {
  escrow: string;
  trip: string;
  gross: number;
}

/** Inserts a load/offer/trip/escrow through the backend context (no auth.uid). */
async function seedEscrow(options: {
  status: 'funded' | 'locked_for_trip' | 'disputed' | 'pending';
  createdAt: string;
  gross?: number;
  release?: boolean;
}): Promise<Seeded> {
  const gross = options.gross ?? 5_000_000;
  const fee = Math.round(gross * 0.05);
  const tax = 0;
  const net = gross - fee - tax;
  const trip = uuid();
  const escrow = uuid();
  const load = uuid();
  const offer = uuid();

  await db.exec(`insert into public.loads (id, shipper_id, load_status, cargo_title, pickup_province, pickup_city, delivery_province, delivery_city, amount_irr, posted_at, weight_kg, created_at)
    values ('${load}','${SHIPPER}','offer_accepted','Steel coils','Tehran','Tehran','Isfahan','Isfahan',${gross}, now(), 20000, '${options.createdAt}')`);
  await db.exec(`insert into public.offers (id, load_id, driver_id, vehicle_id, offer_status, amount_irr, accepted_at)
    values ('${offer}','${load}','${DRIVER}','${VEHICLE}','accepted',${gross}, now())`);
  await db.exec(`insert into public.trips (id, offer_id, load_id, driver_id, trip_status, en_route_at)
    values ('${trip}','${offer}','${load}','${DRIVER}','en_route', now())`);
  // A released escrow is inserted in its final state: the UPDATE path demands
  // the delivery photo, the accepted confirmation, the laden ticket and the
  // weight review of Migration #21, and this suite is about reading the ledger,
  // not about that gate (suites 21 and 22 own it).
  const released = options.release === true;
  const initialStatus = released ? 'released' : 'pending';
  const stampColumns = released ? ', funded_at, locked_at, released_at' : '';
  const stampValues = released
    ? `, now() - interval '30 minutes', now() - interval '20 minutes', now() - interval '10 minutes'`
    : '';
  // tld_escrow_assert_invariants forces every INSERT to 'pending'. A released
  // fixture row has to skip that one check: suites 21 and 22 own the real
  // release path (delivery photo, confirmation, tickets, weight review), and
  // this suite is about reading the ledger. The ledger trigger still validates
  // every entry against the escrow snapshot.
  if (released) {
    await db.exec('alter table public.escrows disable trigger tld_escrow_assert_invariants');
  }
  await db.exec(`insert into public.escrows (id, trip_id, load_id, driver_id, shipper_id, escrow_status, gross_amount_irr, platform_fee_bps, tax_bps, platform_fee_irr, tax_on_fee_irr, net_driver_amount_irr, created_at${stampColumns})
    values ('${escrow}','${trip}','${load}','${DRIVER}','${SHIPPER}','${initialStatus}',${gross},500,0,${fee},${tax},${net}, '${options.createdAt}'${stampValues})`);
  if (released) {
    await db.exec('alter table public.escrows enable trigger tld_escrow_assert_invariants');
  }

  if (
    released ||
    options.status === 'funded' ||
    options.status === 'locked_for_trip' ||
    options.status === 'disputed'
  ) {
    if (!released) {
      await db.exec(`update public.escrows set escrow_status='funded', funded_at=now() where id='${escrow}'`);
    }
    await db.exec(`begin`);
    await db.exec(`insert into public.ledger_transactions (escrow_id, purpose, idempotency_key)
      values ('${escrow}','funding','funding:${escrow}')`);
    const tx = await column(`select id from public.ledger_transactions where escrow_id='${escrow}'`);
    await db.exec(`insert into public.ledger_entries (transaction_id, account_code, entry_type, amount_irr)
      values ('${tx}','escrow_cash','debit',${gross}), ('${tx}','shipper_escrow_liability','credit',${gross})`);
    await db.exec('commit');
  }

  if (!released && (options.status === 'locked_for_trip' || options.status === 'disputed')) {
    await db.exec(`update public.escrows set escrow_status='locked_for_trip', locked_at=now() where id='${escrow}'`);
  }

  if (!released && options.status === 'disputed') {
    await db.exec(`update public.trips set trip_status='disputed', dispute_reason='cargo damaged', disputed_at=now() where id='${trip}'`);
    await db.exec(`update public.escrows set escrow_status='disputed', dispute_reason='cargo damaged', disputed_at=now() where id='${escrow}'`);
  }

  if (released) {
    // The ledger trigger requires a released escrow with released_at set, and
    // the release entries to match the escrow snapshot exactly.
    // Release entries mirror the escrow snapshot; tax is added separately when > 0.\n             ('${'{}'}','tax_payable','credit',${tax})` : '';
    await db.exec(`begin`);
    await db.exec(`insert into public.ledger_transactions (escrow_id, purpose, idempotency_key)
      values ('${escrow}','release','release:${escrow}')`);
    const tx = await column(`select id from public.ledger_transactions where escrow_id='${escrow}' and purpose='release'`);
    await db.exec(`insert into public.ledger_entries (transaction_id, account_code, entry_type, amount_irr)
      values ('${tx}','shipper_escrow_liability','debit',${gross}),
             ('${tx}','driver_payable','credit',${net}),
             ('${tx}','platform_fee_revenue','credit',${fee})`);
    if (tax > 0) {
      await db.exec(`insert into public.ledger_entries (transaction_id, account_code, entry_type, amount_irr)
        values ('${tx}','tax_payable','credit',${tax})`);
    }
    await db.exec('commit');
  }

  return { escrow, trip, gross };
}

async function summary(userId = FIN): Promise<Record<string, unknown>> {
  const outcome = await asUser(userId, () => column(`select public.tld_finance_summary()::text`));
  if (!outcome.ok) throw new Error(`summary failed: ${outcome.code} ${outcome.message}`);
  return JSON.parse(String(outcome.value)) as Record<string, unknown>;
}

async function page(
  userId: string,
  status = 'all',
  limit = 25,
  cursor: string | null = null,
): Promise<{ items: Array<Record<string, unknown>>; nextCursor: string | null }> {
  const cursorSql = cursor === null ? 'null' : `'${cursor.replace(/'/gu, "''")}'`;
  const outcome = await asUser(
    userId,
    () => column(`select public.tld_finance_escrow_page('${status}', ${limit}, ${cursorSql})::text`),
  );
  if (!outcome.ok) throw new Error(`page failed: ${outcome.code} ${outcome.message}`);
  return JSON.parse(String(outcome.value)) as { items: Array<Record<string, unknown>>; nextCursor: string | null };
}

async function ledger(userId: string, escrowId: string | null) {
  const arg = escrowId === null ? 'null' : `'${escrowId}'`;
  const outcome = await asUser(userId, () => column(`select public.tld_finance_ledger(${arg})::text`));
  return { outcome, value: outcome.ok ? (JSON.parse(String(outcome.value)) as Record<string, unknown>) : null };
}

before(async () => {
  db = await createDatabase();
  await applySqlFixture(db, 'auth-stub.sql');
  await applyMigrations(db, { through: M26 });
  await db.exec(`do $$ begin
    if not exists (select 1 from pg_roles where rolname='anon') then create role anon nologin; end if;
  end $$`);

  await db.exec(`
    insert into auth.users (id, email) values
      ('${SHIPPER}','shipper@example.test'),
      ('${DRIVER}','driver@example.test'),
      ('${SUPER}','super@example.test'),
      ('${OPS}','ops@example.test'),
      ('${FIN}','finance@example.test'),
      ('${ARB}','arb@example.test'),
      ('${FIN_OFF}','finoff@example.test');
    insert into public.users (id, role, role_status, phone) values
      ('${SHIPPER}','individual_shipper','active','09120000001'),
      ('${DRIVER}','driver','active','09120000002'),
      ('${SUPER}','super_admin','active','09120000003'),
      ('${OPS}','ops_admin','active','09120000004'),
      ('${FIN}','finance_admin','active','09120000005'),
      ('${ARB}','dispute_arbitrator','active','09120000006'),
      ('${FIN_OFF}','finance_admin','suspended','09120000007');
    insert into public.vehicles (id, owner_id, vehicle_type, vehicle_status, plate_text, plate_normalized, plate_type, plate_background_color, vehicle_documents_verified, capacity_kg, body_type_code, freight_matching_enabled, reviewed_by, reviewed_at)
      values ('${VEHICLE}','${DRIVER}','truck_10w','approved','44ع00001','44ع00001','public','yellow',true,25000,'flatbed',true,'${OPS}',now());
  `);
});

after(async () => {
  await db.close();
});

/* ------------------------------------------------------------------------- */
/* A. Schema, idempotency, privileges                                         */
/* ------------------------------------------------------------------------- */

test('A1: #1-#26 are on disk in order and frozen #22-#25 keep their text', async () => {
  const files = listMigrations();
  assert.ok(files.length >= 26, 'at least 26 migrations must be on disk');
  assert.ok(files.indexOf(M26) > files.indexOf(M25), '#26 must sort after #25');
  for (const [name, expected] of [
    [M22, HASH_22],
    [M23, HASH_23],
    [M24, HASH_24],
    [M25, HASH_25],
  ] as const) {
    const actual = createHash('sha256')
      .update(readFileSync(join('supabase', 'migrations', name)))
      .digest('hex');
    assert.equal(actual, expected, `${name} must be unchanged`);
  }
});

test('A2: #26 applies a second time without error', async () => {
  const applied = await applyMigrations(db, { only: [M26] });
  assert.deepEqual(applied, [M26]);
});

test('A3: #26 adds exactly four functions, all SECURITY INVOKER and STABLE', async () => {
  const found = await rows<{ proname: string; prosecdef: boolean; provolatile: string; args: string }>(
    `select p.proname, p.prosecdef, p.provolatile, pg_get_function_identity_arguments(p.oid) as args
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname like 'tld_finance%'
      order by p.proname`,
  );
  assert.deepEqual(found.map((f) => f.proname), [
    'tld_finance_escrow_page',
    'tld_finance_ledger',
    'tld_finance_require_reader',
    'tld_finance_summary',
  ]);
  for (const fn of found) {
    // Only the gate is SECURITY DEFINER: `authenticated` has no USAGE on the
    // auth schema, so the caller cannot evaluate auth.uid() itself.
    const expectedDefiner = fn.proname === 'tld_finance_require_reader';
    assert.equal(fn.prosecdef, expectedDefiner, `${fn.proname} security mode`);
    assert.equal(fn.provolatile, 's', `${fn.proname} must be STABLE`);
  }
  assert.equal(found.find((f) => f.proname === 'tld_finance_escrow_page')?.args, 'p_status text, p_limit integer, p_cursor text');
});

test('A4: authenticated may execute the reads, anon and PUBLIC may not', async () => {
  const rights = await rows<{ fn: string; auth: boolean; anon: boolean }>(
    `select f, has_function_privilege('authenticated', f, 'EXECUTE') as auth,
            has_function_privilege('anon', f, 'EXECUTE') as anon
       from (values
         ('public.tld_finance_summary()'),
         ('public.tld_finance_escrow_page(text,integer,text)'),
         ('public.tld_finance_ledger(uuid)'),
         ('public.tld_finance_require_reader()')
       ) as t(f)`,
  );
  assert.equal(rights.length, 4);
  for (const row of rights) {
    assert.equal(row.auth, true, `${row.fn} must be executable by authenticated`);
    assert.equal(row.anon, false, `${row.fn} must not be executable by anon`);
  }
});

test('A5: #26 creates no table, policy, trigger or column', async () => {
  const tables = await rows<{ tablename: string }>(
    `select tablename from pg_tables where schemaname='public' and tablename like 'fin%'`,
  );
  assert.deepEqual(tables, []);
  const policies = await rows<{ policyname: string }>(
    `select policyname from pg_policies where schemaname='public' and policyname like '%finance_read%'`,
  );
  assert.deepEqual(policies, []);
  const computed = await rows<{ total: string }>(
    `select count(*)::text as total from information_schema.columns
      where table_schema='public' and column_name like '%finance_read%'`,
  );
  assert.equal(computed[0]?.total, '0');
});

/* ------------------------------------------------------------------------- */
/* B. The read gate                                                           */
/* ------------------------------------------------------------------------- */

test('B1: no authenticated user is refused with 42501', async () => {
  const outcome = await asUser(null, () => rows(`select public.tld_finance_summary()`));
  assertRejected(outcome, '42501', 'finance reads require an authenticated user');
});

test('B2: a shipper is refused with 42501', async () => {
  const outcome = await asUser(SHIPPER, () => rows(`select public.tld_finance_summary()`));
  assertRejected(outcome, '42501', 'finance read role is required');
});

test('B3: a driver is refused with 42501', async () => {
  const outcome = await asUser(DRIVER, () => rows(`select public.tld_finance_escrow_page()`));
  assertRejected(outcome, '42501', 'finance read role is required');
});

test('B4: ops_admin and dispute_arbitrator are refused, not silently empty', async () => {
  for (const userId of [OPS, ARB]) {
    const outcome = await asUser(userId, () => rows(`select public.tld_finance_summary()`));
    assertRejected(outcome, '42501', 'finance read role is required');
  }
});

test('B5: a suspended finance_admin is refused with 42501', async () => {
  const outcome = await asUser(FIN_OFF, () => rows(`select public.tld_finance_summary()`));
  assertRejected(outcome, '42501', 'finance reads require an active staff role');
});

test('B6: every read function carries the same gate', async () => {
  const anyEscrow = uuid();
  for (const call of [
    `select public.tld_finance_summary()`,
    `select public.tld_finance_escrow_page()`,
    `select public.tld_finance_ledger('${anyEscrow}')`,
  ]) {
    const outcome = await asUser(SHIPPER, () => rows(call));
    assertRejected(outcome, '42501', 'finance read role is required');
  }
});

test('B7: an active finance_admin and an active super_admin are allowed', async () => {
  for (const userId of [FIN, SUPER]) {
    const outcome = await asUser(userId, () => column(`select public.tld_finance_summary()::text`));
    assert.equal(outcome.ok, true, `summary must succeed for ${userId}`);
  }
});

/* ------------------------------------------------------------------------- */
/* C. Summary                                                                 */
/* ------------------------------------------------------------------------- */

test('C1: per-status counts and sums equal the ground truth the caller can read', async () => {
  const funded = await seedEscrow({ status: 'funded', createdAt: '2026-12-01T09:00:00Z', gross: 4_000_000 });
  const disputed = await seedEscrow({ status: 'disputed', createdAt: '2026-12-02T09:00:00Z', gross: 6_000_000 });
  void funded;
  void disputed;

  const summaryValue = await summary();
  const escrows = summaryValue['escrows'] as { total: number; byStatus: Array<Record<string, unknown>> };
  const ground = await rows<{ status: string; cnt: string; gross: string; fee: string; tax: string; net: string }>(
    `select escrow_status::text as status, count(*)::text as cnt,
            sum(gross_amount_irr)::text as gross, sum(platform_fee_irr)::text as fee,
            sum(tax_on_fee_irr)::text as tax, sum(net_driver_amount_irr)::text as net
       from public.escrows group by escrow_status order by 1`,
  );

  assert.equal(String(escrows.total), String(ground.reduce((sum, g) => sum + Number(g.cnt), 0)));
  assert.deepEqual(
    escrows.byStatus.map((s) => s['status']),
    ground.map((g) => g.status),
  );
  for (const item of escrows.byStatus) {
    const truth = ground.find((g) => g.status === item['status']);
    assert.ok(truth, `ground truth for ${String(item['status'])}`);
    assert.equal(String(item['count']), truth.cnt);
    assert.equal(String(item['grossIrr']), truth.gross);
    assert.equal(String(item['platformFeeIrr']), truth.fee);
    assert.equal(String(item['taxIrr']), truth.tax);
    assert.equal(String(item['netDriverIrr']), truth.net);
  }
});

test('C2: every amount leaves as a JSON string, never a JSON number', async () => {
  const outcome = await asUser(FIN, () =>
    rows<{ gross: string; fee: string; debit: string }>(
      `select jsonb_typeof(public.tld_finance_summary()->'escrows'->'byStatus'->0->'grossIrr') as gross,
              jsonb_typeof(public.tld_finance_summary()->'escrows'->'byStatus'->0->'platformFeeIrr') as fee,
              jsonb_typeof(public.tld_finance_summary()->'ledger'->'debitIrr') as debit`,
    ),
  );
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  const row = (outcome.value as Array<{ gross: string; fee: string; debit: string }>)[0];
  assert.equal(row?.gross, 'string');
  assert.equal(row?.fee, 'string');
  assert.equal(row?.debit, 'string');
});

test('C3: the ledger block counts transactions and entries and reports balance', async () => {
  const summaryValue = await summary();
  const ledgerBlock = summaryValue['ledger'] as Record<string, unknown>;
  const truth = await rows<{ tx: string; entries: string; debit: string; credit: string }>(
    `select (select count(*) from public.ledger_transactions)::text as tx,
            (select count(*) from public.ledger_entries)::text as entries,
            (select coalesce(sum(amount_irr) filter (where entry_type='debit'),0) from public.ledger_entries)::text as debit,
            (select coalesce(sum(amount_irr) filter (where entry_type='credit'),0) from public.ledger_entries)::text as credit`,
  );
  const row = truth[0]!;
  assert.equal(String(ledgerBlock['transactionCount']), row.tx);
  assert.equal(String(ledgerBlock['entryCount']), row.entries);
  assert.equal(String(ledgerBlock['debitIrr']), row.debit);
  assert.equal(String(ledgerBlock['creditIrr']), row.credit);
  assert.equal(ledgerBlock['balanced'], row.debit === row.credit);
});

test('C4: a released escrow moves the totals and keeps the ledger balanced', async () => {
  const before = await summary();
  const seeded = await seedEscrow({ status: 'locked_for_trip', createdAt: '2026-12-03T09:00:00Z', gross: 2_000_000, release: true });
  const afterValue = await summary();

  const beforeLedger = before['ledger'] as { transactionCount: number };
  const afterLedger = afterValue['ledger'] as { transactionCount: number; balanced: boolean };
  // A released escrow carries two transactions: the funding that locked the
  // money and the release that paid it out.
  assert.equal(Number(afterLedger.transactionCount), Number(beforeLedger.transactionCount) + 2);
  assert.equal(afterLedger.balanced, true);

  const { value } = await ledger(FIN, seeded.escrow);
  assert.equal(value?.['balanced'], true);
  // Funding debits escrow_cash and the release debits shipper_escrow_liability:
  // both movements are in this escrow, so the debit total is twice the gross.
  assert.equal(String(value?.['totalDebitIrr']), '4000000');
});

/* ------------------------------------------------------------------------- */
/* D. Escrow page                                                             */
/* ------------------------------------------------------------------------- */

test('D1: the default page is ordered by created_at DESC, id DESC', async () => {
  const result = await page(FIN, 'all', 100);
  assert.ok(result.items.length >= 3);
  for (let index = 1; index < result.items.length; index += 1) {
    const previous = result.items[index - 1]!;
    const current = result.items[index]!;
    const previousKey = `${String(previous['createdAt'])}|${String(previous['escrowId'])}`;
    const currentKey = `${String(current['createdAt'])}|${String(current['escrowId'])}`;
    assert.ok(previousKey > currentKey, `order broken at ${index}: ${previousKey} then ${currentKey}`);
  }
});

test('D2: every item carries the documented keys with text amounts', async () => {
  const result = await page(FIN, 'all', 1);
  const item = result.items[0]!;
  for (const key of [
    'escrowId', 'tripId', 'loadId', 'driverId', 'shipperId', 'status',
    'grossAmountIrr', 'platformFeeBps', 'taxBps', 'platformFeeIrr',
    'taxOnFeeIrr', 'netDriverAmountIrr', 'createdAt',
    'fundedAt', 'lockedAt', 'releasedAt', 'refundedAt', 'disputedAt', 'disputeReason',
  ]) {
    assert.ok(key in item, `missing key ${key}`);
  }
  assert.equal(typeof item['grossAmountIrr'], 'string');
  assert.equal(typeof item['platformFeeIrr'], 'string');
  assert.equal(typeof item['platformFeeBps'], 'number');
});

test('D3: the status filter narrows the page and an unknown status raises 22023', async () => {
  const disputed = await page(FIN, 'disputed', 100);
  assert.ok(disputed.items.length > 0);
  for (const item of disputed.items) {
    assert.equal(item['status'], 'disputed');
  }
  const invalid = await asUser(FIN, () => rows(`select public.tld_finance_escrow_page('refunded_in_full', 10, null)`));
  assertRejected(invalid, '22023', 'finance status filter is invalid');
});

test('D4: the limit is clamped to 1..100', async () => {
  const one = await page(FIN, 'all', 0);
  assert.equal(one.items.length, 1);
  const many = await page(FIN, 'all', 500);
  assert.ok(many.items.length <= 100);
});

test('D5: the keyset cursor walks every row exactly once', async () => {
  const all = await page(FIN, 'all', 100);
  const seen: string[] = [];
  let cursor: string | null = null;
  for (let guard = 0; guard < 20; guard += 1) {
    const chunk = await page(FIN, 'all', 2, cursor);
    for (const item of chunk.items) {
      seen.push(String(item['escrowId']));
    }
    if (chunk.nextCursor === null) break;
    cursor = chunk.nextCursor;
  }
  assert.deepEqual(seen, all.items.map((item) => String(item['escrowId'])));
  assert.equal(new Set(seen).size, seen.length);
});

test('D6: an invalid cursor is a 400, not a 500', async () => {
  for (const cursor of ['not-a-cursor', '2026-12-01T09:00:00Z|not-a-uuid', '|']) {
    const outcome = await asUser(FIN, () =>
      rows(`select public.tld_finance_escrow_page('all', 5, '${cursor}')`),
    );
    assertRejected(outcome, '22023', 'finance cursor is invalid');
  }
});

test('D7: nextCursor is null on the last page', async () => {
  const result = await page(FIN, 'all', 100);
  assert.equal(result.nextCursor, null);
});

/* ------------------------------------------------------------------------- */
/* E. Per-escrow ledger                                                       */
/* ------------------------------------------------------------------------- */

test('E1: one escrow returns its transactions, entries and totals', async () => {
  const seeded = await seedEscrow({ status: 'locked_for_trip', createdAt: '2026-12-01T12:00:00Z', gross: 3_000_000, release: true });
  const { outcome, value } = await ledger(FIN, seeded.escrow);
  assert.equal(outcome.ok, true);
  if (value === null) return;

  const escrow = value['escrow'] as Record<string, unknown>;
  assert.equal(escrow['escrowId'], seeded.escrow);
  assert.equal(escrow['status'], 'released');
  assert.equal(escrow['grossAmountIrr'], '3000000');
  assert.equal(escrow['platformFeeIrr'], '150000');

  const transactions = value['transactions'] as Array<Record<string, unknown>>;
  assert.deepEqual(transactions.map((t) => t['purpose']).sort(), ['funding', 'release']);
  assert.equal(transactions[0]?.['purpose'], 'release', 'newest transaction first');

  const entries = value['entries'] as Array<Record<string, unknown>>;
  assert.equal(entries.length, 5);
  assert.deepEqual([...new Set(entries.map((e) => e['accountCode']))].sort(), [
    'driver_payable',
    'escrow_cash',
    'platform_fee_revenue',
    'shipper_escrow_liability',
  ]);
  assert.equal(value['totalDebitIrr'], '6000000');
  assert.equal(value['totalCreditIrr'], '6000000');
  assert.equal(value['balanced'], true);
});

test('E2: an escrow with no ledger returns empty arrays and a true balance', async () => {
  const seeded = await seedEscrow({ status: 'pending', createdAt: '2026-12-01T13:00:00Z', gross: 1_000_000 });
  const { outcome, value } = await ledger(FIN, seeded.escrow);
  assert.equal(outcome.ok, true);
  assert.deepEqual(value?.['transactions'], []);
  assert.deepEqual(value?.['entries'], []);
  assert.equal(value?.['totalDebitIrr'], '0');
  assert.equal(value?.['totalCreditIrr'], '0');
  assert.equal(value?.['balanced'], true);
});

test('E3: an unknown escrow is P0002, never an empty success', async () => {
  const { outcome } = await ledger(FIN, uuid());
  assertRejected(outcome, 'P0002', 'escrow row is missing');
});

test('E4: a null escrow id is a 400 (22023)', async () => {
  const { outcome } = await ledger(FIN, null);
  assertRejected(outcome, '22023', 'finance ledger requires an escrow id');
});

test('E5: the ledger of another escrow never leaks into the answer', async () => {
  const first = await seedEscrow({ status: 'locked_for_trip', createdAt: '2026-12-01T14:00:00Z', gross: 900_000, release: true });
  const second = await seedEscrow({ status: 'pending', createdAt: '2026-12-01T15:00:00Z', gross: 700_000 });
  const { value } = await ledger(FIN, second.escrow);
  assert.deepEqual(value?.['transactions'], []);
  const { value: firstValue } = await ledger(FIN, first.escrow);
  const transactions = firstValue?.['transactions'] as Array<Record<string, unknown>>;
  assert.equal(transactions.length, 2);
  for (const transaction of transactions) {
    assert.equal(String(transaction['idempotencyKey']).endsWith(first.escrow), true);
  }
});

/* ------------------------------------------------------------------------- */
/* F. Nothing frozen moved                                                    */
/* ------------------------------------------------------------------------- */

test('F1: the escrow and ledger column sets are unchanged by #26', async () => {
  const escrowColumns = await rows<{ column_name: string }>(
    `select column_name from information_schema.columns
      where table_schema='public' and table_name='escrows' order by ordinal_position`,
  );
  assert.deepEqual(escrowColumns.map((c) => c.column_name), [
    'id', 'trip_id', 'load_id', 'driver_id', 'shipper_id', 'escrow_status', 'currency',
    'gross_amount_irr', 'platform_fee_bps', 'tax_bps', 'platform_fee_irr', 'tax_on_fee_irr',
    'net_driver_amount_irr', 'funded_at', 'locked_at', 'released_at', 'refunded_at',
    'disputed_at', 'dispute_reason', 'created_at', 'updated_at', 'metadata',
  ]);
  const ledgerColumns = await rows<{ column_name: string }>(
    `select column_name from information_schema.columns
      where table_schema='public' and table_name='ledger_entries' order by ordinal_position`,
  );
  assert.deepEqual(ledgerColumns.map((c) => c.column_name), [
    'id', 'transaction_id', 'account_code', 'entry_type', 'amount_irr', 'currency', 'created_at',
  ]);
});

test('F2: the existing finance read policies still gate the tables', async () => {
  const policies = await rows<{ policyname: string; tablename: string }>(
    `select policyname, tablename from pg_policies
      where schemaname='public' and tablename in ('ledger_transactions','ledger_entries')
      order by tablename, policyname`,
  );
  assert.deepEqual(policies.map((p) => `${p.tablename}:${p.policyname}`), [
    'ledger_entries:ledger_entries_select_finance',
    'ledger_transactions:ledger_tx_select_finance',
  ]);
});

test('F3: a finance_admin still cannot write the ledger', async () => {
  const seeded = await seedEscrow({ status: 'funded', createdAt: '2026-12-01T16:00:00Z', gross: 800_000 });
  const outcome = await asUser(
    FIN,
    () =>
      rows(`insert into public.ledger_entries (transaction_id, account_code, entry_type, amount_irr)
            values ((select id from public.ledger_transactions where escrow_id='${seeded.escrow}'), 'escrow_cash', 'debit', 1)`),
    true,
  );
  assertRejected(outcome, '42501', 'permission denied');
});
