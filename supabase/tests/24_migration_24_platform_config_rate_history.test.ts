import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { createDatabase, applyMigrations, applySqlFixture } from './helpers/pglite.js';

/**
 * Suite #24 — platform_config rate changes with an append-only history.
 *
 * Contract notes carried over from the earlier suites:
 *  - auth.uid() is read from `app.current_user_id`, so impersonation is
 *    set_config(..., false) and reset afterwards.
 *  - Every statement runs inside its own transaction: SAVEPOINT outside a
 *    transaction block is not available in PGlite, and `now()` is the
 *    transaction timestamp, so a successful write must COMMIT for updated_at to
 *    advance. A raising statement starts a transaction, rolls it back and
 *    reports its SQLSTATE.
 *  - Client checks run as the unprivileged `authenticated` role with RLS on,
 *    which is the only way a policy or a grant can actually be observed.
 *  - The concurrency token is the text rendering of updated_at, never a JS
 *    Date: a Date would truncate the microseconds and reject a valid token.
 */

const REPO_ROOT = join(import.meta.dirname, '..', '..');
const MIGRATIONS_DIR = join(REPO_ROOT, 'supabase', 'migrations');
const M24 = '20261211120000_platform_config_rate_history.sql';

const FROZEN_HASHES: Record<string, string> = {
  '20261205172551_core_extensions_enums_and_helpers.sql': '2c342aa7ce34f3703fd8cc2b1c33a125b323f87001e0dd8c92deb00b42ebb3f7',
  '20261206080455_identity_roles_kyc.sql': 'dcd7bda15742dd7d95a33efd42fda0ace899068794df696581693928a946d699',
  '20261206094818_fleet_vehicles_trailers.sql': '1a0c178e3919a251d4d735e2d66dee8381fb2f9bb43caaa0b7c05cb69891651c',
  '20261206102126_fleet_review_columns_and_guard_trigger.sql': '9b606e8e20454bb1f3abbaf5a090f0827279332266045d1c652a2f58d00c5c5b',
  '20261206122345_fleet_write_hardening.sql': 'b6b19a8b1fdc835fcf59a44ce1cca78f3e16a19b627967455a4480d892c9408e',
  '20261206162001_loads.sql': '703260ce704c9b319509bcdf494b5a07234c4c44fc43f83c2a602bb6eff9ccff',
  '20261206191503_loads_hardening.sql': 'd3e373027b183b81d736ef87fd9b157edd3b57ef76b5450fdf2f438edfdf89c4',
  '20261207002835_offers.sql': '575043bf8139e016b49ba7e52a541919e980f13d2deecb6cae1bb6cc037e0fd3',
  '20261207022705_offers_decision_hardening.sql': '37ff87b63b153ce28d6e0b60f8a18abdcd713c897f668bcb821d3b72b766c44b',
  '20261207090503_trips.sql': '5fe3598daaaf0fffe5c3a6541d9002e3ed451c8e0e11f7ebc955e255cbe32cd2',
  '20261207120000_escrow.sql': 'e60078a6b3151494606bea48c2cef3219718228df02c719833e8d02919ddcd2e',
  '20261207150000_ledger.sql': '8f9edf6f72cdfcc5dc06580d10d72547dcc93cd0301cc7ed3d7a025f7ae695b8',
  '20261208090000_cargo_matching.sql': '2c9a8920f61f9279e51a957edf82061d147c4ed02f02c9c8d63b8de1402451de',
  '20261208120000_trailer_matching.sql': 'a323998a5ad284c0d079d91acc4d109ad5c02c8f512e3c573f1ea0fd0c17949d',
  '20261208130000_shipment_docs.sql': 'd4e38fe06421ba3baf23158a482548a7e9413c8b81c06655a336f1faab4cdca8',
  '20261208140000_shipment_docs_semantic_hardening.sql': '591ac606c74d2fba0accd60cd1418d2c1bd0097d441c09ec3d5ddf6837f785cf',
  '20261208150000_electronic_confirmation_release_gate.sql': '84ffb0c8567a4d1784259962aca74bef58f338a1cf982c25e12534c2fe00eea0',
  '20261209090000_accept_offer.sql': '8fb83daa6340ae000fa7a03e9b2bc7d86e419b6d3cb4c5017c756ba1ea6389db',
  '20261209120000_offer_amount_positive.sql': 'b1d30608863bf66c7d002e0b6ffc094d1b15f97c137403518559782377ff6621',
  '20261209150000_trip_departure_document_witness.sql': 'd2f0b20a5eb52c13b87140bf21353fa1f9da98c72edc10fe835dd33b972f35c0',
  '20261210120000_delivery_weight_lock_completion.sql': 'c4f637ef028d5ce4bbbdfda0705658ab2b70424c8f3e2a5f8d5ca18512c77641',
  '20261210180000_psp_events_escrow_settlement.sql': '56bcd74f7c5d612fe8805b101576beb9ce5d3a4065a9bbe86601e54c9930557c',
  '20261211100000_staff_review_workflows.sql': '17c56a16bf9df065af721287d37196030887d2403abc40c1e77fd5c021e71d45',
};

