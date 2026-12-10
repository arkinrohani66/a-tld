/**
 * Suite 25 — Migration #25: dispute rulings behind a bound one-time MFA
 * challenge, the direct-write guard, and the staff read RPCs.
 *
 * Applies #1-#25 from zero. Every assertion is scoped to the rows the case
 * creates; no case counts all tables, functions, policies or migrations.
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
} from './helpers/pglite.ts';

const M22 = '20261210180000_psp_events_escrow_settlement.sql';
const M23 = '20261211100000_staff_review_workflows.sql';
const M24 = '20261211120000_platform_config_rate_history.sql';
const M25 = '20261212100000_dispute_ruling_mfa_challenges.sql';

const HASH_22 = '56bcd74f7c5d612fe8805b101576beb9ce5d3a4065a9bbe86601e54c9930557c';
const HASH_23 = '17c56a16bf9df065af721287d37196030887d2403abc40c1e77fd5c021e71d45';
const HASH_24 = 'a68484542dcc1ed55ece3ef656a81026088fcb520bf32dbed2b622e85c1fbdbf';

const SHIPPER = '11111111-1111-4111-8111-111111111111';
const DRIVER = '22222222-2222-4222-8222-222222222222';
const SUPER = '33333333-3333-4333-8333-333333333333';
const OPS = '44444444-4444-4444-8444-444444444444';
const FIN = '55555555-5555-4555-8555-555555555555';
const ARB = '66666666-6666-4666-8666-666666666666';
const ARB2 = '77777777-7777-4777-8777-777777777777';
const ARB_OFF = '88888888-8888-4888-8888-888888888888';

const VEHICLE = '99999999-9999-4999-8999-999999999999';
const LOAD = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OFFER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

let db: PGlite;
let seq = 0;
const GROSS = 5_000_000;

function uuid(): string {
  seq += 1;
  const tail = seq.toString(16).padStart(12, '0');
  return `00000000-0000-4000-8000-${tail}`;
}

async function rows<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
  return queryRows<T>(db, sql, params);
}

async function column(sql: string, params: unknown[] = []): Promise<string | null> {
  const out = await rows<Record<string, unknown>>(sql, params);
  const first = out[0];
  if (!first) return null;
  return Object.values(first)[0] === null ? null : String(Object.values(first)[0]);
}

function canonicalHash(
  actor: string,
  trip: string,
  outcome: string,
  escrow: string,
  gross: number | string,
  reason: string,
): string {
  return createHash('sha256')
    .update(`${actor}|${trip}|${outcome}|${escrow}|${gross}|${reason}`)
    .digest('hex');
}

type Outcome = { ok: true; value: unknown } | { ok: false; code: string; message: string };

async function asUser(userId: string, fn: () => Promise<unknown>, commit = false): Promise<Outcome> {
  await db.exec('begin');
  await db.exec(`set local role authenticated`);
  await db.exec(`select set_config('app.current_user_id', '${userId}', true)`);
  try {
    const value = await fn();
    await db.exec(commit ? 'commit' : 'rollback');
    return { ok: true, value };
  } catch (error) {
    const err = error as { code?: string; message?: string };
    try {
      await db.exec('rollback');
    } catch {
      // the transaction may already be aborted beyond recovery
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

interface Scenario {
  trip: string;
  escrow: string;
  actor: string;
  reason: string;
  hash: string;
}

async function seedDisputed(actor = ARB, reason = 'cargo damaged in transit', dispute = true): Promise<Scenario> {
  const trip = uuid();
  const escrow = uuid();
  const load = uuid();
  const offer = uuid();
  await db.exec(`insert into public.loads (id, shipper_id, load_status, cargo_title, pickup_province, pickup_city, delivery_province, delivery_city, amount_irr, posted_at, weight_kg)
    values ('${load}','${SHIPPER}','offer_accepted','Steel coils','Tehran','Tehran','Isfahan','Isfahan',${GROSS}, now(), 20000)`);
  await db.exec(`insert into public.offers (id, load_id, driver_id, vehicle_id, offer_status, amount_irr, accepted_at)
    values ('${offer}','${load}','${DRIVER}','${VEHICLE}','accepted',${GROSS}, now())`);
  await db.exec(`insert into public.trips (id, offer_id, load_id, driver_id, trip_status, en_route_at)
    values ('${trip}','${offer}','${load}','${DRIVER}','en_route', now())`);
  await db.exec(`insert into public.escrows (id, trip_id, load_id, driver_id, shipper_id, escrow_status, gross_amount_irr, platform_fee_bps, tax_bps, platform_fee_irr, tax_on_fee_irr, net_driver_amount_irr)
    values ('${escrow}','${trip}','${load}','${DRIVER}','${SHIPPER}','pending',${GROSS},500,0,250000,0,4750000)`);
  await db.exec(`update public.escrows set escrow_status='funded', funded_at=now() where id='${escrow}'`);
  await db.exec('begin');
  await db.exec(`insert into public.ledger_transactions (escrow_id, purpose, idempotency_key)
    values ('${escrow}','funding','funding:${escrow}')`);
  const tx = await column(`select id from public.ledger_transactions where escrow_id='${escrow}'`);
  await db.exec(`insert into public.ledger_entries (transaction_id, account_code, entry_type, amount_irr)
    values ('${tx}','escrow_cash','debit',${GROSS}), ('${tx}','shipper_escrow_liability','credit',${GROSS})`);
  await db.exec('commit');
  await db.exec(`update public.escrows set escrow_status='locked_for_trip', locked_at=now() where id='${escrow}'`);
  if (dispute) {
    await db.exec(`update public.trips set trip_status='disputed', dispute_reason='${reason}', disputed_at=now() where id='${trip}'`);
    await db.exec(`update public.escrows set escrow_status='disputed', dispute_reason='${reason}', disputed_at=now() where id='${escrow}'`);
  }
  return { trip, escrow, actor, reason, hash: canonicalHash(actor, trip, 'release_approved', escrow, GROSS, reason) };
}

async function seedOpen(actor = ARB, reason = 'cargo damaged in transit'): Promise<Scenario> {
  return seedDisputed(actor, reason);
}

async function issueChallenge(sc: Scenario, userId: string, outcome = 'release_approved', hash = sc.hash): Promise<string> {
  const outcomeValue = await asUser(userId, async () => {
    return column(`select (public.tld_mfa_challenge_issue('${sc.trip}','${outcome}','${hash}',300)).id`);
  }, true);
  assert.equal(outcomeValue.ok, true, `challenge issue failed: ${outcomeValue.ok ? '' : outcomeValue.message}`);
  if (!outcomeValue.ok) throw new Error(outcomeValue.message);
  return String(outcomeValue.value);
}

async function rule(
  sc: Scenario,
  userId: string,
  outcome: string,
  challengeId: string | null,
  expected = 'disputed',
  hash = sc.hash,
  reason = sc.reason,
): Promise<Outcome> {
  const challenge = challengeId === null ? 'null' : `'${challengeId}'`;
  return asUser(
    userId,
    () =>
      rows(`select * from public.tld_dispute_rule('${sc.trip}','${outcome}','${reason}',${challenge},'${expected}','${hash}')`),
    true,
  );
}

before(async () => {
  db = await createDatabase();
  await applySqlFixture(db, 'auth-stub.sql');
  await applyMigrations(db, { through: M25 });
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
      ('${ARB2}','arb2@example.test'),
      ('${ARB_OFF}','arboff@example.test');
    insert into public.users (id, role, role_status, phone) values
      ('${SHIPPER}','individual_shipper','active','09120000001'),
      ('${DRIVER}','driver','active','09120000002'),
      ('${SUPER}','super_admin','active','09120000003'),
      ('${OPS}','ops_admin','active','09120000004'),
      ('${FIN}','finance_admin','active','09120000005'),
      ('${ARB}','dispute_arbitrator','active','09120000006'),
      ('${ARB2}','dispute_arbitrator','active','09120000007'),
      ('${ARB_OFF}','dispute_arbitrator','suspended','09120000008');
    insert into public.vehicles (id, owner_id, vehicle_type, vehicle_status, plate_text, plate_normalized, plate_type, plate_background_color, vehicle_documents_verified, capacity_kg, body_type_code, freight_matching_enabled, reviewed_by, reviewed_at)
      values ('${VEHICLE}','${DRIVER}','truck_10w','approved','44ع00001','44ع00001','public','yellow',true,25000,'flatbed',true,'${OPS}',now());
  `);
});

after(async () => {
  await db.close();
});

/* ------------------------------------------------------------------------- */
/* A. Schema and frozen integrity                                             */
/* ------------------------------------------------------------------------- */

