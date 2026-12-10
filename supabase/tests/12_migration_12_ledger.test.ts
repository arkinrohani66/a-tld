/**
 * Migration #12: ledger — append-only double-entry ledger attached to escrows.
 *
 * Every behavioural result in this suite is a PGlite/WASM approximation with stub auth
 * (auth.uid() reads app.current_user_id). It is not real Supabase JWT-backed RLS and it
 * is not a check on the deployed database.
 *
 * Deferred constraints: the balance, escrow-total, reversal-mirror and header-non-empty
 * checks are CONSTRAINT TRIGGERs declared DEFERRABLE INITIALLY DEFERRED, so they fire at
 * COMMIT (or when SET CONSTRAINTS makes them immediate), never at the INSERT. A test that
 * inserts an unbalanced transaction inside BEGIN ... ROLLBACK WITHOUT SET CONSTRAINTS
 * proves nothing; C3 and Mutation D exist to make that false green visible.
 *
 * run() wraps each statement in a SAVEPOINT and rolls back to it on a raise, so a case
 * that expects 42501 or 23514 keeps its transaction usable afterwards.
 */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';

import type { PGlite } from '@electric-sql/pglite';

import {
  applyMigrations,
  applySqlFixture,
  createDatabase,
  queryRows,
} from './helpers/pglite.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = join(HERE, '..', 'migrations');

const MIGRATION_01 = '20261205172551_core_extensions_enums_and_helpers.sql';
const MIGRATION_02 = '20261206080455_identity_roles_kyc.sql';
const MIGRATION_03 = '20261206094818_fleet_vehicles_trailers.sql';
const MIGRATION_04 = '20261206102126_fleet_review_columns_and_guard_trigger.sql';
const MIGRATION_05 = '20261206122345_fleet_write_hardening.sql';
const MIGRATION_06 = '20261206162001_loads.sql';
const MIGRATION_07 = '20261206191503_loads_hardening.sql';
const MIGRATION_08 = '20261207002835_offers.sql';
const MIGRATION_09 = '20261207022705_offers_decision_hardening.sql';
const MIGRATION_10 = '20261207090503_trips.sql';
const MIGRATION_11 = '20261207120000_escrow.sql';
const MIGRATION_12 = '20261207150000_ledger.sql';

const MIGRATIONS = [
  MIGRATION_01,
  MIGRATION_02,
  MIGRATION_03,
  MIGRATION_04,
  MIGRATION_05,
  MIGRATION_06,
  MIGRATION_07,
  MIGRATION_08,
  MIGRATION_09,
  MIGRATION_10,
  MIGRATION_11,
  MIGRATION_12,
] as const;

const TEST_ROLE = 'tld_test_user';
const LEDGER_TX = 'public.ledger_transactions';
const LEDGER_ENTRIES = 'public.ledger_entries';

const LEDGER_FUNCTIONS = [
  'tld_ledger_assert_balanced',
  'tld_ledger_assert_header_nonempty',
  'tld_ledger_assert_transaction',
  'tld_ledger_escrow_snapshot',
  'tld_ledger_guard_append_only',
  'tld_ledger_guard_truncate',
  'tld_ledger_guard_write',
] as const;

/** tld_% functions before Migration #12, then the whole set after it. */
const PRE_LEDGER_FUNCTION_COUNT = 22;
const POST_LEDGER_FUNCTION_COUNT = 29;

const EXPECTED_TABLES = [
  'escrows',
  'kyc_records',
  'ledger_entries',
  'ledger_transactions',
  'loads',
  'offers',
  'trailers',
  'trips',
  'users',
  'vehicles',
] as const;

const LEDGER_TX_COLUMNS = [
  ['id', 'uuid'],
  ['escrow_id', 'uuid'],
  ['purpose', 'text'],
  ['idempotency_key', 'text'],
  ['reverses_transaction_id', 'uuid'],
  ['created_at', 'timestamptz'],
  ['metadata', 'jsonb'],
] as const;

const LEDGER_ENTRY_COLUMNS = [
  ['id', 'uuid'],
  ['transaction_id', 'uuid'],
  ['account_code', 'ledger_account_code'],
  ['entry_type', 'ledger_entry_type'],
  ['amount_irr', 'int8'],
  ['currency', 'currency'],
  ['created_at', 'timestamptz'],
] as const;

const UUID_V4_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

const DRIVER_A = '11111111-1111-4111-8111-111111111111';
const SHIPPER_OWNER = '55555555-5555-4555-8555-555555555555';
const FINANCE_ADMIN = '66666666-6666-4666-8666-666666666666';
const SUPER_ADMIN = '77777777-7777-4777-8777-777777777777';
const OPS_ADMIN = '88888888-8888-4888-8888-888888888888';
const ARBITRATOR = '99999999-9999-4999-8999-999999999999';
const FINANCE_SUSPENDED = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const BALANCE_MESSAGE = 'ledger transaction is not balanced';
const FUNDING_MESSAGE = 'funding entries must match the escrow gross';
const RELEASE_MESSAGE = 'release entries must match the escrow snapshot';
const MIRROR_MESSAGE = 'a reversal must mirror the original transaction';
const EMPTY_MESSAGE = 'a ledger transaction must have at least one entry';
const APPEND_ONLY_MESSAGE = 'ledger rows are append-only; correct with a reversal transaction';
const TRUNCATE_MESSAGE = 'ledger tables cannot be truncated';
const BACKEND_MESSAGE = 'ledger writes are backend-controlled';

interface QueryOutcome {
  affected: number;
  rows: Array<Record<string, unknown>>;
  error: { code?: string; message?: string; constraint?: string; where?: string };
}

let db: PGlite;
/** Migrations #1-#11 only, for the surface comparisons in Group A. */
let baseline: PGlite;

let runSavepoints = 0;

/**
 * Runs a statement and reports rows, rowcount and SQLSTATE instead of throwing.
 * A raise rolls back to a SAVEPOINT, so the enclosing case can keep going.
 */