let db: Awaited<ReturnType<typeof createDatabase>>;

let SUPER = '';
let FIN = '';
let OPS = '';
let ARB = '';
let DRIVER = '';
let SHIPPER = '';
let INACTIVE = '';
let phoneSeq = 0;

before(async () => {
  db = await createDatabase();
  await applySqlFixture(db, 'auth-stub.sql');
  await applyMigrations(db);

  SUPER = await mkUser('super_admin');
  FIN = await mkUser('finance_admin');
  OPS = await mkUser('ops_admin');
  ARB = await mkUser('dispute_arbitrator');
  DRIVER = await mkUser('driver');
  SHIPPER = await mkUser('individual_shipper');
  INACTIVE = await mkUser('finance_admin', 'suspended');

  await db.query(
    `INSERT INTO public.kyc_records (user_id, kyc_status, reviewed_at) VALUES ($1, 'approved', now())`,
    [SHIPPER],
  );
  await db.query(`INSERT INTO tld_internal.psp_webhook_secrets (secret) VALUES ($1)`, [SECRET]);
});

async function mkUser(role: string, roleStatus = 'active'): Promise<string> {
  phoneSeq += 1;
  const phone = `0912${String(phoneSeq).padStart(7, '0')}`;
  const auth = await query<{ id: string }>(`INSERT INTO auth.users (id) VALUES (gen_random_uuid()) RETURNING id`);
  const id = auth[0]!.id;
  await query(
    `INSERT INTO public.users (id, phone, role, role_status) VALUES ($1, $2, $3::public.user_role, $4::public.user_role_status)`,
    [id, phone, role, roleStatus],
  );
  return id;
}

after(async () => {
  await db.close();
});

async function query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
  const result = await db.query(sql, params);
  return (result.rows ?? []) as T[];
}

async function column(sql: string, params: unknown[] = []): Promise<string> {
  const rows = await query<Record<string, unknown>>(sql, params);
  const first = rows[0] ? Object.values(rows[0])[0] : undefined;
  return first === null || first === undefined ? '' : String(first);
}

interface Outcome {
  rows: Record<string, unknown>[];
  error: { code?: string; message?: string };
}

/** One statement, one transaction. Commits on success, rolls back and reports the SQLSTATE on failure. */
async function attempt(actor: string | null, role: string | null, sql: string, params: unknown[] = []): Promise<Outcome> {
  await db.exec('BEGIN');
  try {
    if (role !== null) await db.exec(`SET ROLE ${role}`);
    await db.query(`SELECT set_config('app.current_user_id', $1, false)`, [actor ?? '']);
    const result = await db.query(sql, params);
    await db.exec('COMMIT');
    return { rows: (result.rows ?? []) as Record<string, unknown>[], error: {} };
  } catch (caught) {
    await db.exec('ROLLBACK');
    const pgError = caught as { code?: string; message?: string };
    return { rows: [], error: { code: pgError.code, message: pgError.message } };
  } finally {
    if (role !== null) await db.exec('RESET ROLE');
    await db.query(`SELECT set_config('app.current_user_id', '', false)`);
  }
}

/** Owner-level statement, committed. Used only for fixtures. */
async function owner(sql: string, params: unknown[] = []): Promise<void> {
  await db.query(sql, params);
}

function assertRejected(outcome: Outcome, code: string, needle: string): void {
  assert.ok(outcome.error.code, `expected SQLSTATE ${code}, got success`);
  assert.equal(outcome.error.code, code, outcome.error.message);
  assert.ok(
    (outcome.error.message ?? '').includes(needle),
    `expected message to contain "${needle}", got "${outcome.error.message}"`,
  );
}

const GET = 'SELECT * FROM public.tld_platform_config_get()';
const GET_TOKEN = 'SELECT updated_at::text AS token FROM public.tld_platform_config_get()';
const SET = 'SELECT * FROM public.tld_platform_config_set($1::text::timestamptz, $2, $3, $4, $5)';

async function currentToken(): Promise<string> {
  const out = await attempt(SUPER, 'authenticated', GET_TOKEN);
  assert.ok(!out.error.code, `get failed: ${out.error.message}`);
  return String(out.rows[0]!.token);
}

async function rates(): Promise<string> {
  return column(
    `SELECT platform_fee_bps::text || '/' || tax_bps::text || '/' || carrier_share_bps::text || '/' ||
            weight_discrepancy_threshold_bps::text
       FROM public.platform_config`,
  );
}