test('A1: #1-#25 are on disk in order and the last three frozen hashes hold', async () => {
  const files = listMigrations();
  assert.ok(files.length >= 25, 'at least 25 migrations must be on disk');
  const index25 = files.indexOf(M25);
  assert.ok(index25 >= 24, '#25 must sort after #24');
  for (const [name, expected] of [
    [M22, HASH_22],
    [M23, HASH_23],
    [M24, HASH_24],
  ] as const) {
    const actual = createHash('sha256')
      .update(readFileSync(join('supabase', 'migrations', name)))
      .digest('hex');
    assert.equal(actual, expected, `${name} must be unchanged`);
  }
});

test('A2: #25 applies a second time without error', async () => {
  const applied = await applyMigrations(db, { only: [M25] });
  assert.deepEqual(applied, [M25]);
});

test('A3: mfa_challenges has the documented columns and checks', async () => {
  const cols = await rows<{ column_name: string; data_type: string; is_nullable: string }>(
    `select column_name, data_type, is_nullable from information_schema.columns
      where table_schema='public' and table_name='mfa_challenges' order by ordinal_position`,
  );
  assert.deepEqual(cols.map((c) => c.column_name), [
    'id', 'actor_id', 'trip_id', 'intended_outcome', 'content_hash', 'expires_at',
    'consumed_at', 'consumed_by_ruling_id', 'created_at',
  ]);
  const checks = await rows<{ conname: string }>(
    `select conname from pg_constraint where conrelid='public.mfa_challenges'::regclass and contype='c' order by conname`,
  );
  assert.deepEqual(checks.map((c) => c.conname), [
    'mfa_challenges_consumption_consistent',
    'mfa_challenges_content_hash_format',
    'mfa_challenges_expiry_after_creation',
    'mfa_challenges_outcome_valid',
  ]);
});