async function run(sql: string, params: unknown[] = []): Promise<QueryOutcome> {
  const error: QueryOutcome['error'] = {};
  const savepoint = `tld_run_${++runSavepoints}`;
  let hasSavepoint = true;
  try {
    await db.exec(`SAVEPOINT ${savepoint}`);
  } catch {
    // Outside a transaction block there is no savepoint to take. A raising statement is
    // then the whole statement, so the case can still carry on afterwards.
    hasSavepoint = false;
  }
  try {
    const result = await db.query<Record<string, unknown>>(sql, params);
    if (hasSavepoint) await db.exec(`RELEASE SAVEPOINT ${savepoint}`);
    return { affected: result.affectedRows ?? 0, rows: result.rows ?? [], error };
  } catch (caught) {
    const pgError = caught as { code?: string; message?: string; constraint?: string; where?: string };
    error.code = pgError.code;
    error.message = pgError.message;
    error.constraint = pgError.constraint;
    error.where = pgError.where;
    if (hasSavepoint) {
      await db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`).catch(() => undefined);
      await db.exec(`RELEASE SAVEPOINT ${savepoint}`).catch(() => undefined);
    }
    return { affected: 0, rows: [], error };
  }
}

async function inTransaction(operation: () => Promise<void>): Promise<void> {
  await db.exec('BEGIN');
  try {
    await operation();
  } finally {
    await db.exec('ROLLBACK');
  }
}

async function actAs(userId: string, operation: () => Promise<void>): Promise<void> {
  await db.query(`SELECT set_config('app.current_user_id', $1, true)`, [userId]);
  await db.exec(`SET LOCAL ROLE ${TEST_ROLE}`);
  try {
    await operation();
  } finally {
    await db.exec('RESET ROLE');
  }
}

/** Returns the first row of an outcome, failing the case when the statement returned none. */
function firstRow(outcome: QueryOutcome): Record<string, unknown> {
  const row = outcome.rows[0];
  assert.ok(row, 'expected the statement to return a row');
  return row;
}

/** Returns the id of the single inserted row, failing the case when nothing came back. */
function idOf(rows: Array<{ id: string }>): string {
  const row = rows[0];
  assert.ok(row, 'expected an inserted row');
  return row.id;
}

async function column(sql: string, params: unknown[] = []): Promise<string> {
  const rows = await queryRows<Record<string, unknown>>(db, sql, params);
  const row = rows[0];
  if (!row) return '';
  const first = Object.values(row)[0];
  return first === null || first === undefined ? '' : String(first);
}

function firstMessage(outcome: QueryOutcome): string {
  return String(outcome.error.message ?? '').split('\n')[0] ?? '';
}

function assertRaise(outcome: QueryOutcome, code: string, message?: string): void {
  assert.equal(outcome.error.code, code, `expected SQLSTATE ${code}, got ${outcome.error.code}: ${firstMessage(outcome)}`);
  if (message) {
    assert.equal(firstMessage(outcome), message);
  }
}

/* ------------------------------------------------------------------------- */
/* Seeds                                                                      */
/* ------------------------------------------------------------------------- */

let plateCounter = 0;

async function insertUser(
  id: string,
  phone: string,
  role: string,
  status = 'active',
): Promise<void> {
  await db.query('INSERT INTO auth.users (id) VALUES ($1) ON CONFLICT (id) DO NOTHING', [id]);
  await db.query(
    `INSERT INTO public.users (id, phone, role, role_status)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (id) DO UPDATE SET role = EXCLUDED.role, role_status = EXCLUDED.role_status`,
    [id, phone, role, status],
  );
}

async function seedApprovedKyc(userId: string): Promise<void> {
  await db.query(
    `INSERT INTO public.kyc_records (user_id, kyc_status, reviewed_at)
     VALUES ($1, 'approved', now())
     ON CONFLICT (user_id) DO UPDATE SET kyc_status = 'approved'`,
    [userId],
  );
}

interface Chain {
  vehicleId: string;
  loadId: string;
  offerId: string;
  tripId: string;
  escrowId: string;
}

interface EscrowAmounts {
  gross: number;
  feeBps: number;
  taxBps: number;
  fee: number;
  tax: number;
  net: number;
}

const STANDARD: EscrowAmounts = { gross: 9999, feeBps: 500, taxBps: 0, fee: 499, tax: 0, net: 9500 };

/**
 * Builds a complete chain (vehicle, load, offer, trip, escrow) and drives it to the
 * requested state through the service-role path. Every call creates fresh rows, because
 * suites commit ledger rows and a committed fixture cannot be reused.
 */
async function newChain(
  state: 'pending' | 'funded' | 'locked' | 'released',
  amounts: EscrowAmounts = STANDARD,
): Promise<Chain> {
  plateCounter += 1;
  const plate = `E${String(plateCounter).padStart(7, '0')}`;

  const vehicle = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.vehicles
       (owner_id, vehicle_type, vehicle_status, plate_text, plate_normalized, plate_type, plate_background_color, vehicle_documents_verified)
     VALUES ($1, 'truck_10w', 'approved', $2, $2, 'public', 'yellow', true)
     RETURNING id`,
    [DRIVER_A, plate],
  );
  const load = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.loads
       (shipper_id, load_status, cargo_title, pickup_province, pickup_city, delivery_province, delivery_city, weight_kg, amount_irr, posted_at)
     VALUES ($1, 'posted', 'ledger fixture cargo', 'tehran', 'tehran', 'tabriz', 'tabriz', 1000, 1000000, now())
     RETURNING id`,
    [SHIPPER_OWNER],
  );
  const offer = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.offers (load_id, driver_id, vehicle_id, offer_status, amount_irr, accepted_at)
     VALUES ($1, $2, $3, 'accepted', '1000', now())
     RETURNING id`,
    [idOf(load), DRIVER_A, idOf(vehicle)],
  );
  const trip = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.trips (offer_id, load_id, driver_id, trip_status, scheduled_at)
     VALUES ($1, $2, $3, 'scheduled', now() - interval '2 hours')
     RETURNING id`,
    [idOf(offer), idOf(load), DRIVER_A],
  );

  if (state !== 'pending') {
    await db.query(
      `UPDATE public.trips SET trip_status = 'en_route', en_route_at = now() - interval '90 minutes' WHERE id = $1`,
      [idOf(trip)],
    );
  }
  if (state === 'released') {
    await db.query(
      `UPDATE public.trips SET trip_status = 'arrived', arrived_at = now() - interval '60 minutes' WHERE id = $1`,
      [idOf(trip)],
    );
    await db.query(
      `UPDATE public.trips SET trip_status = 'completed', completed_at = now() - interval '30 minutes' WHERE id = $1`,
      [idOf(trip)],
    );
  }

  const escrow = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.escrows
       (trip_id, load_id, driver_id, shipper_id, escrow_status, gross_amount_irr, platform_fee_bps, tax_bps, platform_fee_irr, tax_on_fee_irr, net_driver_amount_irr)
     VALUES ($1, $2, $3, $4, 'pending', $5, $6, $7, $8, $9, $10)
     RETURNING id`,
    [
      idOf(trip),
      idOf(load),
      DRIVER_A,
      SHIPPER_OWNER,
      amounts.gross,
      amounts.feeBps,
      amounts.taxBps,
      amounts.fee,
      amounts.tax,
      amounts.net,
    ],
  );

  if (state === 'funded' || state === 'locked' || state === 'released') {
    await db.query(`UPDATE public.escrows SET escrow_status = 'funded' WHERE id = $1`, [idOf(escrow)]);
  }
  if (state === 'locked' || state === 'released') {
    await db.query(`UPDATE public.escrows SET escrow_status = 'locked_for_trip' WHERE id = $1`, [idOf(escrow)]);
  }
  if (state === 'released') {
    await db.query(`UPDATE public.escrows SET escrow_status = 'released' WHERE id = $1`, [idOf(escrow)]);
  }

  return {
    vehicleId: idOf(vehicle),
    loadId: idOf(load),
    offerId: idOf(offer),
    tripId: idOf(trip),
    escrowId: idOf(escrow),
  };
}

interface LedgerLine {
  accountCode: string;
  entryType: 'debit' | 'credit';
  amount: number;
}

async function insertHeader(
  escrowId: string,
  purpose: 'funding' | 'release',
  key: string,
  reverses: string | null = null,
): Promise<QueryOutcome> {
  return run(
    `INSERT INTO ${LEDGER_TX} (escrow_id, purpose, idempotency_key, reverses_transaction_id)
     VALUES ($1, $2, $3, $4) RETURNING id`,
    [escrowId, purpose, key, reverses],
  );
}