async function historyCount(): Promise<string> {
  return column('SELECT count(*)::text FROM public.platform_config_history');
}

function setCall(token: string, fee: number | null, tax: number | null, threshold: number | null, reason: string | null) {
  return { sql: SET, params: [token, fee, tax, threshold, reason] };
}

/* ------------------------------------------------------------------------- */
/* 1-11. structure, grants and the append-only guarantees                    */
/* ------------------------------------------------------------------------- */

test('1: migrations #1-#23 are byte-identical to the frozen baseline', () => {
  for (const [file, hash] of Object.entries(FROZEN_HASHES)) {
    const actual = createHash('sha256').update(readFileSync(join(MIGRATIONS_DIR, file))).digest('hex');
    assert.equal(actual, hash, `${file} changed`);
  }
});

test('2: applying #24 a second time succeeds', async () => {
  const sql = readFileSync(join(MIGRATIONS_DIR, M24), 'utf8');
  await db.exec(sql);
  assert.equal(await column(`SELECT to_regclass('public.platform_config_history')::text`), 'platform_config_history');
});

test('3: platform_config_history has the columns, types, checks and index', async () => {
  const columns = await query<{ column_name: string; data_type: string; is_nullable: string }>(
    `SELECT column_name, data_type, is_nullable FROM information_schema.columns
      WHERE table_schema='public' AND table_name='platform_config_history' ORDER BY ordinal_position`,
  );
  assert.deepEqual(
    columns.map((c) => `${c.column_name}:${c.data_type}:${c.is_nullable}`),
    [
      'id:uuid:NO',
      'actor_id:uuid:NO',
      'reason:text:NO',
      'before_rates:jsonb:NO',
      'after_rates:jsonb:NO',
      'changed_at:timestamp with time zone:NO',
    ],
  );

  const checks = await query<{ conname: string }>(
    `SELECT conname FROM pg_constraint WHERE conrelid='public.platform_config_history'::regclass AND contype='c' ORDER BY conname`,
  );
  assert.deepEqual(checks.map((c) => c.conname), [
    'platform_config_history_after_rates_check',
    'platform_config_history_before_rates_check',
    'platform_config_history_reason_check',
  ]);

  const fk = await column(
    `SELECT confdeltype::text FROM pg_constraint WHERE conname='platform_config_history_actor_id_fkey'`,
  );
  assert.equal(fk, 'r', 'the actor reference is ON DELETE RESTRICT');

  assert.equal(
    await column(`SELECT indexname FROM pg_indexes WHERE schemaname='public' AND indexname='platform_config_history_changed_at_idx'`),
    'platform_config_history_changed_at_idx',
  );
});

test('4: history RLS is on, with exactly one SELECT policy and no write policy', async () => {
  assert.equal(
    await column(`SELECT relrowsecurity::text FROM pg_class WHERE oid='public.platform_config_history'::regclass`),
    'true',
  );
  const policies = await query<{ policyname: string; cmd: string }>(
    `SELECT policyname, cmd::text FROM pg_policies WHERE schemaname='public' AND tablename='platform_config_history' ORDER BY policyname`,
  );
  assert.deepEqual(policies.map((p) => `${p.policyname}:${p.cmd}`), ['platform_config_history_read:SELECT']);
});

test('5: #24 leaves platform_config itself untouched', async () => {
  const columns = await query<{ c: string }>(
    `SELECT column_name AS c FROM information_schema.columns
      WHERE table_schema='public' AND table_name='platform_config' ORDER BY ordinal_position`,
  );
  assert.deepEqual(columns.map((x) => x.c), [
    'id',
    'weight_discrepancy_threshold_bps',
    'platform_fee_bps',
    'tax_bps',
    'carrier_share_bps',
    'updated_at',
  ]);

  assert.equal(
    await column(`SELECT count(*)::text FROM pg_constraint cc
                    WHERE cc.conrelid='public.platform_config'::regclass AND cc.contype='c'
                      AND pg_get_constraintdef(cc.oid) LIKE '%<= 10000%'`),
    '4',
    'still exactly four basis-point bounds',
  );

  assert.equal(
    await column(`SELECT string_agg(policyname || ':' || cmd::text, ',' ORDER BY policyname)
                    FROM pg_policies WHERE schemaname='public' AND tablename='platform_config'`),
    'platform_config_read:SELECT',
  );

  assert.equal(
    await column(`SELECT count(*)::text FROM pg_trigger WHERE tgrelid='public.platform_config'::regclass AND NOT tgisinternal`),
    '0',
    'no trigger was added to the config table',
  );

  assert.equal(
    await column(`SELECT coalsec FROM (SELECT coalesce(relacl::text,'NULL') AS coalsec FROM pg_class WHERE oid='public.platform_config'::regclass) s`),
    'NULL',
    'the table ACL is still unset',
  );

  for (const priv of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
    assert.equal(
      await column(`SELECT has_table_privilege('authenticated','public.platform_config', $1)::text`, [priv]),
      'false',
      `authenticated must still hold no ${priv} on the config table`,
    );
  }
});