test('A4: the partial unique index and the trip index exist', async () => {
  const def = await column(
    `select indexdef from pg_indexes where schemaname='public' and tablename='mfa_challenges' and indexname='mfa_challenges_one_open_idx'`,
  );
  assert.ok(def && def.includes('UNIQUE'), 'partial unique index is unique');
  assert.ok(def && def.includes('WHERE (consumed_at IS NULL)'), 'partial unique index is partial');
  const tripIdx = await column(
    `select indexdef from pg_indexes where schemaname='public' and tablename='mfa_challenges' and indexname='mfa_challenges_trip_created_idx'`,
  );
  assert.ok(tripIdx && tripIdx.includes('(trip_id, created_at DESC)'), 'trip index is (trip_id, created_at desc)');
});

test('A5: mfa_challenges has RLS on, one SELECT policy and zero write policies', async () => {
  assert.equal(await column(`select relrowsecurity from pg_class where oid='public.mfa_challenges'::regclass`), 'true');
  const policies = await rows<{ cmd: string; policyname: string }>(
    `select cmd, policyname from pg_policies where schemaname='public' and tablename='mfa_challenges' order by policyname`,
  );
  assert.deepEqual(policies, [{ cmd: 'SELECT', policyname: 'mfa_challenges_select_staff' }]);
});

test('A6: arbitration_rulings keeps its CHECK and append-only trigger and gains the direct-write guard', async () => {
  const def = await column(`select pg_get_constraintdef(oid) from pg_constraint where conname='arbitration_rulings_release_requires_mfa'`);
  assert.ok(def && def.includes("release_approved"), 'the frozen CHECK still names release_approved');
  assert.ok(def && def.includes('mfa_verified'), 'the frozen CHECK still names mfa_verified');
  const triggers = await rows<{ tgname: string }>(
    `select tgname from pg_trigger where tgrelid='public.arbitration_rulings'::regclass and not tgisinternal order by tgname`,
  );
  assert.deepEqual(triggers.map((t) => t.tgname), [
    'tld_arbitration_ruling_guard_append_only',
    'tld_arbitration_ruling_guard_direct_write',
  ]);
  const cols = await rows<{ column_name: string }>(
    `select column_name from information_schema.columns where table_schema='public' and table_name='arbitration_rulings' order by ordinal_position`,
  );
  assert.deepEqual(cols.map((c) => c.column_name), [
    'id', 'trip_id', 'ruling', 'ruled_by', 'mfa_verified', 'reason', 'ruled_at',
  ]);
});

test('A7: the six new functions are definer, granted to authenticated and revoked from PUBLIC', async () => {
  const fns = [
    ['tld_mfa_challenge_issue', 'uuid, text, text, integer'],
    ['tld_dispute_rule', 'uuid, text, text, uuid, text, text'],
    ['tld_dispute_list', 'text, integer, timestamp with time zone'],
    ['tld_dispute_detail', 'uuid'],
    ['tld_dispute_ledger', 'uuid'],
    ['tld_dispute_rulings', 'uuid'],
  ] as const;
  for (const [name, args] of fns) {
    const sig = `public.${name}(${args})`;
    assert.equal(await column(`select prosecdef from pg_proc where oid='${sig}'::regprocedure`), 'true', `${name} is definer`);
    assert.equal(await column(`select has_function_privilege('authenticated','${sig}','EXECUTE')`), 'true', `${name} granted`);
    assert.equal(await column(`select has_function_privilege('public','${sig}','EXECUTE')`), 'false', `${name} revoked from PUBLIC`);
    assert.equal(await column(`select has_function_privilege('anon','${sig}','EXECUTE')`), 'false', `${name} not granted to anon`);
  }
});

test('A8: mfa_challenges grants SELECT only to authenticated', async () => {
  assert.equal(await column(`select has_table_privilege('authenticated','public.mfa_challenges','SELECT')`), 'true');
  for (const privilege of ['INSERT', 'UPDATE', 'DELETE']) {
    assert.equal(
      await column(`select has_table_privilege('authenticated','public.mfa_challenges','${privilege}')`),
      'false',
      `${privilege} must not be granted`,
    );
  }
  assert.equal(await column(`select has_table_privilege('anon','public.mfa_challenges','SELECT')`), 'false');
});

/* ------------------------------------------------------------------------- */
/* B. Challenge issuance                                                      */
/* ------------------------------------------------------------------------- */

test('B1: an active arbitrator issues a challenge that is unconsumed with a 300s expiry', async () => {
  const sc = await seedOpen();
  const id = await issueChallenge(sc, ARB, 'release_approved', sc.hash);
  const row = await rows<{ actor_id: string; consumed_at: string | null; ttl: number }>(
    `select actor_id, consumed_at, extract(epoch from (expires_at - created_at))::int as ttl from public.mfa_challenges where id='${id}'`,
  );
  assert.equal(row[0]!.actor_id, ARB);
  assert.equal(row[0]!.consumed_at, null);
  assert.equal(Number(row[0]!.ttl), 300);
});