async function insertLine(
  transactionId: string,
  line: LedgerLine,
  currency = 'irr',
): Promise<QueryOutcome> {
  return run(
    `INSERT INTO ${LEDGER_ENTRIES} (transaction_id, account_code, entry_type, amount_irr, currency)
     VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [transactionId, line.accountCode, line.entryType, line.amount, currency],
  );
}

/** Header plus lines inside the caller's open transaction. Returns the header id or ''. */
async function postLines(
  escrowId: string,
  purpose: 'funding' | 'release',
  key: string,
  lines: LedgerLine[],
  reverses: string | null = null,
): Promise<string> {
  const header = await insertHeader(escrowId, purpose, key, reverses);
  assert.equal(header.error.code, undefined, `header insert failed: ${firstMessage(header)}`);
  const id = String(firstRow(header).id);
  for (const line of lines) {
    const outcome = await insertLine(id, line);
    assert.equal(outcome.error.code, undefined, `line insert failed: ${firstMessage(outcome)}`);
  }
  return id;
}

function fundingLines(gross: number): LedgerLine[] {
  return [
    { accountCode: 'escrow_cash', entryType: 'debit', amount: gross },
    { accountCode: 'shipper_escrow_liability', entryType: 'credit', amount: gross },
  ];
}

function releaseLines(amounts: EscrowAmounts, options: { includeTax: boolean } = { includeTax: false }): LedgerLine[] {
  const lines: LedgerLine[] = [
    { accountCode: 'shipper_escrow_liability', entryType: 'debit', amount: amounts.gross },
    { accountCode: 'driver_payable', entryType: 'credit', amount: amounts.net },
    { accountCode: 'platform_fee_revenue', entryType: 'credit', amount: amounts.fee },
  ];
  if (options.includeTax) {
    lines.push({ accountCode: 'tax_payable', entryType: 'credit', amount: amounts.tax });
  }
  return lines;
}

/** Commits a balanced transaction and returns its header id. */
async function commitPosting(
  escrowId: string,
  purpose: 'funding' | 'release',
  key: string,
  lines: LedgerLine[],
  reverses: string | null = null,
): Promise<string> {
  let headerId = '';
  await db.exec('BEGIN');
  try {
    headerId = await postLines(escrowId, purpose, key, lines, reverses);
    await db.exec('COMMIT');
  } catch (caught) {
    await db.exec('ROLLBACK').catch(() => undefined);
    throw caught;
  }
  return headerId;
}

async function policyText(target: PGlite, table: string): Promise<string> {
  const rows = await queryRows<{ line: string }>(
    target,
    `SELECT policyname || '|' || cmd || '|' || permissive || '|' || coalesce(qual, '') || '|' || coalesce(with_check, '')
       || '|' || roles::text AS line
       FROM pg_policies WHERE schemaname = 'public' AND tablename = $1 ORDER BY policyname`,
    [table],
  );
  return rows.map((row) => row.line).join('\n');
}

async function triggerText(target: PGlite, table: string): Promise<string> {
  const rows = await queryRows<{ line: string }>(
    target,
    `SELECT pg_get_triggerdef(t.oid) AS line
       FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = $1 AND NOT t.tgisinternal
      ORDER BY t.tgname`,
    [table],
  );
  return rows.map((row) => row.line).join('\n');
}

async function indexText(target: PGlite, table: string): Promise<string> {
  const rows = await queryRows<{ line: string }>(
    target,
    `SELECT indexdef AS line FROM pg_indexes WHERE schemaname = 'public' AND tablename = $1 ORDER BY indexname`,
    [table],
  );
  return rows.map((row) => row.line).join('\n');
}

/* ------------------------------------------------------------------------- */
/* Setup                                                                      */
/* ------------------------------------------------------------------------- */

before(async () => {
  db = await createDatabase();
  await applySqlFixture(db, 'auth-stub.sql');
  const applied = await applyMigrations(db, { only: [...MIGRATIONS] });
  assert.deepEqual(applied, MIGRATIONS, 'the main database must apply Migrations #1 to #12 in order');

  await db.exec(`
    GRANT USAGE ON SCHEMA public TO ${TEST_ROLE};
    GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${TEST_ROLE};
    GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO ${TEST_ROLE};
  `);

  for (const user of [
    { id: DRIVER_A, phone: '09121110001', role: 'driver', status: 'active' },
    { id: SHIPPER_OWNER, phone: '09121110005', role: 'individual_shipper', status: 'active' },
    { id: FINANCE_ADMIN, phone: '09121110006', role: 'finance_admin', status: 'active' },
    { id: SUPER_ADMIN, phone: '09121110007', role: 'super_admin', status: 'active' },
    { id: OPS_ADMIN, phone: '09121110008', role: 'ops_admin', status: 'active' },
    { id: ARBITRATOR, phone: '09121110009', role: 'dispute_arbitrator', status: 'active' },
    { id: FINANCE_SUSPENDED, phone: '09121110010', role: 'finance_admin', status: 'suspended' },
  ]) {
    await insertUser(user.id, user.phone, user.role, user.status);
  }
  for (const id of [DRIVER_A, SHIPPER_OWNER, FINANCE_ADMIN, SUPER_ADMIN, OPS_ADMIN, ARBITRATOR, FINANCE_SUSPENDED]) {
    await seedApprovedKyc(id);
  }

  baseline = await createDatabase();
  await applySqlFixture(baseline, 'auth-stub.sql');
  const baselineApplied = await applyMigrations(baseline, {
    only: MIGRATIONS.slice(0, 11) as unknown as string[],
  });
  assert.equal(baselineApplied.length, 11, 'the baseline database must hold exactly Migrations #1 to #11');
});

after(async () => {
  await db.close();
  // The baseline instance is intentionally left open: closing a second PGlite in the same
  // Node process can abort with "Check failed: jit_page_->allocations_.erase(addr) == 1".
});

/* ------------------------------------------------------------------------- */
/* Group A — application and isolation                                        */
/* ------------------------------------------------------------------------- */

test('A1: Migration #12 applies after #1 to #11', async () => {
  assert.equal(
    await column(`SELECT count(*)::text FROM pg_tables WHERE schemaname = 'public'`),
    '10',
  );
  assert.equal(
    await column(`SELECT count(*)::text FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                   WHERE n.nspname = 'public' AND c.relkind = 'r'
                     AND c.relname IN ('ledger_transactions', 'ledger_entries')`),
    '2',
  );
  assert.equal(await column(`SELECT count(*)::text FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                              WHERE n.nspname = 'public' AND p.proname LIKE 'tld\\_%'`),
    String(POST_LEDGER_FUNCTION_COUNT));
});

test('A2: Migration #12 applies a second time without error', async () => {
  const applied = await applyMigrations(db, { only: [MIGRATION_12] });
  assert.deepEqual(applied, [MIGRATION_12], 're-applying Migration #12 must report the file');
  assert.equal(
    await column(`SELECT count(*)::text FROM pg_class WHERE relname IN ('ledger_transactions', 'ledger_entries') AND relkind = 'r'`),
    '2',
  );
  assert.equal(
    await column(`SELECT count(*)::text FROM pg_policies WHERE schemaname = 'public' AND tablename LIKE 'ledger%'`),
    '2',
  );
  assert.equal(
    await column(`SELECT count(*)::text FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname LIKE 'tld\\_%'`),
    String(POST_LEDGER_FUNCTION_COUNT),
  );
});

test('A3: the migration filename list is exactly #1 to #12', async () => {
  const available = readdirSync(MIGRATIONS_DIR).filter((name) => name.endsWith('.sql')).sort();
  assert.ok(available.length >= 12, 'this suite expects at least Migrations #1 to #12');
  assert.deepEqual(available.slice(0, 12), [...MIGRATIONS]);
});

test('A4: both ledger tables exist', async () => {
  const rows = await queryRows<{ table_name: string }>(
    db,
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name IN ('ledger_transactions', 'ledger_entries')
      ORDER BY table_name`,
  );
  assert.deepEqual(rows.map((row) => row.table_name), ['ledger_entries', 'ledger_transactions']);
});