test('6: the current row is still 500 / 0 / 0 / 500', async () => {
  const row = await query<Record<string, unknown>>(
    `SELECT platform_fee_bps::text, tax_bps::text, carrier_share_bps::text, weight_discrepancy_threshold_bps::text
       FROM public.platform_config`,
  );
  assert.deepEqual(Object.values(row[0]!), ['500', '0', '0', '500']);
});

test('7: both RPCs are DEFINER and executable only by authenticated', async () => {
  for (const fn of ['tld_platform_config_get()', 'tld_platform_config_set(timestamptz,integer,integer,integer,text)']) {
    const row = await query<{ secdef: string; auth_exec: string; public_exec: string }>(
      `SELECT p.prosecdef::text AS secdef,
              has_function_privilege('authenticated', p.oid, 'EXECUTE')::text AS auth_exec,
              has_function_privilege('public', p.oid, 'EXECUTE')::text AS public_exec
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname='public' AND p.oid = $1::regprocedure`,
      [`public.${fn}`],
    );
    assert.equal(row[0]!.secdef, 'true', `${fn} must be SECURITY DEFINER`);
    assert.equal(row[0]!.auth_exec, 'true', `${fn} must be executable by authenticated`);
    assert.equal(row[0]!.public_exec, 'false', `${fn} must not be executable by PUBLIC`);
  }
});

test('8: UPDATE on the history raises the append-only error', async () => {
  await owner(`UPDATE public.platform_config SET platform_fee_bps = 500`);
  await owner(`INSERT INTO public.platform_config_history (actor_id, reason, before_rates, after_rates)
               VALUES ($1, 'seed for the append-only case', '{}'::jsonb, '{}'::jsonb)`, [SUPER]);
  const out = await attempt(null, null, `UPDATE public.platform_config_history SET reason = 'rewritten'`);
  assertRejected(out, '23514', 'platform config history is append-only');
  // the seeded row stays: the same trigger that refuses the UPDATE refuses the cleanup DELETE
});

test('9: DELETE on the history raises the append-only error', async () => {
  await owner(`INSERT INTO public.platform_config_history (actor_id, reason, before_rates, after_rates)
               VALUES ($1, 'deletable seed', '{}'::jsonb, '{}'::jsonb)`, [SUPER]);
  const out = await attempt(null, null, `DELETE FROM public.platform_config_history WHERE reason = 'deletable seed'`);
  assertRejected(out, '23514', 'platform config history is append-only');
});

test('10: a direct authenticated UPDATE on platform_config is still denied', async () => {
  const out = await attempt(FIN, 'authenticated', `UPDATE public.platform_config SET platform_fee_bps = 900 WHERE id`);
  assertRejected(out, '42501', 'permission denied for table platform_config');
});

test('11: a direct authenticated INSERT into the history is denied', async () => {
  const out = await attempt(
    SUPER,
    'authenticated',
    `INSERT INTO public.platform_config_history (actor_id, reason, before_rates, after_rates)
     VALUES ($1, 'direct write', '{}'::jsonb, '{}'::jsonb)`,
    [SUPER],
  );
  assertRejected(out, '42501', 'permission denied for table platform_config_history');
});

/* ------------------------------------------------------------------------- */
/* 12-18. the read path                                                     */
/* ------------------------------------------------------------------------- */

test('12: super_admin reads the rates through the RPC', async () => {
  const out = await attempt(SUPER, 'authenticated', GET);
  assert.ok(!out.error.code, out.error.message ?? '');
  const row = out.rows[0]!;
  assert.deepEqual(
    [row.weight_discrepancy_threshold_bps, row.platform_fee_bps, row.tax_bps, row.carrier_share_bps],
    [500, 500, 0, 0],
  );
});

test('13: finance_admin reads the rates through the RPC', async () => {
  const out = await attempt(FIN, 'authenticated', GET);
  assert.ok(!out.error.code, out.error.message ?? '');
  assert.equal(out.rows[0]!.platform_fee_bps, 500);
});

test('14: ops_admin is refused', async () => {
  assertRejected(await attempt(OPS, 'authenticated', GET), '42501', 'finance role is required to view platform config');
});

test('15: dispute_arbitrator is refused', async () => {
  assertRejected(await attempt(ARB, 'authenticated', GET), '42501', 'finance role is required to view platform config');
});