test('B2: an active super_admin issues a challenge', async () => {
  const sc = await seedOpen(SUPER);
  const id = await issueChallenge(sc, SUPER);
  assert.ok(id);
});

test('B3: finance_admin, ops_admin and a driver cannot issue', async () => {
  const sc = await seedOpen();
  for (const userId of [FIN, OPS, DRIVER]) {
    const out = await asUser(userId, () =>
      rows(`select public.tld_mfa_challenge_issue('${sc.trip}','release_approved','${sc.hash}',300)`),
    );
    assertRejected(out, '42501', 'ruling authority is required to request an mfa challenge');
  }
});

test('B4: an invalid intended outcome is rejected', async () => {
  const sc = await seedOpen();
  const out = await asUser(ARB, () =>
    rows(`select public.tld_mfa_challenge_issue('${sc.trip}','kept_in_dispute','${sc.hash}',300)`),
  );
  assertRejected(out, '23514', 'mfa challenge outcome is invalid');
});

test('B5: a content hash that is not 64 hex characters is rejected', async () => {
  const sc = await seedOpen();
  const out = await asUser(ARB, () =>
    rows(`select public.tld_mfa_challenge_issue('${sc.trip}','release_approved','abc',300)`),
  );
  assertRejected(out, '23514', 'mfa challenge content hash is invalid');
});

test('B6: a ttl of 29 or 901 is out of range', async () => {
  const sc = await seedOpen();
  for (const ttl of [29, 901]) {
    const out = await asUser(ARB, () =>
      rows(`select public.tld_mfa_challenge_issue('${sc.trip}','release_approved','${sc.hash}',${ttl})`),
    );
    assertRejected(out, '23514', 'mfa challenge ttl is out of range');
  }
});

test('B7: issuing for a trip that is not disputed is rejected', async () => {
  const sc = await seedDisputed(ARB, 'cargo damaged in transit', false);
  const out = await asUser(ARB, () =>
    rows(`select public.tld_mfa_challenge_issue('${sc.trip}','release_approved','${sc.hash}',300)`),
  );
  assertRejected(out, '55000', 'trip is not in a disputed escrow state');
});

test('B8: a second open challenge with the same binding violates the partial unique index', async () => {
  const sc = await seedOpen();
  await issueChallenge(sc, ARB);
  const out = await asUser(ARB, () =>
    rows(`select public.tld_mfa_challenge_issue('${sc.trip}','release_approved','${sc.hash}',300)`),
  );
  assert.equal(out.ok, false);
  if (!out.ok) assert.equal(out.code, '23505');
});

/* ------------------------------------------------------------------------- */
/* C. Ruling happy paths                                                      */
/* ------------------------------------------------------------------------- */

test('C1: an approved ruling settles the escrow, consumes the challenge and balances the ledger', async () => {
  const sc = await seedOpen();
  const challenge = await issueChallenge(sc, ARB);
  const out = await rule(sc, ARB, 'release_approved', challenge);
  assert.equal(out.ok, true, out.ok ? '' : out.message);

  assert.equal(await column(`select escrow_status from public.escrows where id='${sc.escrow}'`), 'released');
  const ruling = await rows<{ mfa_verified: boolean; ruled_by: string; reason: string }>(
    `select mfa_verified, ruled_by, reason from public.arbitration_rulings where trip_id='${sc.trip}'`,
  );
  assert.deepEqual(ruling, [{ mfa_verified: true, ruled_by: ARB, reason: sc.reason }]);

  const consumed = await rows<{ consumed_at: string | null; consumed_by_ruling_id: string | null }>(
    `select consumed_at, consumed_by_ruling_id from public.mfa_challenges where id='${challenge}'`,
  );
  assert.ok(consumed[0]!.consumed_at);
  assert.ok(consumed[0]!.consumed_by_ruling_id);

  const ledger = await rows<{ dr: string; cr: string }>(
    `select sum(case when e.entry_type='debit' then e.amount_irr else 0 end)::text dr,
            sum(case when e.entry_type='credit' then e.amount_irr else 0 end)::text cr
       from public.ledger_entries e join public.ledger_transactions t on t.id=e.transaction_id
      where t.escrow_id='${sc.escrow}'`,
  );
  assert.equal(ledger[0]!.dr, ledger[0]!.cr);
});

test('C2: a denied ruling refunds the escrow by reversing the funding', async () => {
  const sc = await seedOpen();
  const hash = canonicalHash(ARB, sc.trip, 'release_denied', sc.escrow, GROSS, sc.reason);
  const challenge = await issueChallenge(sc, ARB, 'release_denied', hash);
  const out = await rule(sc, ARB, 'release_denied', challenge, 'disputed', hash);
  assert.equal(out.ok, true, out.ok ? '' : out.message);
  assert.equal(await column(`select escrow_status from public.escrows where id='${sc.escrow}'`), 'refunded');
  const reversal = await rows<{ purpose: string; reverses: string | null }>(
    `select purpose, reverses_transaction_id from public.ledger_transactions
      where escrow_id='${sc.escrow}' and reverses_transaction_id is not null`,
  );
  assert.equal(reversal.length, 1);
  assert.equal(reversal[0]!.purpose, 'funding');
});