test('A5: no dispute, wallet, payout, PSP, settlement, invoice, receipt, POD, document or location table exists', async () => {
  const rows = await queryRows<{ table_name: string }>(
    db,
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public'
        AND table_name ~ '(dispute|wallet|payout|psp|bank|settlement|invoice|receipt|pod|document|location)'
      ORDER BY table_name`,
  );
  assert.deepEqual(rows.map((row) => row.table_name), []);
});

test('A6: the public table list is exactly the ten expected tables', async () => {
  const rows = await queryRows<{ table_name: string }>(
    db,
    `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name`,
  );
  assert.deepEqual(rows.map((row) => row.table_name), [...EXPECTED_TABLES]);
});

test('A7: escrows policies, triggers and indexes are byte-identical to the #1-#11 baseline', async () => {
  assert.equal(await policyText(db, 'escrows'), await policyText(baseline, 'escrows'));
  assert.equal(await triggerText(db, 'escrows'), await triggerText(baseline, 'escrows'));
  assert.equal(await indexText(db, 'escrows'), await indexText(baseline, 'escrows'));
  const live = await column(
    `SELECT count(*)::text FROM pg_policies WHERE schemaname = 'public' AND tablename = 'escrows'`,
  );
  assert.equal(live, '3');
});

test('A8: trips, loads and offers policies are byte-identical to the #1-#11 baseline', async () => {
  for (const table of ['trips', 'loads', 'offers']) {
    assert.equal(
      await policyText(db, table),
      await policyText(baseline, table),
      `${table} policies must not change`,
    );
  }
});

test('A9: the tld_% function set grows from 22 to 29 with exactly the ledger names', async () => {
  const rows = await queryRows<{ proname: string }>(
    db,
    `SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname LIKE 'tld\\_%' ORDER BY p.proname`,
  );
  const names = rows.map((row) => row.proname);
  assert.equal(names.length, POST_LEDGER_FUNCTION_COUNT);
  for (const fn of LEDGER_FUNCTIONS) {
    assert.ok(names.includes(fn), `${fn} must exist`);
  }
  assert.equal(names.length - LEDGER_FUNCTIONS.length, PRE_LEDGER_FUNCTION_COUNT);
});

test('A10: no policy is added to any pre-existing table', async () => {
  const tables = await queryRows<{ tablename: string }>(
    db,
    `SELECT DISTINCT tablename FROM pg_policies WHERE schemaname = 'public' ORDER BY tablename`,
  );
  const ledger = new Set(['ledger_entries', 'ledger_transactions']);
  for (const table of tables.map((row) => row.tablename)) {
    if (ledger.has(table)) continue;
    assert.equal(
      await policyText(db, table),
      await policyText(baseline, table),
      `policy set of ${table} must be unchanged`,
    );
  }
  const totalNow = await column(`SELECT count(*)::text FROM pg_policies WHERE schemaname = 'public'`);
  const baselineTotal = await queryRows<{ n: string }>(
    baseline,
    `SELECT count(*)::text AS n FROM pg_policies WHERE schemaname = 'public'`,
  );
  assert.equal(Number(totalNow), Number(firstRow({ rows: baselineTotal, affected: 0, error: {} }).n) + 2);
});

/* ------------------------------------------------------------------------- */
/* Group B — structure                                                        */
/* ------------------------------------------------------------------------- */

test('B1: ledger_transactions has 7 columns in order with the expected udt_name', async () => {
  const rows = await queryRows<{ column_name: string; udt_name: string }>(
    db,
    `SELECT column_name, udt_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'ledger_transactions'
      ORDER BY ordinal_position`,
  );
  assert.deepEqual(
    rows.map((row) => [row.column_name, row.udt_name]),
    LEDGER_TX_COLUMNS.map(([name, type]) => [name, type]),
  );
});

test('B2: ledger_entries has 7 columns in order with the expected udt_name', async () => {
  const rows = await queryRows<{ column_name: string; udt_name: string }>(
    db,
    `SELECT column_name, udt_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'ledger_entries'
      ORDER BY ordinal_position`,
  );
  assert.deepEqual(
    rows.map((row) => [row.column_name, row.udt_name]),
    LEDGER_ENTRY_COLUMNS.map(([name, type]) => [name, type]),
  );
});

test('B3: every ledger foreign key is ON DELETE RESTRICT', async () => {
  const rows = await queryRows<{ conname: string; confdeltype: string; def: string }>(
    db,
    `SELECT c.conname, c.confdeltype::text, pg_get_constraintdef(c.oid) AS def
       FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = 'public' AND t.relname IN ('ledger_transactions', 'ledger_entries')
        AND c.contype = 'f' ORDER BY c.conname`,
  );
  assert.equal(rows.length, 3, 'ledger_transactions has 2 FKs, ledger_entries has 1');
  for (const row of rows) {
    assert.equal(row.confdeltype, 'r', `${row.conname} must be ON DELETE RESTRICT: ${row.def}`);
  }
  const defines = rows.map((row) => row.def).join('\n');
  assert.match(defines, /REFERENCES escrows\(id\)/u);
  assert.match(defines, /REFERENCES ledger_transactions\(id\)/u);
});

test('B4: every named CHECK constraint exists', async () => {
  const rows = await queryRows<{ conname: string }>(
    db,
    `SELECT conname FROM pg_constraint
      WHERE conrelid IN ('public.ledger_transactions'::regclass, 'public.ledger_entries'::regclass)
        AND contype = 'c' ORDER BY conname`,
  );
  const names = rows.map((row) => row.conname);
  for (const expected of [
    'ledger_tx_purpose_valid',
    'ledger_tx_metadata_object',
    'ledger_tx_no_self_reverse',
    'ledger_entry_amount_nonnegative',
    'ledger_entry_currency_irr',
  ]) {
    assert.ok(names.includes(expected), `${expected} must exist`);
  }
});

test('B5: the entry amount CHECK is >= 0 and a 0-amount line is accepted', async () => {
  const def = await column(
    `SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'ledger_entry_amount_nonnegative'`,
  );
  assert.match(def, /amount_irr >= 0/u);

  const chain = await newChain('released', { gross: 1, feeBps: 500, taxBps: 900, fee: 0, tax: 0, net: 1 });
  let zeroAccepted = false;
  await inTransaction(async () => {
    const header = await insertHeader(chain.escrowId, 'release', 'b5-zero');
    assert.equal(header.error.code, undefined);
    const id = String(firstRow(header).id);
    for (const line of releaseLines({ gross: 1, feeBps: 500, taxBps: 900, fee: 0, tax: 0, net: 1 })) {
      assert.equal((await insertLine(id, line)).error.code, undefined);
    }
    zeroAccepted = true;
  });
  assert.ok(zeroAccepted);
});

test('B6: both tables carry the expected triggers and the two deferred constraint triggers', async () => {
  const rows = await queryRows<{
    tgname: string;
    tgtype: string;
    tgdeferrable: boolean;
    tginitdeferred: boolean;
  }>(
    db,
    `SELECT t.tgname, t.tgtype::text, t.tgdeferrable, t.tginitdeferred
       FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname IN ('ledger_transactions', 'ledger_entries')
        AND NOT t.tgisinternal ORDER BY t.tgname`,
  );
  const names = rows.map((row) => row.tgname);
  for (const expected of [
    'tld_ledger_transactions_guard_write',
    'tld_ledger_transactions_assert_transaction',
    'tld_ledger_transactions_append_only',
    'tld_ledger_transactions_no_truncate',
    'tld_ledger_transactions_header_nonempty',
    'tld_ledger_entries_guard_write',
    'tld_ledger_entries_append_only',
    'tld_ledger_entries_no_truncate',
    'tld_ledger_entries_assert_balanced',
  ]) {
    assert.ok(names.includes(expected), `${expected} must exist`);
  }

  for (const name of ['tld_ledger_transactions_header_nonempty', 'tld_ledger_entries_assert_balanced']) {
    const row = rows.find((candidate) => candidate.tgname === name);
    assert.ok(row);
    assert.equal(row.tgdeferrable, true, `${name} must be DEFERRABLE`);
    assert.equal(row.tginitdeferred, true, `${name} must be INITIALLY DEFERRED`);
  }
});

test('B7: the index set includes the two partial unique indexes', async () => {
  const rows = await queryRows<{ indexname: string; indexdef: string }>(
    db,
    `SELECT indexname, indexdef FROM pg_indexes
      WHERE schemaname = 'public' AND tablename IN ('ledger_transactions', 'ledger_entries')
      ORDER BY indexname`,
  );
  const names = rows.map((row) => row.indexname);
  for (const expected of [
    'ledger_tx_escrow_id_idx',
    'ledger_tx_idempotency_key_uniq',
    'ledger_tx_one_per_purpose_uniq',
    'ledger_tx_reverses_uniq',
    'ledger_entries_transaction_id_idx',
    'ledger_entries_account_code_idx',
  ]) {
    assert.ok(names.includes(expected), `${expected} must exist`);
  }
  const onePerPurpose = rows.find((row) => row.indexname === 'ledger_tx_one_per_purpose_uniq');
  const reverses = rows.find((row) => row.indexname === 'ledger_tx_reverses_uniq');
  assert.match(onePerPurpose?.indexdef ?? '', /UNIQUE.*\(escrow_id, purpose\)/u);
  assert.match(onePerPurpose?.indexdef ?? '', /WHERE \(reverses_transaction_id IS NULL\)/u);
  assert.match(reverses?.indexdef ?? '', /UNIQUE.*\(reverses_transaction_id\)/u);
  assert.match(reverses?.indexdef ?? '', /WHERE \(reverses_transaction_id IS NOT NULL\)/u);
});

test('B8: every ledger function is SECURITY DEFINER, pins search_path and is not executable by PUBLIC', async () => {
  const rows = await queryRows<{
    proname: string;
    prosecdef: boolean;
    proconfig: string[] | null;
    public_execute: boolean;
  }>(
    db,
    `SELECT p.proname, p.prosecdef, p.proconfig,
            has_function_privilege('public', p.oid, 'EXECUTE') AS public_execute
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname LIKE 'tld\\_ledger\\_%'
      ORDER BY p.proname`,
  );
  assert.equal(rows.length, LEDGER_FUNCTIONS.length);
  for (const row of rows) {
    assert.equal(row.prosecdef, true, `${row.proname} must be SECURITY DEFINER`);
    assert.ok(
      (row.proconfig ?? []).some((entry) => entry === 'search_path=public'),
      `${row.proname} must pin search_path=public, got ${JSON.stringify(row.proconfig)}`,
    );
    assert.equal(row.public_execute, false, `${row.proname} must not be executable by PUBLIC`);
  }
});

test('B9: no ledger column is numeric, decimal, real, double precision or money', async () => {
  const rows = await queryRows<{ table_name: string; column_name: string; data_type: string }>(
    db,
    `SELECT table_name, column_name, data_type FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name IN ('ledger_transactions', 'ledger_entries')
        AND data_type IN ('numeric', 'decimal', 'real', 'double precision', 'money')`,
  );
  assert.deepEqual(rows, []);
});

test('B10: RLS is enabled on both ledger tables', async () => {
  const rows = await queryRows<{ relname: string; relrowsecurity: boolean }>(
    db,
    `SELECT relname, relrowsecurity FROM pg_class
      WHERE relname IN ('ledger_transactions', 'ledger_entries') ORDER BY relname`,
  );
  assert.deepEqual(rows.map((row) => [row.relname, row.relrowsecurity]), [
    ['ledger_entries', true],
    ['ledger_transactions', true],
  ]);
});

test('B11: RLS is enabled without FORCE and both values match public.escrows', async () => {
  const rows = await queryRows<{
    relname: string;
    relrowsecurity: boolean;
    relforcerowsecurity: boolean;
  }>(
    db,
    `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
      WHERE relname IN ('ledger_transactions', 'ledger_entries', 'escrows') ORDER BY relname`,
  );
  // Raw values, printed so the report can quote them.
  console.log(
    'B11 pg_class: ' +
      rows.map((row) => `${row.relname} relrowsecurity=${row.relrowsecurity} relforcerowsecurity=${row.relforcerowsecurity}`).join(' | '),
  );
  const escrows = rows.find((row) => row.relname === 'escrows');
  assert.ok(escrows);
  for (const name of ['ledger_entries', 'ledger_transactions']) {
    const row = rows.find((candidate) => candidate.relname === name);
    assert.ok(row);
    assert.equal(row.relrowsecurity, true, `${name} must have RLS enabled`);
    assert.equal(row.relforcerowsecurity, false, `${name} must not FORCE RLS`);
    assert.equal(row.relrowsecurity, escrows.relrowsecurity);
    assert.equal(row.relforcerowsecurity, escrows.relforcerowsecurity);
  }
});

test('B12: deleting an escrow that owns a ledger transaction raises 23001', async () => {
  const chain = await newChain('funded');
  await commitPosting(chain.escrowId, 'funding', 'b12-funding', fundingLines(STANDARD.gross));

  const deleted = await run('DELETE FROM public.escrows WHERE id = $1', [chain.escrowId]);
  assertRaise(deleted, '23001');
  assert.equal(deleted.error.constraint, 'ledger_transactions_escrow_id_fkey');

  const surviving = await queryRows<{ id: string }>(db, 'SELECT id FROM public.escrows WHERE id = $1', [
    chain.escrowId,
  ]);
  assert.equal(surviving.length, 1, 'the escrow must survive the blocked delete');
});

/* ------------------------------------------------------------------------- */
/* Group C — balance (deferred enforcement)                                   */
/* ------------------------------------------------------------------------- */

test('C1: a balanced funding is accepted', async () => {
  const chain = await newChain('funded');
  const headerId = await commitPosting(chain.escrowId, 'funding', 'c1-funding', fundingLines(STANDARD.gross));
  const lines = await queryRows<{ entry_type: string; amount_irr: string }>(
    db,
    `SELECT entry_type, amount_irr::text FROM ${LEDGER_ENTRIES} WHERE transaction_id = $1 ORDER BY entry_type`,
    [headerId],
  );
  assert.equal(lines.length, 2);
  assert.equal(
    Number(lines.find((line) => line.entry_type === 'debit')?.amount_irr),
    Number(lines.find((line) => line.entry_type === 'credit')?.amount_irr),
  );
});

test('C2: an unbalanced pair raises 23514 when the deferred constraint is made immediate', async () => {
  const chain = await newChain('released');
  await db.exec('BEGIN');
  await postLines(chain.escrowId, 'release', 'c2-unbalanced', [
    { accountCode: 'shipper_escrow_liability', entryType: 'debit', amount: 1000 },
    { accountCode: 'driver_payable', entryType: 'credit', amount: 900 },
  ]);
  const immediate = await run('SET CONSTRAINTS ALL IMMEDIATE');
  await db.exec('ROLLBACK');
  assertRaise(immediate, '23514', BALANCE_MESSAGE);
});

test('C3: an unbalanced pair inside BEGIN ... ROLLBACK without SET CONSTRAINTS raises nothing (the false green)', async () => {
  const chain = await newChain('released');
  await db.exec('BEGIN');
  await postLines(chain.escrowId, 'release', 'c3-false-green', [
    { accountCode: 'shipper_escrow_liability', entryType: 'debit', amount: 1000 },
    { accountCode: 'driver_payable', entryType: 'credit', amount: 900 },
  ]);
  const insertOutcome = await run(
    `INSERT INTO ${LEDGER_ENTRIES} (transaction_id, account_code, entry_type, amount_irr)
     SELECT id, 'tax_payable', 'credit', 1 FROM ${LEDGER_TX} WHERE idempotency_key = 'c3-false-green'`,
  );
  await db.exec('ROLLBACK');
  assert.equal(insertOutcome.error.code, undefined, 'the INSERT itself must not raise');
  assert.equal(
    await column(`SELECT count(*)::text FROM ${LEDGER_TX} WHERE idempotency_key = 'c3-false-green'`),
    '0',
    'the rollback leaves nothing behind, which is why this shape proves nothing',
  );
});

test('C4: a balanced three-line release (tax omitted) is accepted', async () => {
  const chain = await newChain('released');
  const headerId = await commitPosting(chain.escrowId, 'release', 'c4-release', releaseLines(STANDARD));
  assert.equal(
    await column(`SELECT count(*)::text FROM ${LEDGER_ENTRIES} WHERE transaction_id = $1`, [headerId]),
    '3',
  );
});

test('C5: a balanced four-line release 1000000 @ 500/900 is accepted', async () => {
  const amounts: EscrowAmounts = { gross: 1000000, feeBps: 500, taxBps: 900, fee: 50000, tax: 4500, net: 945500 };
  const chain = await newChain('released', amounts);
  const headerId = await commitPosting(
    chain.escrowId,
    'release',
    'c5-release',
    releaseLines(amounts, { includeTax: true }),
  );
  const sums = await queryRows<{ account_code: string; total: string }>(
    db,
    `SELECT account_code::text, sum(amount_irr)::text AS total FROM ${LEDGER_ENTRIES}
      WHERE transaction_id = $1 AND entry_type = 'credit' GROUP BY account_code ORDER BY account_code`,
    [headerId],
  );
  assert.deepEqual(sums.map((row) => [row.account_code, row.total]), [
    ['driver_payable', '945500'],
    ['platform_fee_revenue', '50000'],
    ['tax_payable', '4500'],
  ]);
});

test('C6: a zero-fee release accepts a 0-amount platform_fee_revenue line', async () => {
  const amounts: EscrowAmounts = { gross: 1, feeBps: 500, taxBps: 900, fee: 0, tax: 0, net: 1 };
  const chain = await newChain('released', amounts);
  const headerId = await commitPosting(chain.escrowId, 'release', 'c6-zero', releaseLines(amounts));
  assert.equal(
    await column(
      `SELECT count(*)::text FROM ${LEDGER_ENTRIES}
        WHERE transaction_id = $1 AND account_code = 'platform_fee_revenue' AND amount_irr = 0`,
      [headerId],
    ),
    '1',
  );
});

test('C7: a header with no entries raises 23514 from the non-empty trigger', async () => {
  const chain = await newChain('funded');
  await db.exec('BEGIN');
  const header = await insertHeader(chain.escrowId, 'funding', 'c7-empty');
  assert.equal(header.error.code, undefined, 'the header insert itself is accepted');
  const immediate = await run('SET CONSTRAINTS ALL IMMEDIATE');
  await db.exec('ROLLBACK');
  assertRaise(immediate, '23514', EMPTY_MESSAGE);
});

test('C8: entries cannot be deleted before commit, so an orphan header cannot be produced that way', async () => {
  const chain = await newChain('funded');
  const headerId = await commitPosting(chain.escrowId, 'funding', 'c8-orphan', fundingLines(STANDARD.gross));

  await db.exec('BEGIN');
  const deleted = await run(`DELETE FROM ${LEDGER_ENTRIES} WHERE transaction_id = $1`, [headerId]);
  await db.exec('ROLLBACK');
  assertRaise(deleted, '42501', APPEND_ONLY_MESSAGE);
  assert.equal(
    await column(`SELECT count(*)::text FROM ${LEDGER_ENTRIES} WHERE transaction_id = $1`, [headerId]),
    '2',
    'both lines survive the blocked delete',
  );
});

test('C9: a line appended to a committed transaction is caught by the balance trigger', async () => {
  const chain = await newChain('funded');
  const headerId = await commitPosting(chain.escrowId, 'funding', 'c9-late', fundingLines(STANDARD.gross));

  await db.exec('BEGIN');
  const appended = await run(
    `INSERT INTO ${LEDGER_ENTRIES} (transaction_id, account_code, entry_type, amount_irr)
     VALUES ($1, 'escrow_cash', 'debit', 7)`,
    [headerId],
  );
  assert.equal(appended.error.code, undefined, 'the append alone is accepted: the check is deferred');
  const immediate = await run('SET CONSTRAINTS ALL IMMEDIATE');
  await db.exec('ROLLBACK');

  assertRaise(immediate, '23514', BALANCE_MESSAGE);
  assert.match(String(immediate.error.where ?? ''), /tld_ledger_assert_balanced/u);
  assert.notEqual(firstMessage(immediate), EMPTY_MESSAGE, 'the raiser is the balance trigger, not the non-empty trigger');
});

/* ------------------------------------------------------------------------- */
/* Group D — escrow coupling                                                  */
/* ------------------------------------------------------------------------- */

test('D1: a funding whose total differs from the escrow gross raises 23514', async () => {
  const chain = await newChain('funded');
  await db.exec('BEGIN');
  await postLines(chain.escrowId, 'funding', 'd1-total', fundingLines(9998));
  const immediate = await run('SET CONSTRAINTS ALL IMMEDIATE');
  await db.exec('ROLLBACK');
  assertRaise(immediate, '23514', FUNDING_MESSAGE);
});

test('D2: a funding posted while the escrow has no funded_at raises 23514', async () => {
  const chain = await newChain('pending');
  await db.exec('BEGIN');
  await postLines(chain.escrowId, 'funding', 'd2-unfunded', fundingLines(STANDARD.gross));
  const immediate = await run('SET CONSTRAINTS ALL IMMEDIATE');
  await db.exec('ROLLBACK');
  assertRaise(immediate, '23514', FUNDING_MESSAGE);
});

test('D3: a balanced release whose driver_payable differs from the net raises the snapshot error', async () => {
  const chain = await newChain('released');
  await db.exec('BEGIN');
  // 9499 + 499 + 1 = 9999, so the transaction balances; only the split is wrong.
  await postLines(chain.escrowId, 'release', 'd3-driver', [
    { accountCode: 'shipper_escrow_liability', entryType: 'debit', amount: 9999 },
    { accountCode: 'driver_payable', entryType: 'credit', amount: 9499 },
    { accountCode: 'platform_fee_revenue', entryType: 'credit', amount: 499 },
    { accountCode: 'tax_payable', entryType: 'credit', amount: 1 },
  ]);
  const immediate = await run('SET CONSTRAINTS ALL IMMEDIATE');
  await db.exec('ROLLBACK');
  assertRaise(immediate, '23514', RELEASE_MESSAGE);
});

test('D3b: an unbalanced release raises the balance error, which is evaluated before the snapshot (measured order)', async () => {
  const chain = await newChain('released');
  await db.exec('BEGIN');
  await postLines(chain.escrowId, 'release', 'd3b-unbalanced', [
    { accountCode: 'shipper_escrow_liability', entryType: 'debit', amount: 9999 },
    { accountCode: 'driver_payable', entryType: 'credit', amount: 9499 },
    { accountCode: 'platform_fee_revenue', entryType: 'credit', amount: 499 },
  ]);
  const immediate = await run('SET CONSTRAINTS ALL IMMEDIATE');
  await db.exec('ROLLBACK');
  assertRaise(immediate, '23514', BALANCE_MESSAGE);
});

test('D4: a balanced release whose platform_fee_revenue differs from the fee raises the snapshot error', async () => {
  const chain = await newChain('released');
  await db.exec('BEGIN');
  await postLines(chain.escrowId, 'release', 'd4-fee', [
    { accountCode: 'shipper_escrow_liability', entryType: 'debit', amount: 9999 },
    { accountCode: 'driver_payable', entryType: 'credit', amount: 9500 },
    { accountCode: 'platform_fee_revenue', entryType: 'credit', amount: 498 },
    { accountCode: 'tax_payable', entryType: 'credit', amount: 1 },
  ]);
  const immediate = await run('SET CONSTRAINTS ALL IMMEDIATE');
  await db.exec('ROLLBACK');
  assertRaise(immediate, '23514', RELEASE_MESSAGE);
});

test('D5: a release posted while the escrow is not released raises 23514', async () => {
  const chain = await newChain('locked');
  await db.exec('BEGIN');
  await postLines(chain.escrowId, 'release', 'd5-not-released', releaseLines(STANDARD));
  const immediate = await run('SET CONSTRAINTS ALL IMMEDIATE');
  await db.exec('ROLLBACK');
  assertRaise(immediate, '23514', RELEASE_MESSAGE);
});

test('D6: a transaction on an unknown escrow raises 23503 from the foreign key', async () => {
  const outcome = await insertHeader('00000000-0000-4000-8000-000000000000', 'funding', 'd6-unknown');
  assertRaise(outcome, '23503');
  assert.equal(outcome.error.constraint, 'ledger_transactions_escrow_id_fkey');
  assert.match(firstMessage(outcome), /foreign key constraint/u);
});

test('D7: posting the ledger before the escrow UPDATE succeeds when the final state matches (order-independence)', async () => {
  const chain = await newChain('funded');
  await db.exec('BEGIN');
  await postLines(chain.escrowId, 'release', 'd7-order', releaseLines(STANDARD));
  const moved = await run(`UPDATE public.escrows SET escrow_status = 'locked_for_trip' WHERE id = $1`, [chain.escrowId]);
  assert.equal(moved.error.code, undefined);
  const completed = await run(
    `UPDATE public.trips SET trip_status = 'arrived', arrived_at = now() WHERE id = $1`,
    [chain.tripId],
  );
  assert.equal(completed.error.code, undefined);
  const completedTrip = await run(
    `UPDATE public.trips SET trip_status = 'completed', completed_at = now() WHERE id = $1`,
    [chain.tripId],
  );
  assert.equal(completedTrip.error.code, undefined);
  const released = await run(`UPDATE public.escrows SET escrow_status = 'released' WHERE id = $1`, [chain.escrowId]);
  assert.equal(released.error.code, undefined);
  const immediate = await run('SET CONSTRAINTS ALL IMMEDIATE');
  await db.exec('ROLLBACK');
  assert.equal(immediate.error.code, undefined, `the deferred check sees the final state: ${firstMessage(immediate)}`);
});

test('D7b: the same ledger posting fails when the escrow UPDATE is left out', async () => {
  const chain = await newChain('funded');
  await db.exec('BEGIN');
  await postLines(chain.escrowId, 'release', 'd7b-no-update', releaseLines(STANDARD));
  const immediate = await run('SET CONSTRAINTS ALL IMMEDIATE');
  await db.exec('ROLLBACK');
  assertRaise(immediate, '23514', RELEASE_MESSAGE);
});

test('D8: two fundings for one escrow raise 23505 on ledger_tx_one_per_purpose_uniq', async () => {
  const chain = await newChain('funded');
  await commitPosting(chain.escrowId, 'funding', 'd8-first', fundingLines(STANDARD.gross));
  const second = await insertHeader(chain.escrowId, 'funding', 'd8-second');
  assertRaise(second, '23505');
  assert.equal(second.error.constraint, 'ledger_tx_one_per_purpose_uniq');
});

test('D9: two releases for one escrow raise 23505 on ledger_tx_one_per_purpose_uniq', async () => {
  const chain = await newChain('released');
  await commitPosting(chain.escrowId, 'release', 'd9-first', releaseLines(STANDARD));
  const second = await insertHeader(chain.escrowId, 'release', 'd9-second');
  assertRaise(second, '23505');
  assert.equal(second.error.constraint, 'ledger_tx_one_per_purpose_uniq');
});

test('D10: a duplicate idempotency_key raises 23505 on ledger_tx_idempotency_key_uniq', async () => {
  const chain = await newChain('funded');
  await commitPosting(chain.escrowId, 'funding', 'd10-key', fundingLines(STANDARD.gross));
  const other = await newChain('released');
  const duplicate = await insertHeader(other.escrowId, 'release', 'd10-key');
  assertRaise(duplicate, '23505');
  assert.equal(duplicate.error.constraint, 'ledger_tx_idempotency_key_uniq');
});

/* ------------------------------------------------------------------------- */
/* Group E — append-only and reversal                                         */
/* ------------------------------------------------------------------------- */

test('E1/E2/E3: service-role UPDATE and DELETE on both tables raise 42501', async () => {
  const chain = await newChain('funded');
  const headerId = await commitPosting(chain.escrowId, 'funding', 'e1-append', fundingLines(STANDARD.gross));

  const updateEntry = await run(`UPDATE ${LEDGER_ENTRIES} SET amount_irr = 5 WHERE transaction_id = $1`, [headerId]);
  assertRaise(updateEntry, '42501', APPEND_ONLY_MESSAGE);
  const deleteEntry = await run(`DELETE FROM ${LEDGER_ENTRIES} WHERE transaction_id = $1`, [headerId]);
  assertRaise(deleteEntry, '42501', APPEND_ONLY_MESSAGE);
  const updateHeader = await run(`UPDATE ${LEDGER_TX} SET purpose = 'release' WHERE id = $1`, [headerId]);
  assertRaise(updateHeader, '42501', APPEND_ONLY_MESSAGE);
  const deleteHeader = await run(`DELETE FROM ${LEDGER_TX} WHERE id = $1`, [headerId]);
  assertRaise(deleteHeader, '42501', APPEND_ONLY_MESSAGE);
});

test('E4: the same UPDATE and DELETE as a JWT role raise 42501', async () => {
  const chain = await newChain('funded');
  const headerId = await commitPosting(chain.escrowId, 'funding', 'e4-jwt', fundingLines(STANDARD.gross));

  await db.exec('BEGIN');
  await actAs(FINANCE_ADMIN, async () => {
    const updateEntry = await run(`UPDATE ${LEDGER_ENTRIES} SET amount_irr = 5 WHERE transaction_id = $1`, [headerId]);
    assertRaise(updateEntry, '42501');
    const deleteHeader = await run(`DELETE FROM ${LEDGER_TX} WHERE id = $1`, [headerId]);
    assertRaise(deleteHeader, '42501');
  });
  await db.exec('ROLLBACK');
});

test('E5/E6: TRUNCATE is blocked on both tables', async () => {
  const truncateEntries = await run(`TRUNCATE ${LEDGER_ENTRIES}`);
  assertRaise(truncateEntries, '42501', TRUNCATE_MESSAGE);

  // The header is referenced by ledger_entries, so PostgreSQL refuses a bare TRUNCATE with
  // 0A000 before the statement trigger runs. Either way the table cannot be emptied.
  const bareHeader = await run(`TRUNCATE ${LEDGER_TX}`);
  assertRaise(bareHeader, '0A000');
  const cascadedHeader = await run(`TRUNCATE ${LEDGER_TX} CASCADE`);
  assertRaise(cascadedHeader, '42501', TRUNCATE_MESSAGE);
});

test('E7: a mirrored reversal of a funding is accepted and balances', async () => {
  const chain = await newChain('funded');
  const originalId = await commitPosting(chain.escrowId, 'funding', 'e7-original', fundingLines(STANDARD.gross));
  const reversalId = await commitPosting(
    chain.escrowId,
    'funding',
    'e7-reversal',
    [
      { accountCode: 'escrow_cash', entryType: 'credit', amount: STANDARD.gross },
      { accountCode: 'shipper_escrow_liability', entryType: 'debit', amount: STANDARD.gross },
    ],
    originalId,
  );

  const net = await column(
    `SELECT (coalesce(sum(CASE WHEN entry_type = 'debit' THEN amount_irr ELSE -amount_irr END), 0))::text
       FROM ${LEDGER_ENTRIES} WHERE transaction_id IN ($1, $2)`,
    [originalId, reversalId],
  );
  assert.equal(net, '0', 'the funding and its reversal net to zero');
});

test('E8: a reversal whose entries do not mirror the original raises 23514', async () => {
  const chain = await newChain('funded');
  const originalId = await commitPosting(chain.escrowId, 'funding', 'e8-original', fundingLines(STANDARD.gross));

  await db.exec('BEGIN');
  await postLines(
    chain.escrowId,
    'funding',
    'e8-reversal',
    [
      { accountCode: 'escrow_cash', entryType: 'credit', amount: 9998 },
      { accountCode: 'shipper_escrow_liability', entryType: 'debit', amount: 9998 },
    ],
    originalId,
  );
  const immediate = await run('SET CONSTRAINTS ALL IMMEDIATE');
  await db.exec('ROLLBACK');
  assertRaise(immediate, '23514', MIRROR_MESSAGE);
});

test('E9: a second reversal of the same transaction raises 23505 on ledger_tx_reverses_uniq', async () => {
  const chain = await newChain('funded');
  const originalId = await commitPosting(chain.escrowId, 'funding', 'e9-original', fundingLines(STANDARD.gross));
  await commitPosting(
    chain.escrowId,
    'funding',
    'e9-first-reversal',
    [
      { accountCode: 'escrow_cash', entryType: 'credit', amount: STANDARD.gross },
      { accountCode: 'shipper_escrow_liability', entryType: 'debit', amount: STANDARD.gross },
    ],
    originalId,
  );

  const second = await insertHeader(chain.escrowId, 'funding', 'e9-second-reversal', originalId);
  assertRaise(second, '23505');
  assert.equal(second.error.constraint, 'ledger_tx_reverses_uniq');
});

test('E10: a reversal of a reversal raises 42501 from tld_ledger_assert_transaction', async () => {
  const chain = await newChain('funded');
  const originalId = await commitPosting(chain.escrowId, 'funding', 'e10-original', fundingLines(STANDARD.gross));
  const reversalId = await commitPosting(
    chain.escrowId,
    'funding',
    'e10-reversal',
    [
      { accountCode: 'escrow_cash', entryType: 'credit', amount: STANDARD.gross },
      { accountCode: 'shipper_escrow_liability', entryType: 'debit', amount: STANDARD.gross },
    ],
    originalId,
  );

  const outcome = await insertHeader(chain.escrowId, 'funding', 'e10-chain', reversalId);
  assertRaise(outcome, '42501');
  assert.equal(firstMessage(outcome), 'cannot reverse a reversal');
});

test('E11: a reversal targeting a different escrow raises 42501', async () => {
  const chain = await newChain('funded');
  const originalId = await commitPosting(chain.escrowId, 'funding', 'e11-original', fundingLines(STANDARD.gross));
  const other = await newChain('funded');

  const outcome = await insertHeader(other.escrowId, 'funding', 'e11-other-escrow', originalId);
  assertRaise(outcome, '42501');
  assert.equal(firstMessage(outcome), 'a reversal must target the same escrow');
});

/* ------------------------------------------------------------------------- */
/* Group F — actor permissions                                                */
/* ------------------------------------------------------------------------- */

test('F1: a JWT insert into ledger_transactions raises 42501, from the privilege layer and from the trigger', async () => {
  const chain = await newChain('funded');

  await db.exec('BEGIN');
  await actAs(FINANCE_ADMIN, async () => {
    const denied = await run(
      `INSERT INTO ${LEDGER_TX} (escrow_id, purpose, idempotency_key) VALUES ($1, 'funding', 'f1-jwt')`,
      [chain.escrowId],
    );
    assertRaise(denied, '42501');
    assert.match(firstMessage(denied), /permission denied/u, 'the first line of defence is the missing INSERT grant');
  });
  await db.exec('ROLLBACK');

  await db.exec('BEGIN');
  await run(`GRANT INSERT ON ${LEDGER_TX} TO ${TEST_ROLE}`);
  await actAs(FINANCE_ADMIN, async () => {
    const denied = await run(
      `INSERT INTO ${LEDGER_TX} (escrow_id, purpose, idempotency_key) VALUES ($1, 'funding', 'f1-jwt-granted')`,
      [chain.escrowId],
    );
    assertRaise(denied, '42501', BACKEND_MESSAGE);
  });
  await db.exec('ROLLBACK');
});

test('F2: a JWT insert into ledger_entries raises 42501 even when the grant is present', async () => {
  const chain = await newChain('funded');
  const headerId = await commitPosting(chain.escrowId, 'funding', 'f2-header', fundingLines(STANDARD.gross));

  await db.exec('BEGIN');
  await actAs(FINANCE_ADMIN, async () => {
    const denied = await run(
      `INSERT INTO ${LEDGER_ENTRIES} (transaction_id, account_code, entry_type, amount_irr)
       VALUES ($1, 'escrow_cash', 'debit', 1)`,
      [headerId],
    );
    assertRaise(denied, '42501');
  });
  await db.exec('ROLLBACK');

  await db.exec('BEGIN');
  await run(`GRANT INSERT ON ${LEDGER_ENTRIES} TO ${TEST_ROLE}`);
  await actAs(FINANCE_ADMIN, async () => {
    const denied = await run(
      `INSERT INTO ${LEDGER_ENTRIES} (transaction_id, account_code, entry_type, amount_irr)
       VALUES ($1, 'escrow_cash', 'debit', 1)`,
      [headerId],
    );
    assertRaise(denied, '42501', BACKEND_MESSAGE);
  });
  await db.exec('ROLLBACK');
});

test('F3: a service-role balanced transaction is accepted', async () => {
  const chain = await newChain('funded');
  const headerId = await commitPosting(chain.escrowId, 'funding', 'f3-service', fundingLines(STANDARD.gross));
  assert.equal(
    await column(`SELECT count(*)::text FROM ${LEDGER_ENTRIES} WHERE transaction_id = $1`, [headerId]),
    '2',
  );
});

test('F4: authenticated holds SELECT but not INSERT, UPDATE or DELETE on both tables', async () => {
  const rows = await queryRows<{
    target: string;
    sel: boolean;
    ins: boolean;
    upd: boolean;
    del: boolean;
  }>(
    db,
    `SELECT 'ledger_transactions' AS target,
            has_table_privilege('authenticated', 'public.ledger_transactions', 'SELECT') AS sel,
            has_table_privilege('authenticated', 'public.ledger_transactions', 'INSERT') AS ins,
            has_table_privilege('authenticated', 'public.ledger_transactions', 'UPDATE') AS upd,
            has_table_privilege('authenticated', 'public.ledger_transactions', 'DELETE') AS del
     UNION ALL
     SELECT 'ledger_entries',
            has_table_privilege('authenticated', 'public.ledger_entries', 'SELECT'),
            has_table_privilege('authenticated', 'public.ledger_entries', 'INSERT'),
            has_table_privilege('authenticated', 'public.ledger_entries', 'UPDATE'),
            has_table_privilege('authenticated', 'public.ledger_entries', 'DELETE')`,
  );
  for (const row of rows) {
    assert.equal(row.sel, true, `${row.target}: authenticated must have SELECT`);
    assert.equal(row.ins, false, `${row.target}: authenticated must not have INSERT`);
    assert.equal(row.upd, false, `${row.target}: authenticated must not have UPDATE`);
    assert.equal(row.del, false, `${row.target}: authenticated must not have DELETE`);
  }
});

test('F5: PUBLIC holds no privilege on either ledger table', async () => {
  const rows = await queryRows<{ table_name: string; public_grants: string }>(
    db,
    `SELECT c.relname AS table_name,
            coalesce((
              SELECT count(*)::text FROM aclexplode(c.relacl) AS acl WHERE acl.grantee = 0
            ), '0') AS public_grants
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname IN ('ledger_transactions', 'ledger_entries')
      ORDER BY c.relname`,
  );
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(Number(row.public_grants), 0, `${row.table_name}: PUBLIC must hold nothing`);
  }
});

/* ------------------------------------------------------------------------- */
/* Group G — visibility                                                       */
/* ------------------------------------------------------------------------- */
// G1-G7 read the row that G0 commits; ledger rows are append-only so the residue is intentional; the group must run in file order.

async function ledgerRowCountAs(userId: string): Promise<number> {
  let count = -1;
  await db.exec('BEGIN');
  await actAs(userId, async () => {
    count = Number(await column(`SELECT count(*)::text FROM ${LEDGER_TX}`));
  });
  await db.exec('ROLLBACK');
  return count;
}

test('G0: a committed ledger transaction exists to read', async () => {
  const chain = await newChain('funded');
  await commitPosting(chain.escrowId, 'funding', 'g0-visible', fundingLines(STANDARD.gross));
  const total = await column(`SELECT count(*)::text FROM ${LEDGER_TX} WHERE idempotency_key = 'g0-visible'`);
  assert.equal(total, '1');
});

test('G1: an active FINANCE_ADMIN sees ledger rows', async () => {
  assert.ok((await ledgerRowCountAs(FINANCE_ADMIN)) > 0);
});

test('G2: an active SUPER_ADMIN sees ledger rows', async () => {
  assert.ok((await ledgerRowCountAs(SUPER_ADMIN)) > 0);
});

test('G3: an OPS_ADMIN sees no ledger rows', async () => {
  assert.equal(await ledgerRowCountAs(OPS_ADMIN), 0);
});

test('G4: a DISPUTE_ARBITRATOR sees no ledger rows', async () => {
  assert.equal(await ledgerRowCountAs(ARBITRATOR), 0);
});

test('G5: the driver sees no ledger rows', async () => {
  assert.equal(await ledgerRowCountAs(DRIVER_A), 0);
});

test('G6: the shipper sees no ledger rows', async () => {
  assert.equal(await ledgerRowCountAs(SHIPPER_OWNER), 0);
});

test('G7: a suspended finance_admin sees no ledger rows', async () => {
  assert.equal(await ledgerRowCountAs(FINANCE_SUSPENDED), 0);
});

test('G8: selecting ledger, escrows, trips, offers and loads as every role never raises 42P17', async () => {
  const readers = [FINANCE_ADMIN, SUPER_ADMIN, OPS_ADMIN, ARBITRATOR, DRIVER_A, SHIPPER_OWNER, FINANCE_SUSPENDED];
  for (const userId of readers) {
    await db.exec('BEGIN');
    await actAs(userId, async () => {
      for (const sql of [
        `SELECT count(*) FROM ${LEDGER_TX}`,
        `SELECT count(*) FROM ${LEDGER_ENTRIES}`,
        'SELECT count(*) FROM public.escrows',
        'SELECT count(*) FROM public.trips',
        'SELECT count(*) FROM public.offers',
        'SELECT count(*) FROM public.loads',
      ]) {
        const outcome = await run(sql);
        assert.notEqual(outcome.error.code, '42P17', `${userId} hit infinite recursion on: ${sql}`);
      }
    });
    await db.exec('ROLLBACK');
  }
});

test('G9: no ledger policy expression names escrows, trips or offers', async () => {
  const rows = await queryRows<{ policyname: string; qual: string | null; with_check: string | null }>(
    db,
    `SELECT policyname, qual, with_check FROM pg_policies
      WHERE schemaname = 'public' AND tablename IN ('ledger_transactions', 'ledger_entries')
      ORDER BY policyname`,
  );
  assert.equal(rows.length, 2);
  for (const row of rows) {
    const text = `${row.qual ?? ''} ${row.with_check ?? ''}`;
    assert.doesNotMatch(text, /escrows|trips|offers/u, `${row.policyname} must not reference another table`);
  }
});

/* ------------------------------------------------------------------------- */
/* Group H — enums, types and the contracts shape                             */
/* ------------------------------------------------------------------------- */

test('H1: account_code accepts all six LedgerAccountCode values', async () => {
  const chain = await newChain('funded');
  const codes = [
    'escrow_cash',
    'shipper_escrow_liability',
    'driver_payable',
    'platform_fee_revenue',
    'tax_payable',
    'refund_payable',
  ];
  await inTransaction(async () => {
    const header = await insertHeader(chain.escrowId, 'funding', 'h1-codes');
    assert.equal(header.error.code, undefined);
    const id = String(firstRow(header).id);
    for (const code of codes) {
      assert.equal(
        (await insertLine(id, { accountCode: code, entryType: 'debit', amount: 1 })).error.code,
        undefined,
        `${code} must be accepted`,
      );
    }
  });
});

test('H2: entry_type accepts debit and credit', async () => {
  const chain = await newChain('funded');
  await inTransaction(async () => {
    const header = await insertHeader(chain.escrowId, 'funding', 'h2-types');
    const id = String(firstRow(header).id);
    assert.equal((await insertLine(id, { accountCode: 'escrow_cash', entryType: 'debit', amount: 1 })).error.code, undefined);
    assert.equal((await insertLine(id, { accountCode: 'escrow_cash', entryType: 'credit', amount: 1 })).error.code, undefined);
  });
});

test('H3: an invalid account_code literal is rejected by the enum', async () => {
  const chain = await newChain('funded');
  const outcome = await run(
    `INSERT INTO ${LEDGER_ENTRIES} (transaction_id, account_code, entry_type, amount_irr)
     SELECT id, 'not_a_ledger_account', 'debit', 1 FROM ${LEDGER_TX} WHERE escrow_id = $1 LIMIT 1`,
    [chain.escrowId],
  );
  // The enum cast rejects the literal before any row exists; report the SQLSTATE.
  console.log(`H3 invalid account_code SQLSTATE=${outcome.error.code ?? 'none'}`);
  assert.ok(
    outcome.error.code === '22P02' || outcome.error.code === '23514',
    `expected 22P02 or 23514, got ${outcome.error.code}`,
  );
});

test('H4: ledger_entry_type and ledger_account_code are now used by ledger_entries columns', async () => {
  const rows = await queryRows<{ attname: string; typname: string }>(
    db,
    `SELECT a.attname, t.typname FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_type t ON t.oid = a.atttypid
      WHERE n.nspname = 'public' AND c.relname = 'ledger_entries'
        AND t.typname IN ('ledger_entry_type', 'ledger_account_code')
      ORDER BY a.attname`,
  );
  assert.deepEqual(rows.map((row) => [row.attname, row.typname]), [
    ['account_code', 'ledger_account_code'],
    ['entry_type', 'ledger_entry_type'],
  ]);
});

test('H5: a balanced release projects into the contracts shape without reshaping', async () => {
  const chain = await newChain('released');
  const headerId = await commitPosting(chain.escrowId, 'release', 'h5-projection', releaseLines(STANDARD));

  const rows = await queryRows<{ id: string; transaction_id: string; account_code: string; entry_type: string; amount_irr: string }>(
    db,
    `SELECT id::text, transaction_id::text, account_code::text, entry_type::text, amount_irr::text
       FROM ${LEDGER_ENTRIES} WHERE transaction_id = $1`,
    [headerId],
  );
  assert.ok(rows.length >= 3);
  for (const row of rows) {
    assert.match(row.id, UUID_V4_PATTERN, 'entry id must be a UUID v4');
    assert.equal(row.transaction_id, headerId, 'every line shares one transaction_id');
    assert.ok(['debit', 'credit'].includes(row.entry_type));
  }
  for (const header of await queryRows<{ id: string }>(db, `SELECT id::text FROM ${LEDGER_TX}`)) {
    assert.match(header.id, UUID_V4_PATTERN, 'header id must be a UUID v4');
  }
});

/* ------------------------------------------------------------------------- */
/* Group I — surface                                                          */
/* ------------------------------------------------------------------------- */

test('I1: the ledger policy names are exactly the two expected', async () => {
  const rows = await queryRows<{ policyname: string }>(
    db,
    `SELECT policyname FROM pg_policies
      WHERE schemaname = 'public' AND tablename IN ('ledger_transactions', 'ledger_entries')
      ORDER BY policyname`,
  );
  assert.deepEqual(rows.map((row) => row.policyname), ['ledger_entries_select_finance', 'ledger_tx_select_finance']);
});

test('I2/I3: each ledger table has one SELECT policy and no write policy', async () => {
  const rows = await queryRows<{ tablename: string; cmd: string; count: string }>(
    db,
    `SELECT tablename, cmd, count(*)::text FROM pg_policies
      WHERE schemaname = 'public' AND tablename IN ('ledger_transactions', 'ledger_entries')
      GROUP BY tablename, cmd ORDER BY tablename`,
  );
  assert.deepEqual(rows.map((row) => [row.tablename, row.cmd, row.count]), [
    ['ledger_entries', 'SELECT', '1'],
    ['ledger_transactions', 'SELECT', '1'],
  ]);
});

test('I4: authenticated privileges on escrows, trips, loads and offers are unchanged', async () => {
  for (const table of ['escrows', 'trips', 'loads', 'offers']) {
    for (const verb of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
      const live = await column(`SELECT has_table_privilege('authenticated', $1, $2)::text`, [`public.${table}`, verb]);
      const before = await queryRows<{ value: boolean }>(
        baseline,
        `SELECT has_table_privilege('authenticated', $1, $2) AS value`,
        [`public.${table}`, verb],
      );
      assert.equal(live, String(firstRow({ rows: before, affected: 0, error: {} }).value), `${table} ${verb} must not change`);
    }
  }
});

test('I5: the ten-table list and the tld_% function count are exact', async () => {
  const tables = await queryRows<{ table_name: string }>(
    db,
    `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name`,
  );
  assert.equal(tables.length, 10);
  assert.deepEqual(tables.map((row) => row.table_name), [...EXPECTED_TABLES]);
  assert.equal(
    await column(`SELECT count(*)::text FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                   WHERE n.nspname = 'public' AND p.proname LIKE 'tld\\_%'`),
    String(POST_LEDGER_FUNCTION_COUNT),
  );
});