test('16: driver is refused', async () => {
  assertRejected(await attempt(DRIVER, 'authenticated', GET), '42501', 'finance role is required to view platform config');
});

test('17: an inactive finance_admin is refused', async () => {
  assertRejected(await attempt(INACTIVE, 'authenticated', GET), '42501', 'finance role is required to view platform config');
});

test('18: super_admin sees the history, a driver sees zero rows', async () => {
  const staff = await attempt(SUPER, 'authenticated', 'SELECT count(*)::text AS c FROM public.platform_config_history');
  assert.ok(!staff.error.code, staff.error.message ?? '');
  assert.ok(Number(staff.rows[0]!.c) >= 1, 'the trail is readable by the finance roles');

  const driver = await attempt(DRIVER, 'authenticated', 'SELECT count(*)::text AS c FROM public.platform_config_history');
  assert.ok(!driver.error.code, 'RLS filters rows, it does not raise');
  assert.equal(driver.rows[0]!.c, '0');
});

/* ------------------------------------------------------------------------- */
/* 19-22. the write path                                                    */
/* ------------------------------------------------------------------------- */

test('19: finance_admin changes the fee with the correct expected version', async () => {
  const before = await currentToken();
  const out = await attempt(FIN, 'authenticated', SET, [before, 600, 0, 500, 'raise the platform fee']);
  assert.ok(!out.error.code, out.error.message ?? '');
  assert.equal(out.rows[0]!.platform_fee_bps, 600);
  assert.notEqual(String(out.rows[0]!.updated_at), before, 'updated_at advanced');
  assert.equal(await rates(), '600/0/0/500');
});

test('20: the change writes exactly one history row with the pre-image', async () => {
  const rows = await query<Record<string, unknown>>(
    `SELECT actor_id::text, reason, before_rates, after_rates FROM public.platform_config_history
      WHERE reason = 'raise the platform fee'`,
  );
  assert.equal(rows.length, 1);
  const row = rows[0]!;
  assert.equal(row.actor_id, FIN);
  assert.equal(row.reason, 'raise the platform fee');
  assert.equal((row.before_rates as Record<string, unknown>).platform_fee_bps, 500);
  assert.equal((row.before_rates as Record<string, unknown>).tax_bps, 0);
  assert.equal((row.before_rates as Record<string, unknown>).carrier_share_bps, 0);
  assert.equal((row.before_rates as Record<string, unknown>).weight_discrepancy_threshold_bps, 500);
  assert.equal((row.after_rates as Record<string, unknown>).platform_fee_bps, 600);
  assert.deepEqual(
    Object.keys(row.before_rates as Record<string, unknown>).sort(),
    ['carrier_share_bps', 'platform_fee_bps', 'tax_bps', 'updated_at', 'weight_discrepancy_threshold_bps'],
  );
});

test('21: super_admin changes tax and threshold in one call', async () => {
  const token = await currentToken();
  const out = await attempt(SUPER, 'authenticated', SET, [token, 600, 100, 600, 'tax and tolerance together']);
  assert.ok(!out.error.code, out.error.message ?? '');
  assert.equal(await rates(), '600/100/0/600');

  const row = await query<Record<string, unknown>>(
    `SELECT before_rates, after_rates FROM public.platform_config_history WHERE reason = 'tax and tolerance together'`,
  );
  assert.equal((row[0]!.before_rates as Record<string, unknown>).tax_bps, 0);
  assert.equal((row[0]!.after_rates as Record<string, unknown>).tax_bps, 100);
  assert.equal((row[0]!.after_rates as Record<string, unknown>).weight_discrepancy_threshold_bps, 600);
});

test('22: carrier_share_bps is still 0 after every successful change', async () => {
  assert.equal(await column(`SELECT carrier_share_bps::text FROM public.platform_config`), '0');
  const changed = await column(
    `SELECT count(*)::text FROM public.platform_config_history WHERE (after_rates->>'carrier_share_bps') <> '0'`,
  );
  assert.equal(changed, '0', 'no history row ever records a non-zero carrier share');
});

/* ------------------------------------------------------------------------- */
/* 23-33. refusals                                                          */
/* ------------------------------------------------------------------------- */

test('23: ops_admin may not change rates', async () => {
  const token = await currentToken();
  assertRejected(
    await attempt(OPS, 'authenticated', SET, [token, 700, 0, 500, 'ops attempt']),
    '42501',
    'finance role is required to change platform config',
  );
});

test('24: driver may not change rates', async () => {
  const token = await currentToken();
  assertRejected(
    await attempt(DRIVER, 'authenticated', SET, [token, 700, 0, 500, 'driver attempt']),
    '42501',
    'finance role is required to change platform config',
  );
});