test('C3: settlement uses the escrow snapshot, never the current platform_config', async () => {
  const sc = await seedOpen();
  const challenge = await issueChallenge(sc, ARB);
  await db.exec(`update public.platform_config set platform_fee_bps=700, tax_bps=900`);
  const out = await rule(sc, ARB, 'release_approved', challenge);
  assert.equal(out.ok, true, out.ok ? '' : out.message);
  const release = await rows<{ account_code: string; entry_type: string; amount_irr: string }>(
    `select e.account_code, e.entry_type, e.amount_irr::text from public.ledger_entries e
       join public.ledger_transactions t on t.id=e.transaction_id
      where t.escrow_id='${sc.escrow}' and t.purpose='release' order by e.account_code`,
  );
  release.sort((a, b) => a.account_code.localeCompare(b.account_code));
  assert.deepEqual(release, [
    { account_code: 'driver_payable', entry_type: 'credit', amount_irr: '4750000' },
    { account_code: 'platform_fee_revenue', entry_type: 'credit', amount_irr: '250000' },
    { account_code: 'shipper_escrow_liability', entry_type: 'debit', amount_irr: '5000000' },
  ]);
  await db.exec(`update public.platform_config set platform_fee_bps=500, tax_bps=0`);
});

test('C4: the canonical content hash is the documented formula', async () => {
  const sc = await seedOpen();
  const challenge = await issueChallenge(sc, ARB);
  const out = await rule(sc, ARB, 'release_approved', challenge);
  assert.equal(out.ok, true, out.ok ? '' : out.message);
  const stored = await column(`select content_hash from public.mfa_challenges where id='${challenge}'`);
  assert.equal(stored, canonicalHash(ARB, sc.trip, 'release_approved', sc.escrow, GROSS, sc.reason));
});

test('C5: the ruling reason is stored trimmed', async () => {
  const sc = await seedOpen();
  const reason = '  damage documented  ';
  const trimmed = 'damage documented';
  const hash = canonicalHash(ARB, sc.trip, 'release_approved', sc.escrow, GROSS, trimmed);
  const challenge = await issueChallenge(sc, ARB, 'release_approved', hash);
  const out = await rule(sc, ARB, 'release_approved', challenge, 'disputed', hash, reason);
  assert.equal(out.ok, true, out.ok ? '' : out.message);
  assert.equal(await column(`select reason from public.arbitration_rulings where trip_id='${sc.trip}'`), trimmed);
});

test('C6: the split label is refused with the frozen message', async () => {
  const sc = await seedOpen();
  const hash = canonicalHash(ARB, sc.trip, 'kept_in_dispute', sc.escrow, GROSS, sc.reason);
  const out = await rule(sc, ARB, 'kept_in_dispute', null, 'disputed', hash);
  assertRejected(out, '23514', 'split settlement is not supported yet');
});

test('C7: an unknown outcome is refused', async () => {
  const sc = await seedOpen();
  const out = await rule(sc, ARB, 'refund_everything', null);
  assertRejected(out, '23514', 'ruling outcome is invalid');
});

/* ------------------------------------------------------------------------- */
/* D. Ruling rejection                                                        */
/* ------------------------------------------------------------------------- */

test('D1: a settling ruling without a challenge id is refused', async () => {
  const sc = await seedOpen();
  assertRejected(await rule(sc, ARB, 'release_approved', null), '42501', 'a valid unconsumed mfa challenge is required');
});

test('D2: another arbitrator cannot consume the challenge', async () => {
  const sc = await seedOpen();
  const challenge = await issueChallenge(sc, ARB);
  const other = canonicalHash(ARB2, sc.trip, 'release_approved', sc.escrow, GROSS, sc.reason);
  const out = await rule(sc, ARB2, 'release_approved', challenge, 'disputed', other);
  assertRejected(out, '42501', 'a valid unconsumed mfa challenge is required');
});

test('D3: a challenge issued for another trip is refused', async () => {
  const sc = await seedOpen();
  const other = await seedOpen();
  const challenge = await issueChallenge(other, ARB);
  const out = await rule(sc, ARB, 'release_approved', challenge);
  assertRejected(out, '42501', 'a valid unconsumed mfa challenge is required');
});

test('D4: a challenge bound to the other outcome is refused', async () => {
  const sc = await seedOpen();
  const challenge = await issueChallenge(sc, ARB, 'release_approved');
  const denyHash = canonicalHash(ARB, sc.trip, 'release_denied', sc.escrow, GROSS, sc.reason);
  const out = await rule(sc, ARB, 'release_denied', challenge, 'disputed', denyHash);
  assertRejected(out, '42501', 'a valid unconsumed mfa challenge is required');
});

test('D5: a settled dispute consumes its challenge once and refuses a second ruling', async () => {
  const sc = await seedOpen();
  const challenge = await issueChallenge(sc, ARB);
  const first = await rule(sc, ARB, 'release_approved', challenge);
  assert.equal(first.ok, true, first.ok ? '' : first.message);
  const consumed = await column(`select consumed_at from public.mfa_challenges where id='${challenge}'`);
  assert.ok(consumed, 'the challenge must be consumed by the ruling');
  const second = await rule(sc, ARB, 'release_approved', challenge, 'released');
  assert.equal(second.ok, false);
  if (!second.ok) assert.equal(second.code, '23514');
  assert.equal(await column(`select count(*)::int from public.arbitration_rulings where trip_id='${sc.trip}'`), '1');
});