test('25: an inactive finance_admin may not change rates', async () => {
  const token = await currentToken();
  assertRejected(
    await attempt(INACTIVE, 'authenticated', SET, [token, 700, 0, 500, 'inactive attempt']),
    '42501',
    'finance role is required to change platform config',
  );
});

test('26: a blank reason is refused', async () => {
  const token = await currentToken();
  assertRejected(
    await attempt(FIN, 'authenticated', SET, [token, 700, 0, 500, '   ']),
    '23514',
    'platform config change reason is required',
  );
});

test('27: a 1001-character reason is refused', async () => {
  const token = await currentToken();
  assertRejected(
    await attempt(FIN, 'authenticated', SET, [token, 700, 0, 500, 'x'.repeat(1001)]),
    '23514',
    'platform config change reason is required',
  );
});

test('28: a rate of -1 and a rate of 10001 are refused as out of range', async () => {
  const token = await currentToken();
  assertRejected(
    await attempt(FIN, 'authenticated', SET, [token, -1, 0, 500, 'negative fee']),
    '23514',
    'platform config rate is out of range',
  );
  assertRejected(
    await attempt(FIN, 'authenticated', SET, [token, 10001, 0, 500, 'fee above one hundred percent']),
    '23514',
    'platform config rate is out of range',
  );
});

test('29: 2001 is above the safety ceiling, 2000 is allowed', async () => {
  const token = await currentToken();
  assertRejected(
    await attempt(FIN, 'authenticated', SET, [token, 2001, 0, 500, 'over the ceiling']),
    '23514',
    'platform config rate exceeds the safety ceiling',
  );
  const ok = await attempt(FIN, 'authenticated', SET, [token, 2000, 0, 500, 'at the ceiling']);
  assert.ok(!ok.error.code, ok.error.message ?? '');
  assert.equal(await rates(), '2000/0/0/500');
});

test('30: a null expected version is refused', async () => {
  assertRejected(
    await attempt(FIN, 'authenticated', SET, [null, 700, 0, 500, 'no token']),
    '23514',
    'platform config expected version is required',
  );
});

test('31: a stale expected version is refused', async () => {
  const token = await currentToken();
  const first = await attempt(FIN, 'authenticated', SET, [token, 1000, 0, 500, 'first of two']);
  assert.ok(!first.error.code, first.error.message ?? '');
  assertRejected(
    await attempt(FIN, 'authenticated', SET, [token, 900, 0, 500, 'replay of the same token']),
    '55000',
    'platform config was modified by another change',
  );
});

test('32: two writes with the same version — the first wins, the second is stale', async () => {
  const token = await currentToken();
  const first = await attempt(FIN, 'authenticated', SET, [token, 800, 0, 500, 'winner']);
  assert.ok(!first.error.code, first.error.message ?? '');
  const second = await attempt(SUPER, 'authenticated', SET, [token, 900, 0, 500, 'loser']);
  assertRejected(second, '55000', 'platform config was modified by another change');
  assert.equal(await rates(), '800/0/0/500');
});

test('33: a no-op change is refused', async () => {
  const token = await currentToken();
  assertRejected(
    await attempt(FIN, 'authenticated', SET, [token, 800, 0, 500, 'nothing actually changes']),
    '23514',
    'platform config change must alter at least one value',
  );
});

test('34: every refused call leaves the row and the trail untouched', async () => {
  const before = await rates();
  const beforeRows = await historyCount();
  const token = await currentToken();

  const refusals: Outcome[] = [
    await attempt(FIN, 'authenticated', SET, [token, 800, 0, 500, '']),
    await attempt(FIN, 'authenticated', SET, [token, 2001, 0, 500, 'ceiling']),
    await attempt(FIN, 'authenticated', SET, [token, 10001, 0, 500, 'range']),
    await attempt(FIN, 'authenticated', SET, [null, 700, 0, 500, 'token']),
    await attempt(OPS, 'authenticated', SET, [token, 700, 0, 500, 'role']),
    await attempt(FIN, 'authenticated', SET, ['2020-01-01 00:00:00+00', 700, 0, 500, 'stale']),
    await attempt(FIN, 'authenticated', `UPDATE public.platform_config SET platform_fee_bps = 900`),
  ];
  for (const out of refusals) assert.ok(out.error.code, 'each call in this case must fail');

  assert.equal(await rates(), before, 'the row did not move');
  assert.equal(await historyCount(), beforeRows, 'no history row was written');
});

/* ------------------------------------------------------------------------- */
/* 35. the concurrency token is opaque text, microseconds included          */
/* ------------------------------------------------------------------------- */

test('35: the version round-trips through text and fails when truncated to milliseconds', async () => {
  await owner(`UPDATE public.platform_config SET updated_at = '2026-01-01 00:00:00.123456+00'`);

  const token = await currentToken();
  assert.equal(token, '2026-01-01 00:00:00.123456+00', 'the RPC returns microseconds');

  const truncated = '2026-01-01 00:00:00.123+00';
  assertRejected(
    await attempt(FIN, 'authenticated', SET, [truncated, 700, 0, 500, 'millisecond token']),
    '55000',
    'platform config was modified by another change',
  );

  const ok = await attempt(FIN, 'authenticated', SET, [token, 700, 0, 500, 'microsecond token']);
  assert.ok(!ok.error.code, ok.error.message ?? '');
  assert.notEqual(await currentToken(), token);
});

/* ------------------------------------------------------------------------- */
/* 36. snapshot isolation after a rate change                               */
/* ------------------------------------------------------------------------- */

const SECRET = 'test-secret-0123456789abcdef0123456789abcdef';
const CONTENT_SHA = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08';
const GROSS = 5_000_000;
let plateSerial = 0;
let docSerial = 0;
let eventSerial = 0;

async function seedEscrowed(): Promise<{ trip: string; escrow: string }> {
  plateSerial += 1;
  const plate = `55ع${String(plateSerial).padStart(5, '0')}`;
  const vehicles = await query<{ id: string }>(
    `INSERT INTO public.vehicles
       (owner_id, vehicle_type, vehicle_status, plate_text, plate_normalized, plate_type,
        plate_background_color, vehicle_documents_verified, capacity_kg, body_type_code, freight_matching_enabled)
     VALUES ($1,'truck_10w','approved',$2,$3,'public','yellow',true,25000,'flatbed',true) RETURNING id`,
    [DRIVER, plate, plate.toUpperCase()],
  );
  const loads = await query<{ id: string }>(
    `INSERT INTO public.loads
       (shipper_id, load_status, cargo_title, pickup_province, pickup_city,
        delivery_province, delivery_city, weight_kg, amount_irr, posted_at)
     VALUES ($1,'posted','rate snapshot cargo','tehran','tehran','tabriz','tabriz',20000,$2,now()) RETURNING id`,
    [SHIPPER, GROSS],
  );
  const offers = await query<{ id: string }>(
    `INSERT INTO public.offers (load_id, driver_id, vehicle_id, offer_status, amount_irr)
     VALUES ($1,$2,$3,'pending',$4) RETURNING id`,
    [loads[0]!.id, DRIVER, vehicles[0]!.id, GROSS],
  );
  await db.query(`SELECT set_config('app.current_user_id', $1, false)`, [SHIPPER]);
  await db.query(`SELECT public.tld_accept_offer($1)`, [offers[0]!.id]);
  await db.query(`SELECT set_config('app.current_user_id', '', false)`);
  const trip = await column('SELECT id FROM public.trips WHERE load_id = $1', [loads[0]!.id]);
  const escrow = await column('SELECT id FROM public.escrows WHERE load_id = $1', [loads[0]!.id]);
  return { trip, escrow };
}

async function ensureDepartureDocuments(tripId: string): Promise<void> {
  for (const type of ['consignment_note', 'tare_weighbridge_ticket']) {
    docSerial += 1;
    await db.query(
      `INSERT INTO public.shipment_documents
         (trip_id, document_type, storage_key, weight_kg, recorded_by, recorded_at,
          content_sha256, mime_type, consignment_note_number, issuing_company, issue_date)
       VALUES ($1,$2,$3,$9::bigint,$4, now() - interval '3 hours',$5,'image/jpeg',$6,$7,$8::date)`,
      [
        tripId,
        type,
        `docs/${type}-${docSerial}.jpg`,
        DRIVER,
        CONTENT_SHA,
        type === 'consignment_note' ? `CN-${docSerial}` : null,
        type === 'consignment_note' ? 'snapshot carrier' : null,
        type === 'consignment_note' ? '2026-12-01' : null,
        type === 'consignment_note' ? null : 12_000,
      ],
    );
  }
}

async function ensureReleaseDocuments(tripId: string): Promise<void> {
  docSerial += 1;
  await db.query(
    `INSERT INTO public.shipment_documents
       (trip_id, document_type, storage_key, weight_kg, recorded_by, recorded_at, content_sha256, mime_type)
     VALUES ($1,'delivery_photo',$2,NULL,$3,now(),$4,'image/jpeg')`,
    [tripId, `docs/delivery-${docSerial}.jpg`, DRIVER, CONTENT_SHA],
  );
  await db.query(
    `INSERT INTO public.electronic_confirmations
       (trip_id, confirmation_type, decision, confirmed_by, challenge_id, content_hash, document_hashes)
     VALUES ($1,'delivery_confirmation','accepted',$2,gen_random_uuid(),$3,ARRAY['hash-a'])`,
    [tripId, SHIPPER, `content-delivery-${docSerial}`],
  );
}