test('D6: an expired challenge is refused', async () => {
  const sc = await seedOpen();
  const challenge = uuid();
  await db.exec(`insert into public.mfa_challenges (id, actor_id, trip_id, intended_outcome, content_hash, expires_at, created_at)
    values ('${challenge}','${ARB}','${sc.trip}','release_approved','${sc.hash}', now() - interval '1 minute', now() - interval '10 minutes')`);
  const out = await rule(sc, ARB, 'release_approved', challenge);
  assertRejected(out, '23514', 'mfa challenge has expired');
});

test('D7: a content hash that does not match the server derivation is refused', async () => {
  const sc = await seedOpen();
  const challenge = await issueChallenge(sc, ARB);
  const wrong = 'a'.repeat(64);
  const out = await rule(sc, ARB, 'release_approved', challenge, 'disputed', wrong);
  assertRejected(out, '23514', 'ruling content hash mismatch');
});

test('D8: a stale expected escrow status is refused', async () => {
  const sc = await seedOpen();
  const challenge = await issueChallenge(sc, ARB);
  const out = await rule(sc, ARB, 'release_approved', challenge, 'locked_for_trip');
  assertRejected(out, '55000', 'dispute was modified by another decision');
});

test('D9: a null expected escrow status is refused', async () => {
  const sc = await seedOpen();
  const out = await asUser(ARB, () =>
    rows(`select * from public.tld_dispute_rule('${sc.trip}','release_approved','${sc.reason}',null,null,'${sc.hash}')`),
  );
  assertRejected(out, '23514', 'ruling expected escrow status is required');
});

test('D10: a blank reason and a 1001-character reason are refused', async () => {
  const sc = await seedOpen();
  const blank = await rule(sc, ARB, 'release_approved', null, 'disputed', sc.hash, '   ');
  assertRejected(blank, '23514', 'ruling reason is required');
  const long = await rule(sc, ARB, 'release_approved', null, 'disputed', sc.hash, 'x'.repeat(1001));
  assertRejected(long, '23514', 'ruling reason is required');
});

test('D11: a trip with no escrow reports the missing row', async () => {
  const sc = await seedOpen();
  const out = await asUser(ARB, () =>
    rows(`select * from public.tld_dispute_rule('${uuid()}','release_approved','${sc.reason}',null,'disputed','${sc.hash}')`),
  );
  assertRejected(out, '55000', 'escrow row is missing');
});

test('D12: an escrow that is not disputed is refused', async () => {
  const sc = await seedDisputed(ARB, 'cargo damaged in transit', false);
  const out = await rule(sc, ARB, 'release_approved', null, 'locked_for_trip');
  assertRejected(out, '23514', 'trip is not in a disputed escrow state');
});

test('D13: a second ruling on a settled escrow is refused as stale', async () => {
  const sc = await seedOpen();
  const challenge = await issueChallenge(sc, ARB);
  const first = await rule(sc, ARB, 'release_approved', challenge);
  assert.equal(first.ok, true, first.ok ? '' : first.message);
  const second = await rule(sc, ARB, 'release_approved', null, 'disputed');
  assertRejected(second, '55000', 'dispute was modified by another decision');
});

/* ------------------------------------------------------------------------- */
/* E. Authority                                                               */
/* ------------------------------------------------------------------------- */

test('E1: finance_admin cannot rule', async () => {
  const sc = await seedOpen();
  assertRejected(await rule(sc, FIN, 'release_approved', null), '42501', 'ruling authority is required');
});

test('E2: ops_admin, driver and shipper cannot rule', async () => {
  const sc = await seedOpen();
  for (const userId of [OPS, DRIVER, SHIPPER]) {
    assertRejected(await rule(sc, userId, 'release_approved', null), '42501', 'ruling authority is required');
  }
});

test('E3: a suspended arbitrator cannot rule and cannot issue', async () => {
  const sc = await seedOpen();
  assertRejected(await rule(sc, ARB_OFF, 'release_approved', null), '42501', 'ruling authority is required');
  const issue = await asUser(ARB_OFF, () =>
    rows(`select public.tld_mfa_challenge_issue('${sc.trip}','release_approved','${sc.hash}',300)`),
  );
  assertRejected(issue, '42501', 'ruling authority is required to request an mfa challenge');
});

test('E4: an unauthenticated caller cannot rule', async () => {
  const sc = await seedOpen();
  const out = await asUser('00000000-0000-4000-8000-000000000000', () =>
    rows(`select * from public.tld_dispute_rule('${sc.trip}','release_approved','${sc.reason}',null,'disputed','${sc.hash}')`),
  );
  assertRejected(out, '42501', 'ruling authority is required');
});

test('E5: an active super_admin may rule', async () => {
  const sc = await seedOpen(SUPER);
  const hash = canonicalHash(SUPER, sc.trip, 'release_approved', sc.escrow, GROSS, sc.reason);
  const challenge = await issueChallenge(sc, SUPER, 'release_approved', hash);
  const out = await rule(sc, SUPER, 'release_approved', challenge, 'disputed', hash);
  assert.equal(out.ok, true, out.ok ? '' : out.message);
  assert.equal(await column(`select ruled_by from public.arbitration_rulings where trip_id='${sc.trip}'`), SUPER);
});

test('E6: an anon caller has no EXECUTE on the ruling function', async () => {
  assert.equal(
    await column(`select has_function_privilege('anon','public.tld_dispute_rule(uuid, text, text, uuid, text, text)','EXECUTE')`),
    'false',
  );
});

/* ------------------------------------------------------------------------- */
/* F. Direct-write guard                                                      */
/* ------------------------------------------------------------------------- */

test('F1: a direct authenticated insert of a settling ruling is refused', async () => {
  const sc = await seedOpen();
  const out = await asUser(ARB, () =>
    rows(`insert into public.arbitration_rulings (trip_id, ruling, ruled_by, mfa_verified, reason)
      values ('${sc.trip}','release_approved','${ARB}',true,'bypass') returning id`),
  );
  assertRejected(out, '42501', 'ruling settlement must go through tld_dispute_rule');
  assert.equal(await column(`select count(*)::int from public.arbitration_rulings where trip_id='${sc.trip}'`), '0');
});

test('F2: a direct authenticated insert of release_denied is refused even without the MFA flag', async () => {
  const sc = await seedOpen();
  const out = await asUser(ARB, () =>
    rows(`insert into public.arbitration_rulings (trip_id, ruling, ruled_by, mfa_verified, reason)
      values ('${sc.trip}','release_denied','${ARB}',false,'bypass') returning id`),
  );
  assertRejected(out, '42501', 'ruling settlement must go through tld_dispute_rule');
});

test('F3: a direct authenticated insert of a non-settling ruling is still allowed', async () => {
  const sc = await seedOpen();
  const out = await asUser(
    ARB,
    () =>
      rows(`insert into public.arbitration_rulings (trip_id, ruling, ruled_by, mfa_verified, reason)
        values ('${sc.trip}','kept_in_dispute','${ARB}',false,'still reviewing') returning id`),
    true,
  );
  assert.equal(out.ok, true, out.ok ? '' : out.message);
  assert.equal(await column(`select count(*)::int from public.arbitration_rulings where trip_id='${sc.trip}'`), '1');
});

test('F4: the frozen append-only trigger still blocks UPDATE and DELETE', async () => {
  const sc = await seedOpen();
  await db.exec(`insert into public.arbitration_rulings (trip_id, ruling, ruled_by, mfa_verified, reason)
    values ('${sc.trip}','kept_in_dispute','${ARB}',false,'seed')`);
  for (const statement of [
    `update public.arbitration_rulings set reason='changed' where trip_id='${sc.trip}'`,
    `delete from public.arbitration_rulings where trip_id='${sc.trip}'`,
  ]) {
    let caught: { code?: string; message?: string } | null = null;
    try {
      await db.exec(statement);
    } catch (error) {
      caught = error as { code?: string; message?: string };
    }
    assert.ok(caught, 'the append-only trigger must refuse the statement');
    assert.equal(caught.code, 'P0004');
    assert.ok(String(caught.message).includes('arbitration_ruling_immutable'));
  }
  assert.equal(
    await column(`select has_table_privilege('authenticated','public.arbitration_rulings','UPDATE')`),
    'false',
    'a signed-in caller has no UPDATE grant to reach the trigger',
  );
});

/* ------------------------------------------------------------------------- */
/* G. Read RPCs                                                               */
/* ------------------------------------------------------------------------- */

test('G1: the dispute list shows an open dispute to an arbitrator and finance_admin', async () => {
  const sc = await seedOpen();
  for (const userId of [ARB, FIN, SUPER]) {
    const out = await asUser(userId, () => rows(`select public.tld_dispute_list('open', 25, null) as payload`));
    assert.equal(out.ok, true, out.ok ? '' : out.message);
    const payload = (out as { ok: true; value: Array<{ payload: { items: Array<{ tripId: string }> } }> }).value[0]!.payload;
    assert.ok(payload.items.some((item) => item.trip_id === sc.trip), `trip visible to ${userId}`);
  }
});

test('G2: the dispute list refuses ops_admin, driver and shipper', async () => {
  for (const userId of [OPS, DRIVER, SHIPPER]) {
    const out = await asUser(userId, () => rows(`select public.tld_dispute_list('open', 25, null)`));
    assertRejected(out, '42501', 'dispute read authority is required');
  }
});

test('G3: the dispute list validates its filter and limit', async () => {
  const badFilter = await asUser(ARB, () => rows(`select public.tld_dispute_list('closed', 25, null)`));
  assertRejected(badFilter, '23514', 'dispute status filter is invalid');
  const badLimit = await asUser(ARB, () => rows(`select public.tld_dispute_list('open', 101, null)`));
  assertRejected(badLimit, '23514', 'dispute list limit is out of range');
});