async function setTripStatus(tripId: string, status: string): Promise<void> {
  if (status === 'en_route' || status === 'arrived' || status === 'completed') await ensureDepartureDocuments(tripId);
  if (status === 'completed') await ensureReleaseDocuments(tripId);
  const extras: Record<string, string> = {
    en_route: ', en_route_at = now()',
    arrived: ', en_route_at = now(), arrived_at = now()',
    completed: ', en_route_at = now(), arrived_at = now(), completed_at = now()',
  };
  await db.query(`UPDATE public.trips SET trip_status = $1${extras[status] ?? ''} WHERE id = $2`, [status, tripId]);
}

async function pay(escrowId: string): Promise<void> {
  eventSerial += 1;
  const body = JSON.stringify({
    event_id: `evt_${String(eventSerial).padStart(6, '0')}`,
    event_type: 'payment_received',
    escrow_id: escrowId,
    amount_irr: GROSS,
    payment_intent_id: `pi_${eventSerial}`,
  });
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac('sha256', SECRET).update(`${timestamp}.${body}`).digest('hex');
  const out = await attempt(null, null, 'SELECT public.tld_psp_event_record($1,$2,$3)', [body, signature, timestamp]);
  assert.ok(!out.error.code, `payment rejected: ${out.error.message}`);
}

test('36: a released trip settles on its own snapshot after the rates move', async () => {
  // back to the seeded rates, through the RPC and not a direct UPDATE
  const token = await currentToken();
  const reset = await attempt(FIN, 'authenticated', SET, [token, 500, 0, 500, 'back to the seeded rates']);
  assert.ok(!reset.error.code, reset.error.message ?? '');
  assert.equal(await rates(), '500/0/0/500');

  const first = await seedEscrowed();
  const snapshotA = await query<Record<string, unknown>>(
    `SELECT platform_fee_bps::text, tax_bps::text FROM public.escrows WHERE id = $1`,
    [first.escrow],
  );
  assert.deepEqual(Object.values(snapshotA[0]!), ['500', '0']);

  const tokenB = await currentToken();
  const raise = await attempt(FIN, 'authenticated', SET, [tokenB, 700, 900, 500, 'raise both rates for the second trip']);
  assert.ok(!raise.error.code, raise.error.message ?? '');
  assert.equal(await rates(), '700/900/0/500');

  const second = await seedEscrowed();
  const snapshotB = await query<Record<string, unknown>>(
    `SELECT platform_fee_bps::text, tax_bps::text FROM public.escrows WHERE id = $1`,
    [second.escrow],
  );
  assert.deepEqual(Object.values(snapshotB[0]!), ['700', '900'], 'the second trip snapshots the new rates');

  await setTripStatus(first.trip, 'en_route');
  await pay(first.escrow);
  await setTripStatus(first.trip, 'completed');
  const released = await attempt(null, null, 'SELECT public.tld_escrow_release($1)', [first.escrow]);
  assert.ok(!released.error.code, `release failed: ${released.error.message}`);

  const ledger = await query<Record<string, unknown>>(
    `SELECT e.account_code::text AS account, e.entry_type::text AS entry, e.amount_irr::text AS amount
       FROM public.ledger_entries e
       JOIN public.ledger_transactions t ON t.id = e.transaction_id
      WHERE t.escrow_id = $1 AND t.purpose = 'release'`,
    [first.escrow],
  );
  const amounts = new Map(ledger.map((row) => [`${row.account}:${row.entry}`, row.amount]));
  assert.equal(amounts.get('driver_payable:credit'), '4750000', 'gross 5000000 minus the 500 bps fee');
  assert.equal(amounts.get('platform_fee_revenue:credit'), '250000');
  assert.equal(amounts.get('shipper_escrow_liability:debit'), '5000000');
  assert.equal(amounts.has('tax_payable:credit'), false, 'tax 0 at snapshot time posts no tax line');

  const debit = ledger.filter((r) => r.entry === 'debit').reduce((sum, r) => sum + BigInt(String(r.amount)), 0n);
  const credit = ledger.filter((r) => r.entry === 'credit').reduce((sum, r) => sum + BigInt(String(r.amount)), 0n);
  assert.equal(debit, credit, 'the release transaction balances');

  const settled = await query<Record<string, unknown>>(
    `SELECT platform_fee_bps::text, tax_bps::text FROM public.escrows WHERE id = $1`,
    [first.escrow],
  );
  assert.deepEqual(Object.values(settled[0]!), ['500', '0'], 'the settled escrow kept its snapshot');
});