test('G4: the detail RPC returns the snapshot, the consignment note, the weights and the document hashes', async () => {
  const sc = await seedOpen();
  await db.exec(`insert into public.shipment_documents (trip_id, document_type, storage_key, recorded_by, content_sha256, mime_type, consignment_note_number, issuing_company, issue_date)
    values ('${sc.trip}','consignment_note','trips/${sc.trip}/note.pdf','${DRIVER}',repeat('a',64),'application/pdf','CN-123','Tehran Cargo Co',current_date)`);
  await db.exec(`update public.trips set tare_weight_kg=15000, laden_weight_kg=20000, weight_discrepancy_status='within_tolerance' where id='${sc.trip}'`);
  const out = await asUser(ARB, () => rows(`select public.tld_dispute_detail('${sc.trip}') as payload`));
  assert.equal(out.ok, true, out.ok ? '' : out.message);
  const payload = (out as { ok: true; value: Array<{ payload: Record<string, any> }> }).value[0]!.payload;
  assert.equal(payload.consignmentNoteNumber, 'CN-123');
  assert.equal(Number(payload.trip.tareWeightKg), 15000);
  assert.equal(Number(payload.trip.ladenWeightKg), 20000);
  assert.equal(Number(payload.escrow.platformFeeBps), 500);
  assert.equal(Number(payload.escrow.grossAmountIrr), 5000000);
  assert.equal(payload.documents.length, 1);
  assert.equal(payload.documents[0].contentSha256, 'a'.repeat(64));
});

test('G5: the ledger RPC returns balanced entries for a settled dispute', async () => {
  const sc = await seedOpen();
  const challenge = await issueChallenge(sc, ARB);
  assert.equal((await rule(sc, ARB, 'release_approved', challenge)).ok, true);
  const out = await asUser(FIN, () => rows(`select public.tld_dispute_ledger('${sc.trip}') as payload`));
  assert.equal(out.ok, true, out.ok ? '' : out.message);
  const payload = (out as { ok: true; value: Array<{ payload: Record<string, any> }> }).value[0]!.payload;
  assert.equal(payload.balanced, true);
  assert.equal(payload.totalDebitIrr, payload.totalCreditIrr);
  assert.ok(payload.transactions.length >= 2);
});

test('G6: the rulings RPC returns the append-only history in order', async () => {
  const sc = await seedOpen();
  await db.exec(`insert into public.arbitration_rulings (trip_id, ruling, ruled_by, mfa_verified, reason, ruled_at)
    values ('${sc.trip}','kept_in_dispute','${ARB}',false,'first', now() - interval '2 minutes')`);
  const challenge = await issueChallenge(sc, ARB);
  assert.equal((await rule(sc, ARB, 'release_approved', challenge)).ok, true);
  const out = await asUser(ARB, () => rows(`select public.tld_dispute_rulings('${sc.trip}') as payload`));
  assert.equal(out.ok, true, out.ok ? '' : out.message);
  const payload = (out as { ok: true; value: Array<{ payload: Array<{ ruling: string }> }> }).value[0]!.payload;
  assert.deepEqual(payload.map((r) => r.ruling), ['kept_in_dispute', 'release_approved']);
});

test('G7: the read RPCs refuse an unauthenticated caller', async () => {
  const sc = await seedOpen();
  const out = await asUser('00000000-0000-4000-8000-000000000000', () =>
    rows(`select public.tld_dispute_detail('${sc.trip}')`),
  );
  assertRejected(out, '42501', 'dispute read authority is required');
});

/* ------------------------------------------------------------------------- */
/* H. Challenge append-only guard                                             */
/* ------------------------------------------------------------------------- */

test('H1: an UPDATE that is not the controlled consume is refused', async () => {
  const sc = await seedOpen();
  const challenge = await issueChallenge(sc, ARB);
  let caught: { code?: string; message?: string } | null = null;
  try {
    await db.exec(`update public.mfa_challenges set expires_at = expires_at + interval '1 hour' where id='${challenge}'`);
  } catch (error) {
    caught = error as { code?: string; message?: string };
  }
  assert.ok(caught, 'the append-only guard must refuse the update');
  assert.equal(caught.code, '23514');
  assert.ok(String(caught.message).includes('mfa challenges are append-only'));
  assert.equal(
    await column(`select has_table_privilege('authenticated','public.mfa_challenges','UPDATE')`),
    'false',
    'a signed-in caller has no UPDATE grant',
  );
});

test('H2: a DELETE is refused', async () => {
  const sc = await seedOpen();
  const challenge = await issueChallenge(sc, ARB);
  let caught: { code?: string; message?: string } | null = null;
  try {
    await db.exec(`delete from public.mfa_challenges where id='${challenge}'`);
  } catch (error) {
    caught = error as { code?: string; message?: string };
  }
  assert.ok(caught, 'the append-only guard must refuse the delete');
  assert.equal(caught.code, '23514');
  assert.ok(String(caught.message).includes('mfa challenges are append-only'));
});

test('H3: the table owner sees the challenge through the staff policy only', async () => {
  const sc = await seedOpen();
  const challenge = await issueChallenge(sc, ARB);
  const visible = await asUser(ARB, () => rows(`select id from public.mfa_challenges where id='${challenge}'`));
  assert.equal(visible.ok, true, visible.ok ? '' : visible.message);
  const hidden = await asUser(DRIVER, () => rows(`select id from public.mfa_challenges where id='${challenge}'`));
  assert.equal(hidden.ok, true);
  assert.equal((hidden as { ok: true; value: unknown[] }).value.length, 0);
});
