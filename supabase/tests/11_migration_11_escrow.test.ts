import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import type { PGlite } from '@electric-sql/pglite';
import {
  Currency,
  EscrowStatus,
  KycStatus,
  LoadStatus,
  OfferStatus,
  TripStatus,
  UserRole,
  UserRoleStatus,
  VehicleStatus,
} from '@tld/contracts';
import {
  applyMigrations,
  applySqlFixture,
  createDatabase,
  listMigrations,
  queryRows,
} from './helpers/pglite.js';

/**
 * Migration #11: escrows table attached to trips.
 *
 * engine: local in-process PGlite/WASM — auth schema is a stub, not real Supabase auth.
 * Every behavioural case runs BEGIN ... ROLLBACK, seeds in owner context before
 * SET LOCAL ROLE, and uses transaction-local set_config. A raise aborts its
 * transaction, so a probe goes through run(), which wraps the statement in a
 * SAVEPOINT and rolls back to it on error. auth.uid() reads app.current_user_id
 * from helpers/auth-stub.sql, which is test-only and never deployed.
 *
 * Catalog comparisons (#1–#11 vs #1–#10) use a second throwaway database built from
 * the ten pinned filenames. That database is never closed inside this process:
 * a second PGlite instance closed in the same Node process can abort Node 24.
 *
 * Fixture note: offers_one_accepted_per_load and trips_one_active_per_load are total
 * for their predicates, so a load can carry a second trip only after the first trip is
 * terminal and the first offer has been closed. The D10/D11 fixtures do exactly that.
 */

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

const EXPECTED_MIGRATIONS_TEN = [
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
];

const EXPECTED_MIGRATIONS_ELEVEN = [...EXPECTED_MIGRATIONS_TEN, MIGRATION_11];

/** sha256 of each migration file, pinned at the moment Migration #11 was added. */
const EXPECTED_SHA256: Record<string, string> = {
  [MIGRATION_01]: '2c342aa7ce34f3703fd8cc2b1c33a125b323f87001e0dd8c92deb00b42ebb3f7',
  [MIGRATION_02]: 'dcd7bda15742dd7d95a33efd42fda0ace899068794df696581693928a946d699',
  [MIGRATION_03]: '1a0c178e3919a251d4d735e2d66dee8381fb2f9bb43caaa0b7c05cb69891651c',
  [MIGRATION_04]: '9b606e8e20454bb1f3abbaf5a090f0827279332266045d1c652a2f58d00c5c5b',
  [MIGRATION_05]: 'b6b19a8b1fdc835fcf59a44ce1cca78f3e16a19b627967455a4480d892c9408e',
  [MIGRATION_06]: '703260ce704c9b319509bcdf494b5a07234c4c44fc43f83c2a602bb6eff9ccff',
  [MIGRATION_07]: 'd3e373027b183b81d736ef87fd9b157edd3b57ef76b5450fdf2f438edfdf89c4',
  [MIGRATION_08]: '575043bf8139e016b49ba7e52a541919e980f13d2deecb6cae1bb6cc037e0fd3',
  [MIGRATION_09]: '37ff87b63b153ce28d6e0b60f8a18abdcd713c897f668bcb821d3b72b766c44b',
  [MIGRATION_10]: '5fe3598daaaf0fffe5c3a6541d9002e3ed451c8e0e11f7ebc955e255cbe32cd2',
  [MIGRATION_11]: 'e60078a6b3151494606bea48c2cef3219718228df02c719833e8d02919ddcd2e',
};

let db: PGlite;
let baseline: PGlite;

const TEST_ROLE = 'tld_test_user';

const REPO_ROOT = new URL('../../', import.meta.url);

function sha256OfMigration(file: string): string {
  return createHash('sha256').update(readFileSync(new URL(`supabase/migrations/${file}`, REPO_ROOT))).digest('hex');
}

const DRIVER_A = '11111111-1111-4111-8111-111111111111';
const DRIVER_B = '22222222-2222-4222-8222-222222222222';
const DRIVER_PENDING_KYC = '33333333-3333-4333-8333-333333333333';
const DRIVER_SUSPENDED = '44444444-4444-4444-8444-444444444444';
const SHIPPER_OWNER = '55555555-5555-4555-8555-555555555555';
const SHIPPER_OTHER = '66666666-6666-4666-8666-666666666666';
const SHIPPER_PENDING_KYC = '77777777-7777-4777-8777-777777777777';
const SHIPPER_SUSPENDED = '88888888-8888-4888-8888-888888888888';
const STAFF_OPS = '99999999-9999-4999-8999-999999999999';
const STAFF_SUPER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const STAFF_FINANCE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const STAFF_ARBITRATOR = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const STAFF_OPS_SUSPENDED = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

const REFERENCE_MESSAGE = 'an escrow must reference one trip on an accepted offer matching load, driver and shipper';
const PENDING_MESSAGE = 'an escrow is created in pending status';
const PARTIES_MESSAGE = 'escrow driver and shipper must differ';
const IMMUTABLE_MESSAGE = 'escrow identity, parties and money columns are immutable';
const TIMESTAMP_MESSAGE = 'escrow lifecycle timestamps are system-managed';
const ARBITRATOR_MESSAGE = 'arbitrator ruling and verified MFA';
const ILLEGAL_MESSAGE = 'illegal escrow transition';
const LOCK_MESSAGE = 'locking an escrow requires a started trip';
const RELEASE_MESSAGE = 'releasing an escrow requires a completed trip';
const REFUND_MESSAGE = 'refunding an escrow requires a cancelled trip';
const DISPUTE_MESSAGE = 'disputing an escrow requires a disputed trip';
const BACKEND_MESSAGE = 'escrow writes are backend-controlled in this phase';

const GUARD_COMMENT = [
  'Guards every JWT-context write to public.escrows',
  'auth.uid() IS NULL is the service-role/backend context',
  'keep that bypass as the first executable statement',
  'No role in JWT context may write an escrow in Migration #11',
];

const ASSERT_COMMENT = [
  'Asserts the escrow reference, status, immutability, transition and trip-precondition',
  'Intentionally has no auth.uid() bypass',
];

const ESCROW_COLUMNS: Array<[string, string]> = [
  ['id', 'uuid'],
  ['trip_id', 'uuid'],
  ['load_id', 'uuid'],
  ['driver_id', 'uuid'],
  ['shipper_id', 'uuid'],
  ['escrow_status', 'escrow_status'],
  ['currency', 'currency'],
  ['gross_amount_irr', 'int8'],
  ['platform_fee_bps', 'int4'],
  ['tax_bps', 'int4'],
  ['platform_fee_irr', 'int8'],
  ['tax_on_fee_irr', 'int8'],
  ['net_driver_amount_irr', 'int8'],
  ['funded_at', 'timestamptz'],
  ['locked_at', 'timestamptz'],
  ['released_at', 'timestamptz'],
  ['refunded_at', 'timestamptz'],
  ['disputed_at', 'timestamptz'],
  ['dispute_reason', 'text'],
  ['created_at', 'timestamptz'],
  ['updated_at', 'timestamptz'],
  ['metadata', 'jsonb'],
];

const EXPECTED_CHECKS = [
  'escrows_currency_irr',
  'escrows_dispute_reason_nonempty',
  'escrows_dispute_reason_required',
  'escrows_fee_bps_range',
  'escrows_gross_nonnegative',
  'escrows_metadata_object',
  'escrows_net_amount',
  'escrows_net_nonnegative',
  'escrows_platform_fee_floor',
  'escrows_status_timestamps',
  'escrows_tax_bps_range',
  'escrows_tax_on_fee_floor',
  'escrows_timeline_order',
];

/* ------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* ------------------------------------------------------------------------- */

interface QueryOutcome {
  affected: number;
  rows: Array<Record<string, unknown>>;
  error: { code?: string; message?: string; constraint?: string };
}

let runSavepoints = 0;

/**
 * Runs a statement and reports rows, rowcount and SQLSTATE instead of throwing.
 * A raise rolls back to a SAVEPOINT, so the enclosing case can keep going.
 */
async function run(sql: string, params: unknown[] = []): Promise<QueryOutcome> {
  const error: { code?: string; message?: string; constraint?: string } = {};
  const savepoint = `tld_run_${++runSavepoints}`;
  await db.exec(`SAVEPOINT ${savepoint}`);
  try {
    const result = await db.query<Record<string, unknown>>(sql, params);
    await db.exec(`RELEASE SAVEPOINT ${savepoint}`);
    return {
      affected: result.affectedRows ?? 0,
      rows: result.rows ?? [],
      error,
    };
  } catch (caught) {
    const pgError = caught as { code?: string; message?: string; constraint?: string };
    error.code = pgError.code;
    error.message = pgError.message;
    error.constraint = pgError.constraint;
    await db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`).catch(() => undefined);
    await db.exec(`RELEASE SAVEPOINT ${savepoint}`).catch(() => undefined);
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
    // SET LOCAL ROLE lasts until the end of the transaction, so restore the owner role
    // before anything else runs in this transaction.
    await db.exec('RESET ROLE');
  }
}

async function column(sql: string, params: unknown[] = []): Promise<string> {
  const rows = await queryRows<Record<string, unknown>>(db, sql, params);
  const row = rows[0];
  if (!row) return '';
  const first = Object.values(row)[0];
  return first === null || first === undefined ? '' : String(first);
}

function floorBps(amount: bigint, bps: bigint): bigint {
  return (amount * bps) / 10_000n;
}

/* ------------------------------------------------------------------------- */
/* Seeds                                                                      */
/* ------------------------------------------------------------------------- */

let plateCounter = 0;

interface UserSeed {
  id: string;
  phone: string;
  role: UserRole;
  status?: UserRoleStatus;
}

async function insertUser(seed: UserSeed): Promise<void> {
  await db.query('INSERT INTO auth.users (id) VALUES ($1) ON CONFLICT (id) DO NOTHING', [seed.id]);
  await db.query(
    `INSERT INTO public.users (id, phone, role, role_status)
     VALUES ($1, $2, $3, $4)`,
    [seed.id, seed.phone, seed.role, seed.status ?? UserRoleStatus.ACTIVE],
  );
}

async function insertKyc(userId: string, status: KycStatus): Promise<void> {
  const reviewedAt = status === KycStatus.APPROVED ? new Date().toISOString() : null;
  await db.query(
    `INSERT INTO public.kyc_records (user_id, kyc_status, reviewed_at)
     VALUES ($1, $2, $3)`,
    [userId, status, reviewedAt],
  );
}

async function insertVehicle(owner: string, status: VehicleStatus): Promise<string> {
  const plate = `E${String(++plateCounter).padStart(7, '0')}`;
  const rows = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.vehicles
       (owner_id, vehicle_type, vehicle_status, plate_text, plate_normalized,
        plate_type, plate_background_color, vehicle_documents_verified)
     VALUES ($1, 'truck_10w', $2, $3, $4, 'public', 'yellow', $5)
     RETURNING id`,
    [owner, status, plate, plate, status === VehicleStatus.APPROVED],
  );
  const id = rows[0]?.id;
  assert.ok(id, 'seed vehicle insert must return an id');
  return id;
}

async function insertLoadSeeded(options: { shipper?: string; status?: LoadStatus } = {}): Promise<string> {
  const status = options.status ?? LoadStatus.POSTED;
  const postedAt = status === LoadStatus.DRAFT ? null : new Date().toISOString();
  const rows = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.loads
       (shipper_id, load_status, cargo_title, pickup_province, pickup_city,
        delivery_province, delivery_city, weight_kg, amount_irr, posted_at)
     VALUES ($1, $2, 'seed cargo', 'tehran', 'tehran', 'tabriz', 'tabriz', 1000, 1000000, $3)
     RETURNING id`,
    [options.shipper ?? SHIPPER_OWNER, status, postedAt],
  );
  const id = rows[0]?.id;
  assert.ok(id, 'seed load insert must return an id');
  return id;
}

async function insertOfferSeeded(options: {
  load: string;
  driver: string;
  vehicle: string;
  status: OfferStatus;
}): Promise<string> {
  const acceptedAt = options.status === OfferStatus.ACCEPTED ? new Date().toISOString() : null;
  const closedAt = [OfferStatus.WITHDRAWN, OfferStatus.REJECTED, OfferStatus.EXPIRED].includes(options.status)
    ? new Date().toISOString()
    : null;
  const rows = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.offers
       (load_id, driver_id, vehicle_id, offer_status, amount_irr, accepted_at, closed_at)
     VALUES ($1, $2, $3, $4, '1000', $5, $6)
     RETURNING id`,
    [options.load, options.driver, options.vehicle, options.status, acceptedAt, closedAt],
  );
  const id = rows[0]?.id;
  assert.ok(id, 'seed offer insert must return an id');
  return id;
}

/** Owner-context trip insert: the guard bypasses, the offer-match trigger still runs. */
async function insertTripSeeded(options: {
  offer: string;
  load: string;
  driver: string;
  status?: TripStatus;
}): Promise<string> {
  const status = options.status ?? TripStatus.SCHEDULED;
  const scheduledAt = new Date(Date.now() - 3_600_000);
  const stamp = (minutes: number) => new Date(scheduledAt.getTime() + minutes * 60_000).toISOString();
  const enRouteAt = [TripStatus.EN_ROUTE, TripStatus.ARRIVED, TripStatus.COMPLETED].includes(status)
    ? stamp(10)
    : null;
  const arrivedAt = [TripStatus.ARRIVED, TripStatus.COMPLETED].includes(status) ? stamp(20) : null;
  const completedAt = status === TripStatus.COMPLETED ? stamp(40) : null;
  const cancelledAt = status === TripStatus.CANCELLED ? stamp(10) : null;
  const disputedAt = status === TripStatus.DISPUTED ? stamp(10) : null;

  const rows = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.trips
       (offer_id, load_id, driver_id, trip_status, scheduled_at, en_route_at, arrived_at,
        completed_at, cancelled_at, disputed_at, cancellation_reason, dispute_reason)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     RETURNING id`,
    [
      options.offer,
      options.load,
      options.driver,
      status,
      scheduledAt.toISOString(),
      enRouteAt,
      arrivedAt,
      completedAt,
      cancelledAt,
      disputedAt,
      cancelledAt ? 'seed cancellation' : null,
      disputedAt ? 'seed dispute' : null,
    ],
  );
  const id = rows[0]?.id;
  assert.ok(id, 'seed trip insert must return an id');
  return id;
}

/** Owner-context trip move to a terminal or started status. */
async function driveTrip(tripId: string, target: TripStatus): Promise<void> {
  const base = new Date(Date.now() - 3_600_000).getTime();
  const stamp = (minutes: number) => new Date(base + minutes * 60_000).toISOString();

  if (target === TripStatus.EN_ROUTE) {
    const outcome = await run(
      `UPDATE public.trips SET trip_status = $2, en_route_at = $3 WHERE id = $1`,
      [tripId, target, stamp(10)],
    );
    assert.equal(outcome.error.code, undefined, `driveTrip en_route failed: ${outcome.error.message}`);
    return;
  }

  if (target === TripStatus.COMPLETED) {
    const outcome = await run(
      `UPDATE public.trips
          SET trip_status = $2, en_route_at = COALESCE(en_route_at, $3), arrived_at = $4, completed_at = $5
        WHERE id = $1`,
      [tripId, target, stamp(10), stamp(20), stamp(40)],
    );
    assert.equal(outcome.error.code, undefined, `driveTrip completed failed: ${outcome.error.message}`);
    return;
  }

  if (target === TripStatus.CANCELLED) {
    const outcome = await run(
      `UPDATE public.trips
          SET trip_status = $2, cancelled_at = $3, cancellation_reason = 'seed cancellation'
        WHERE id = $1`,
      [tripId, target, stamp(10)],
    );
    assert.equal(outcome.error.code, undefined, `driveTrip cancelled failed: ${outcome.error.message}`);
    return;
  }

  if (target === TripStatus.DISPUTED) {
    const outcome = await run(
      `UPDATE public.trips
          SET trip_status = $2, disputed_at = $3, dispute_reason = 'seed dispute'
        WHERE id = $1`,
      [tripId, target, stamp(15)],
    );
    assert.equal(outcome.error.code, undefined, `driveTrip disputed failed: ${outcome.error.message}`);
    return;
  }

  throw new Error(`driveTrip does not support ${target}`);
}

interface Chain {
  load: string;
  offer: string;
  trip: string;
  vehicle: string;
  driver: string;
  shipper: string;
}

async function seedChain(options: {
  driver?: string;
  shipper?: string;
  tripStatus?: TripStatus;
} = {}): Promise<Chain> {
  const driver = options.driver ?? DRIVER_A;
  const shipper = options.shipper ?? SHIPPER_OWNER;
  const vehicle = await insertVehicle(driver, VehicleStatus.APPROVED);
  const load = await insertLoadSeeded({ shipper });
  const offer = await insertOfferSeeded({ load, driver, vehicle, status: OfferStatus.ACCEPTED });
  const trip = await insertTripSeeded({
    offer,
    load,
    driver,
    status: options.tripStatus ?? TripStatus.SCHEDULED,
  });
  return { load, offer, trip, vehicle, driver, shipper };
}

interface EscrowSeed {
  chain: Chain;
  status?: EscrowStatus;
  currency?: string;
  gross?: bigint;
  feeBps?: number;
  taxBps?: number;
  fee?: bigint;
  tax?: bigint;
  net?: bigint;
  fundedAt?: string | null;
  metadata?: unknown;
}

async function insertEscrow(seed: EscrowSeed): Promise<QueryOutcome> {
  const gross = seed.gross ?? 9999n;
  const feeBps = seed.feeBps ?? 500;
  const taxBps = seed.taxBps ?? 0;
  const fee = seed.fee ?? floorBps(gross, BigInt(feeBps));
  const tax = seed.tax ?? floorBps(fee, BigInt(taxBps));
  const net = seed.net ?? gross - fee - tax;

  return run(
    `INSERT INTO public.escrows
       (trip_id, load_id, driver_id, shipper_id, escrow_status, currency, gross_amount_irr,
        platform_fee_bps, tax_bps, platform_fee_irr, tax_on_fee_irr, net_driver_amount_irr,
        funded_at, metadata)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
     RETURNING id`,
    [
      seed.chain.trip,
      seed.chain.load,
      seed.chain.driver,
      seed.chain.shipper,
      seed.status ?? EscrowStatus.PENDING,
      seed.currency ?? Currency.IRR,
      gross.toString(),
      feeBps,
      taxBps,
      fee.toString(),
      tax.toString(),
      net.toString(),
      seed.fundedAt ?? null,
      JSON.stringify(seed.metadata ?? {}),
    ],
  );
}

/** Inserts an escrow that must succeed and returns its id. */
async function insertEscrowOk(seed: EscrowSeed): Promise<string> {
  const outcome = await insertEscrow(seed);
  assert.equal(outcome.error.code, undefined, `escrow insert must succeed: ${outcome.error.message}`);
  const id = outcome.rows[0]?.id;
  assert.ok(id, 'escrow insert must return an id');
  return String(id);
}

async function escrowRow(id: string): Promise<Record<string, unknown>> {
  const rows = await queryRows<Record<string, unknown>>(
    db,
    `SELECT id, trip_id, load_id, driver_id, shipper_id, escrow_status, currency::text AS currency,
            gross_amount_irr::text AS gross_amount_irr,
            platform_fee_irr::text AS platform_fee_irr,
            tax_on_fee_irr::text AS tax_on_fee_irr,
            net_driver_amount_irr::text AS net_driver_amount_irr,
            funded_at, locked_at, released_at, refunded_at, disputed_at, dispute_reason,
            created_at, updated_at, metadata
       FROM public.escrows WHERE id = $1`,
    [id],
  );
  const row = rows[0];
  assert.ok(row, `escrow ${id} must exist`);
  return row;
}

function updateEscrow(id: string, assignments: string, params: unknown[] = []): Promise<QueryOutcome> {
  return run(`UPDATE public.escrows SET ${assignments} WHERE id = $${params.length + 1}`, [...params, id]);
}

function moveEscrow(id: string, status: EscrowStatus, extra?: { disputeReason?: string }): Promise<QueryOutcome> {
  if (status === EscrowStatus.DISPUTED) {
    return run(
      `UPDATE public.escrows SET escrow_status = $1, dispute_reason = $2 WHERE id = $3`,
      [status, extra?.disputeReason ?? 'seed dispute', id],
    );
  }
  return run(`UPDATE public.escrows SET escrow_status = $1 WHERE id = $2`, [status, id]);
}

/** pending -> funded -> locked_for_trip, with the trip started first. */
async function lockEscrow(id: string, chain: Chain): Promise<void> {
  const funded = await moveEscrow(id, EscrowStatus.FUNDED);
  assert.equal(funded.error.code, undefined, `fund failed: ${funded.error.message}`);
  await driveTrip(chain.trip, TripStatus.EN_ROUTE);
  const locked = await moveEscrow(id, EscrowStatus.LOCKED_FOR_TRIP);
  assert.equal(locked.error.code, undefined, `lock failed: ${locked.error.message}`);
}

/** Frees the single accepted-offer slot of a load so a second trip can be built. */
async function closeAcceptedOffer(offerId: string): Promise<void> {
  const outcome = await run(
    `UPDATE public.offers
        SET offer_status = 'expired', accepted_at = NULL, closed_at = now()
      WHERE id = $1`,
    [offerId],
  );
  assert.equal(outcome.error.code, undefined, `closing the accepted offer failed: ${outcome.error.message}`);
}

/* ------------------------------------------------------------------------- */
/* Catalog helpers                                                            */
/* ------------------------------------------------------------------------- */

async function policySet(database: PGlite, table: string): Promise<string[]> {
  const rows = await queryRows<{ line: string }>(
    database,
    `SELECT policyname || '|' || cmd || '|' || coalesce(qual, '-') || '|' || coalesce(with_check, '-') AS line
       FROM pg_policies
      WHERE schemaname = 'public' AND tablename = $1 ORDER BY 1`,
    [table],
  );
  return rows.map((row) => row.line);
}

async function triggerSet(database: PGlite, table: string): Promise<string[]> {
  const rows = await queryRows<{ line: string }>(
    database,
    `SELECT tgname || '|' || pg_get_triggerdef(oid) AS line
       FROM pg_trigger
      WHERE tgrelid = $1::regclass AND NOT tgisinternal ORDER BY 1`,
    [`public.${table}`],
  );
  return rows.map((row) => row.line);
}

async function indexSet(database: PGlite, table: string): Promise<string[]> {
  const rows = await queryRows<{ line: string }>(
    database,
    `SELECT indexname || '|' || indexdef AS line
       FROM pg_indexes
      WHERE schemaname = 'public' AND tablename = $1 ORDER BY 1`,
    [table],
  );
  return rows.map((row) => row.line);
}

async function constraintSet(database: PGlite, table: string): Promise<string[]> {
  const rows = await queryRows<{ line: string }>(
    database,
    `SELECT con.conname || '|' || con.contype::text || '|' || pg_get_constraintdef(con.oid) AS line
       FROM pg_constraint con
      WHERE con.conrelid = $1::regclass ORDER BY 1`,
    [`public.${table}`],
  );
  return rows.map((row) => row.line);
}

async function functionNames(database: PGlite): Promise<string[]> {
  const rows = await queryRows<{ proname: string }>(
    database,
    `SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname LIKE 'tld\\_%' ORDER BY 1`,
  );
  return rows.map((row) => row.proname);
}

async function policyCount(table: string): Promise<number> {
  return Number(await column(`SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = $1`, [table]));
}

/* ------------------------------------------------------------------------- */
/* Setup                                                                      */
/* ------------------------------------------------------------------------- */

before(async () => {
  db = await createDatabase();
  await applySqlFixture(db, 'auth-stub.sql');

  baseline = await createDatabase();
  await applySqlFixture(baseline, 'auth-stub.sql');
  const baselineApplied = await applyMigrations(baseline, { only: EXPECTED_MIGRATIONS_TEN });
  assert.deepEqual(baselineApplied, EXPECTED_MIGRATIONS_TEN, 'baseline database must hold exactly Migrations #1 to #10');

  const applied = await applyMigrations(db, { only: EXPECTED_MIGRATIONS_ELEVEN });
  assert.deepEqual(applied, EXPECTED_MIGRATIONS_ELEVEN, 'main database must apply Migrations #1 to #11 in order');

  await db.exec(`
    GRANT USAGE ON SCHEMA public TO ${TEST_ROLE};
    GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${TEST_ROLE};
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.escrows TO ${TEST_ROLE};
    GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_current_user_role() TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_current_user_role_status() TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_escrow_trip_matches(uuid, uuid, uuid, uuid) TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_trip_status_for_escrow(uuid) TO ${TEST_ROLE};
  `);

  for (const seed of [
    { id: DRIVER_A, phone: '09121110001', role: UserRole.DRIVER },
    { id: DRIVER_B, phone: '09121110002', role: UserRole.DRIVER },
    { id: DRIVER_PENDING_KYC, phone: '09121110003', role: UserRole.DRIVER },
    { id: DRIVER_SUSPENDED, phone: '09121110004', role: UserRole.DRIVER, status: UserRoleStatus.SUSPENDED },
    { id: SHIPPER_OWNER, phone: '09121110005', role: UserRole.INDIVIDUAL_SHIPPER },
    { id: SHIPPER_OTHER, phone: '09121110006', role: UserRole.INDIVIDUAL_SHIPPER },
    { id: SHIPPER_PENDING_KYC, phone: '09121110007', role: UserRole.INDIVIDUAL_SHIPPER },
    { id: SHIPPER_SUSPENDED, phone: '09121110008', role: UserRole.INDIVIDUAL_SHIPPER, status: UserRoleStatus.SUSPENDED },
    { id: STAFF_OPS, phone: '09121110009', role: UserRole.OPS_ADMIN },
    { id: STAFF_SUPER, phone: '09121110010', role: UserRole.SUPER_ADMIN },
    { id: STAFF_FINANCE, phone: '09121110011', role: UserRole.FINANCE_ADMIN },
    { id: STAFF_ARBITRATOR, phone: '09121110012', role: UserRole.DISPUTE_ARBITRATOR },
    { id: STAFF_OPS_SUSPENDED, phone: '09121110013', role: UserRole.OPS_ADMIN, status: UserRoleStatus.SUSPENDED },
  ] as UserSeed[]) {
    await insertUser(seed);
    await insertKyc(
      seed.id,
      seed.id === DRIVER_PENDING_KYC || seed.id === SHIPPER_PENDING_KYC
        ? KycStatus.PENDING
        : KycStatus.APPROVED,
    );
  }
});

after(async () => {
  // The baseline instance is deliberately left open: closing a second PGlite instance in
  // the same Node process can abort Node 24 (jit_page_->allocations_.erase).
  await db.close().catch(() => undefined);
});

/* ------------------------------------------------------------------------- */
/* Group A — application, isolation and catalog surface                       */
/* ------------------------------------------------------------------------- */

test('A1: Migrations #1 to #11 apply in order and every pinned hash still matches', async () => {
  const applied = await applyMigrations(db, { only: EXPECTED_MIGRATIONS_ELEVEN });
  assert.deepEqual(applied, EXPECTED_MIGRATIONS_ELEVEN);

  const available = listMigrations();
  assert.ok(available.length >= 11, 'this suite expects at least Migrations #1 to #11');
  assert.deepEqual(available.slice(0, 11), EXPECTED_MIGRATIONS_ELEVEN, 'the first eleven files must be the pinned list');

  for (const file of EXPECTED_MIGRATIONS_ELEVEN) {
    assert.equal(sha256OfMigration(file), EXPECTED_SHA256[file], `sha256 of ${file} must match the pinned value`);
  }
});

test('A2: re-applying Migration #11 twice leaves 3 policies, 3 triggers and 22 functions', async () => {
  const reapplied = await applyMigrations(db, { only: [MIGRATION_11] });
  assert.deepEqual(reapplied, [MIGRATION_11]);

  assert.equal(await policyCount('escrows'), 3);
  assert.equal(
    Number(await column(`SELECT count(*) FROM pg_trigger WHERE tgrelid = 'public.escrows'::regclass AND NOT tgisinternal`)),
    3,
  );
  assert.equal((await functionNames(db)).length, 22);
  assert.equal(
    Number(await column(`SELECT count(*) FROM pg_constraint WHERE conrelid = 'public.escrows'::regclass AND contype = 'c'`)),
    13,
  );
  assert.equal(
    Number(await column(`SELECT count(*) FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'escrows'`)),
    7,
  );
});

test('A3: the migration directory holds exactly the eleven pinned files at its head', async () => {
  const files = listMigrations();
  assert.deepEqual(files.slice(0, 11), EXPECTED_MIGRATIONS_ELEVEN);
  assert.equal(files.filter((file) => file.endsWith('.sql')).length >= 11, true);
});

test('A4: public.escrows exists with 22 columns and row level security enabled', async () => {
  const columns = await queryRows<{ attname: string }>(
    db,
    `SELECT attname FROM pg_attribute
      WHERE attrelid = 'public.escrows'::regclass AND attnum > 0 AND NOT attisdropped
      ORDER BY attnum`,
  );
  assert.equal(columns.length, 22);
  assert.equal(await column(`SELECT relrowsecurity FROM pg_class WHERE oid = 'public.escrows'::regclass`), 'true');
});

test('A5: no ledger, payout, settlement, dispute, refund or PSP object was created', async () => {
  const forbidden = await queryRows<{ relname: string }>(
    db,
    `SELECT c.relname
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
        AND (c.relname ~ 'ledger|wallet|payout|settlement|psp|bank|invoice|receipt'
             OR c.relname ~ 'pod|location|document|dispute|refund')`,
  );
  assert.deepEqual(forbidden.map((row) => row.relname), []);
});

test('A6: public holds exactly the eight expected tables', async () => {
  const tables = await queryRows<{ relname: string }>(
    db,
    `SELECT c.relname
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r' ORDER BY 1`,
  );
  assert.deepEqual(tables.map((row) => row.relname), [
    'escrows',
    'kyc_records',
    'loads',
    'offers',
    'trailers',
    'trips',
    'users',
    'vehicles',
  ]);
});

test('A7: no pre-existing object was touched — table, index, trigger and constraint sets are unchanged', async () => {
  for (const table of ['users', 'kyc_records', 'vehicles', 'trailers', 'loads', 'offers', 'trips']) {
    assert.deepEqual(await indexSet(db, table), await indexSet(baseline, table), `indexes of ${table} changed`);
    assert.deepEqual(await triggerSet(db, table), await triggerSet(baseline, table), `triggers of ${table} changed`);
    assert.deepEqual(await constraintSet(db, table), await constraintSet(baseline, table), `constraints of ${table} changed`);
    assert.deepEqual(await policySet(db, table), await policySet(baseline, table), `policies of ${table} changed`);
  }
});

test('A8: the function surface is 22 tld_ functions with exactly the four new names', async () => {
  const names = await functionNames(db);
  assert.equal(names.length, 22);
  for (const name of [
    'tld_escrow_trip_matches',
    'tld_trip_status_for_escrow',
    'tld_escrow_assert_invariants',
    'tld_escrow_guard_write',
  ]) {
    assert.equal(names.filter((n) => n === name).length, 1, `${name} must exist exactly once`);
  }

  const baselineNames = await functionNames(baseline);
  assert.equal(baselineNames.length, 18, 'Migrations #1 to #10 must expose 18 tld_ functions');
  const added = names.filter((name) => !baselineNames.includes(name));
  assert.deepEqual(added.sort(), [
    'tld_escrow_assert_invariants',
    'tld_escrow_guard_write',
    'tld_escrow_trip_matches',
    'tld_trip_status_for_escrow',
  ]);
  assert.deepEqual(names.filter((name) => !added.includes(name)).sort(), baselineNames.sort());
});

test('A9: the policies of every pre-existing table match the baseline exactly', async () => {
  const snapshot = async (database: PGlite) =>
    (
      await queryRows<{ line: string }>(
        database,
        `SELECT tablename || '|' || policyname || '|' || cmd AS line
           FROM pg_policies WHERE schemaname = 'public' AND tablename <> 'escrows' ORDER BY 1`,
      )
    ).map((row) => row.line);

  assert.deepEqual(await snapshot(db), await snapshot(baseline), 'no pre-existing policy may change');
  assert.equal(await policyCount('escrows'), 3, 'escrows must contribute exactly three new policies');
});

test('A10: escrows is the only table added and it is not referenced by any policy', async () => {
  const referencing = await queryRows<{ policyname: string }>(
    db,
    `SELECT policyname FROM pg_policies
      WHERE schemaname = 'public' AND tablename <> 'escrows'
        AND (coalesce(qual, '') || coalesce(with_check, '')) ~ 'escrows'`,
  );
  assert.deepEqual(referencing.map((row) => row.policyname), []);
});

/* ------------------------------------------------------------------------- */
/* Group B — column, constraint and index surface                             */
/* ------------------------------------------------------------------------- */

test('B1: the 22 columns exist in the declared order with the declared types', async () => {
  const rows = await queryRows<{ attname: string; udt_name: string }>(
    db,
    `SELECT a.attname, t.typname AS udt_name
       FROM pg_attribute a
       JOIN pg_type t ON t.oid = a.atttypid
      WHERE a.attrelid = 'public.escrows'::regclass AND a.attnum > 0 AND NOT a.attisdropped
      ORDER BY a.attnum`,
  );
  assert.deepEqual(rows.map((row) => [row.attname, row.udt_name]), ESCROW_COLUMNS);
});

test('B2: the four foreign keys are ON DELETE RESTRICT and point at trips, loads and users', async () => {
  const rows = await queryRows<{ conname: string; confdeltype: string; def: string }>(
    db,
    `SELECT conname, confdeltype, pg_get_constraintdef(oid) AS def
       FROM pg_constraint
      WHERE conrelid = 'public.escrows'::regclass AND contype = 'f' ORDER BY 1`,
  );
  assert.equal(rows.length, 4);
  for (const row of rows) {
    assert.equal(row.confdeltype, 'r', `${row.conname} must be ON DELETE RESTRICT`);
  }
  const targets = rows.map((row) => row.def.replace(/\s+/g, ' ')).sort();
  assert.equal(targets.some((def) => /REFERENCES (public\.)?trips\(id\) ON DELETE RESTRICT/.test(def)), true, targets.join(' / '));
  assert.equal(targets.some((def) => /REFERENCES (public\.)?loads\(id\) ON DELETE RESTRICT/.test(def)), true, targets.join(' / '));
  assert.equal(
    targets.filter((def) => /REFERENCES (public\.)?users\(id\) ON DELETE RESTRICT/.test(def)).length,
    2,
    targets.join(' / '),
  );
});

test('B3: status defaults to pending, currency to the single IRR member, metadata to an object', async () => {
  const defaults = await queryRows<{ column_name: string; column_default: string }>(
    db,
    `SELECT column_name, column_default FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'escrows'
        AND column_name IN ('escrow_status', 'currency', 'metadata', 'platform_fee_bps', 'tax_bps')
      ORDER BY column_name`,
  );
  const byName = new Map(defaults.map((row) => [row.column_name, row.column_default]));

  const status = byName.get('escrow_status') ?? '';
  assert.ok(status.includes('pending'), `escrow_status default must be pending, got ${status}`);
  const currency = byName.get('currency') ?? '';
  assert.ok(currency.includes(`'${Currency.IRR}'`), `currency default must be '${Currency.IRR}', got ${currency}`);
  const metadata = byName.get('metadata') ?? '';
  assert.ok(metadata.includes('jsonb'), `metadata default must be jsonb, got ${metadata}`);
  assert.equal(byName.get('platform_fee_bps'), '500');
  assert.equal(byName.get('tax_bps'), '0');
});

test('B4: all thirteen named CHECK constraints exist', async () => {
  const rows = await queryRows<{ conname: string }>(
    db,
    `SELECT conname FROM pg_constraint
      WHERE conrelid = 'public.escrows'::regclass AND contype = 'c' ORDER BY 1`,
  );
  assert.deepEqual(rows.map((row) => row.conname), EXPECTED_CHECKS);
});

test('B5: the money and lifecycle CHECK definitions are the measured ones', async () => {
  const defs = await queryRows<{ conname: string; def: string }>(
    db,
    `SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
      WHERE conrelid = 'public.escrows'::regclass AND conname IN
        ('escrows_platform_fee_floor', 'escrows_tax_on_fee_floor', 'escrows_net_amount',
         'escrows_net_nonnegative', 'escrows_gross_nonnegative') ORDER BY 1`,
  );
  const byName = new Map(defs.map((row) => [row.conname, row.def.replace(/\s+/g, ' ')]));

  assert.ok((byName.get('escrows_platform_fee_floor') ?? '').includes('floor'));
  assert.ok((byName.get('escrows_platform_fee_floor') ?? '').includes('10000'));
  assert.ok((byName.get('escrows_tax_on_fee_floor') ?? '').includes('platform_fee_irr'));
  assert.ok((byName.get('escrows_net_amount') ?? '').includes('net_driver_amount_irr = '));
  assert.ok((byName.get('escrows_net_nonnegative') ?? '').includes('>= 0'));
  assert.ok((byName.get('escrows_gross_nonnegative') ?? '').includes('>= 0'));
});

test('B6: exactly three BEFORE triggers fire in name order', async () => {
  const rows = await queryRows<{ tgname: string; timing: string }>(
    db,
    `SELECT tgname, CASE WHEN tgtype & 2 = 2 THEN 'BEFORE' ELSE 'OTHER' END AS timing
       FROM pg_trigger
      WHERE tgrelid = 'public.escrows'::regclass AND NOT tgisinternal
      ORDER BY tgname`,
  );
  assert.deepEqual(rows.map((row) => row.tgname), [
    'escrows_updated_at',
    'tld_escrow_assert_invariants',
    'tld_escrow_guard_write',
  ]);
  for (const row of rows) {
    assert.equal(row.timing, 'BEFORE', `${row.tgname} must fire BEFORE`);
  }
});

test('B7: the index surface is the primary key plus six named indexes', async () => {
  const rows = await queryRows<{ indexname: string }>(
    db,
    `SELECT indexname FROM pg_indexes
      WHERE schemaname = 'public' AND tablename = 'escrows' ORDER BY 1`,
  );
  assert.deepEqual(rows.map((row) => row.indexname), [
    'escrows_driver_id_idx',
    'escrows_load_id_idx',
    'escrows_one_active_per_load',
    'escrows_one_per_trip',
    'escrows_pkey',
    'escrows_shipper_id_idx',
    'escrows_status_idx',
  ]);
});

test('B8: escrows_one_per_trip is a total unique index on trip_id', async () => {
  const definition = await column(`
    SELECT indexdef FROM pg_indexes
     WHERE schemaname = 'public' AND indexname = 'escrows_one_per_trip'
  `);
  assert.ok(/UNIQUE INDEX/.test(definition), definition);
  assert.ok(definition.includes('(trip_id)'), definition);
  assert.equal(definition.includes('WHERE'), false, 'escrows_one_per_trip must not be partial');
});

test('B9: escrows_one_active_per_load is partial and excludes released and refunded', async () => {
  const definition = await column(`
    SELECT indexdef FROM pg_indexes
     WHERE schemaname = 'public' AND indexname = 'escrows_one_active_per_load'
  `);
  assert.ok(/UNIQUE INDEX/.test(definition), definition);
  assert.ok(definition.includes('(load_id)'), definition);
  assert.ok(definition.includes('WHERE'), definition);
  assert.ok(definition.includes("'released'"), definition);
  assert.ok(definition.includes("'refunded'"), definition);
  assert.ok(/<> ALL|NOT IN|!=/.test(definition), definition);
});

test('B10: both helpers are SECURITY DEFINER with search_path public, executable by authenticated only', async () => {
  for (const signature of [
    'public.tld_escrow_trip_matches(uuid, uuid, uuid, uuid)',
    'public.tld_trip_status_for_escrow(uuid)',
  ]) {
    const facts = await queryRows<{ secdef: boolean; config: string[] | null; pub: boolean; authed: boolean; ret: string }>(
      db,
      `SELECT p.prosecdef AS secdef, p.proconfig AS config,
              has_function_privilege('public', p.oid, 'EXECUTE') AS pub,
              has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authed,
              pg_get_function_result(p.oid) AS ret
         FROM pg_proc p WHERE p.oid = $1::regprocedure`,
      [signature],
    );
    const row = facts[0];
    assert.ok(row, `${signature} must exist`);
    assert.equal(row.secdef, true, `${signature} must be SECURITY DEFINER`);
    assert.deepEqual(row.config, ['search_path=public'], `${signature} must pin search_path`);
    assert.equal(row.pub, false, `${signature} must not be executable by PUBLIC`);
    assert.equal(row.authed, true, `${signature} must be executable by authenticated`);
  }

  assert.equal(
    await column(`SELECT pg_get_function_result(p.oid) FROM pg_proc p WHERE p.oid = 'public.tld_escrow_trip_matches(uuid, uuid, uuid, uuid)'::regprocedure`),
    'boolean',
  );
  assert.equal(
    await column(`SELECT pg_get_function_result(p.oid) FROM pg_proc p WHERE p.oid = 'public.tld_trip_status_for_escrow(uuid)'::regprocedure`),
    'trip_status',
  );
});

test('B11: both trigger functions are SECURITY DEFINER and closed to EXECUTE', async () => {
  for (const signature of ['public.tld_escrow_assert_invariants()', 'public.tld_escrow_guard_write()']) {
    const rows = await queryRows<{ secdef: boolean; config: string[] | null; pub: boolean; authed: boolean }>(
      db,
      `SELECT p.prosecdef AS secdef, p.proconfig AS config,
              has_function_privilege('public', p.oid, 'EXECUTE') AS pub,
              has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authed
         FROM pg_proc p WHERE p.oid = $1::regprocedure`,
      [signature],
    );
    const row = rows[0];
    assert.ok(row, `${signature} must exist`);
    assert.equal(row.secdef, true, `${signature} must be SECURITY DEFINER`);
    assert.deepEqual(row.config, ['search_path=public']);
    assert.equal(row.pub, false, `${signature} must not be executable by PUBLIC`);
    assert.equal(row.authed, false, `${signature} must not be executable by authenticated`);
  }
});

test('B12: the table holds no numeric, float or decimal column', async () => {
  const rows = await queryRows<{ column_name: string; data_type: string }>(
    db,
    `SELECT column_name, data_type FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'escrows'
        AND data_type IN ('numeric', 'double precision', 'real')`,
  );
  assert.deepEqual(rows.map((row) => row.column_name), []);
});

/* ------------------------------------------------------------------------- */
/* Group C — money, rate and metadata CHECKs                                  */
/* ------------------------------------------------------------------------- */

test('C1: 9999 IRR at 500/0 bps is accepted as fee 499, tax 0, net 9500', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    const id = await insertEscrowOk({ chain });
    const row = await escrowRow(id);
    assert.equal(row.gross_amount_irr, '9999');
    assert.equal(row.platform_fee_irr, '499');
    assert.equal(row.tax_on_fee_irr, '0');
    assert.equal(row.net_driver_amount_irr, '9500');
    assert.equal(row.escrow_status, EscrowStatus.PENDING);
  });
});

test('C2: a fee that is not the floor of the rate is rejected by escrows_platform_fee_floor', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    const outcome = await insertEscrow({ chain, fee: 500n, net: 9499n });
    assert.equal(outcome.error.code, '23514');
    assert.equal(outcome.error.constraint, 'escrows_platform_fee_floor');
  });
});

test('C3: 10000 IRR at 500 bps gives fee 500 and net 9500', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    const id = await insertEscrowOk({ chain, gross: 10000n });
    const row = await escrowRow(id);
    assert.equal(row.platform_fee_irr, '500');
    assert.equal(row.net_driver_amount_irr, '9500');
  });
});

test('C4: 1 IRR at 500 bps floors the fee to 0 and keeps net 1', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    const id = await insertEscrowOk({ chain, gross: 1n });
    const row = await escrowRow(id);
    assert.equal(row.platform_fee_irr, '0');
    assert.equal(row.net_driver_amount_irr, '1');
  });
});

test('C5: a 900 bps tax is charged on the fee, not on the gross', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    const id = await insertEscrowOk({ chain, gross: 10000n, feeBps: 500, taxBps: 900 });
    const row = await escrowRow(id);
    assert.equal(row.platform_fee_irr, '500');
    assert.equal(row.tax_on_fee_irr, '45');
    assert.equal(row.net_driver_amount_irr, '9455');
  });
});

test('C6: a net that does not equal gross minus deductions is rejected by escrows_net_amount', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    const outcome = await insertEscrow({ chain, net: 9501n });
    assert.equal(outcome.error.code, '23514');
    assert.equal(outcome.error.constraint, 'escrows_net_amount');
  });
});

test('C7: a negative gross is rejected by escrows_gross_nonnegative', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    const outcome = await insertEscrow({ chain, gross: -1n, fee: 0n, tax: 0n, net: -1n });
    assert.equal(outcome.error.code, '23514');
    assert.equal(outcome.error.constraint, 'escrows_gross_nonnegative');
  });
});

test('C8: the int8 maximum is accepted and its fee matches the exact numeric floor', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    const gross = 9223372036854775807n;
    const fee = floorBps(gross, 500n);
    assert.equal(fee, 461168601842738790n);
    const net = gross - fee;

    const id = await insertEscrowOk({ chain, gross });
    const row = await escrowRow(id);
    assert.equal(row.gross_amount_irr, gross.toString());
    assert.equal(row.platform_fee_irr, fee.toString());
    assert.equal(row.net_driver_amount_irr, net.toString());
  });
});

test('C9: one above the int8 maximum is rejected with 22003 before any CHECK runs', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    const outcome = await insertEscrow({ chain, gross: 9223372036854775808n, fee: 0n, tax: 0n, net: 0n });
    assert.equal(outcome.error.code, '22003');
  });
});

test('C10: a fee rate above 10000 bps is rejected by escrows_fee_bps_range', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    const outcome = await insertEscrow({ chain, feeBps: 10001, fee: 9999n, tax: 0n, net: 0n });
    assert.equal(outcome.error.code, '23514');
    assert.equal(outcome.error.constraint, 'escrows_fee_bps_range');
  });
});

test('C11: deductions that exceed the gross are rejected by escrows_net_nonnegative', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    const outcome = await insertEscrow({ chain, gross: 100n, feeBps: 10000, taxBps: 10000, fee: 100n, tax: 100n, net: -100n });
    assert.equal(outcome.error.code, '23514');
    assert.equal(outcome.error.constraint, 'escrows_net_nonnegative');
  });
});

test('C12: a currency other than the single IRR member is rejected by the enum type', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    const outcome = await insertEscrow({ chain, currency: 'usd' });
    assert.equal(outcome.error.code, '22P02', `expected the enum to reject 'usd', got ${outcome.error.code}`);
    assert.ok((outcome.error.message ?? '').includes('currency'));
    assert.equal(
      await column(`SELECT count(*) FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid WHERE t.typname = 'currency'`),
      '1',
      'the currency enum must hold exactly one member, so escrows_currency_irr is unreachable in practice',
    );
  });
});

/* ------------------------------------------------------------------------- */
/* Group D — INSERT invariants                                                */
/* ------------------------------------------------------------------------- */

test('D1: a valid escrow is created pending, in IRR, with no lifecycle timestamp', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    const id = await insertEscrowOk({ chain });
    const row = await escrowRow(id);
    assert.equal(row.escrow_status, EscrowStatus.PENDING);
    assert.equal(row.currency, Currency.IRR);
    assert.equal(row.funded_at, null);
    assert.equal(row.locked_at, null);
    assert.equal(row.released_at, null);
    assert.equal(row.refunded_at, null);
    assert.equal(row.disputed_at, null);
    assert.equal(row.dispute_reason, null);
    assert.notEqual(row.created_at, null);
    assert.notEqual(row.updated_at, null);
  });
});

test('D2: an escrow whose load_id does not match its trip is rejected 42501', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    const otherLoad = await insertLoadSeeded();
    const outcome = await insertEscrow({ chain: { ...chain, load: otherLoad } });
    assert.equal(outcome.error.code, '42501');
    assert.ok((outcome.error.message ?? '').includes(REFERENCE_MESSAGE));
  });
});

test('D3: an escrow whose driver_id does not match its trip is rejected 42501', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    const outcome = await insertEscrow({ chain: { ...chain, driver: DRIVER_B } });
    assert.equal(outcome.error.code, '42501');
    assert.ok((outcome.error.message ?? '').includes(REFERENCE_MESSAGE));
  });
});

test('D4: an escrow whose shipper_id does not own the load is rejected 42501', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    const outcome = await insertEscrow({ chain: { ...chain, shipper: SHIPPER_OTHER } });
    assert.equal(outcome.error.code, '42501');
    assert.ok((outcome.error.message ?? '').includes(REFERENCE_MESSAGE));
  });
});

test('D5: an escrow on a trip whose offer is no longer accepted is rejected 42501', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    await closeAcceptedOffer(chain.offer);
    const outcome = await insertEscrow({ chain });
    assert.equal(outcome.error.code, '42501');
    assert.ok((outcome.error.message ?? '').includes(REFERENCE_MESSAGE));
  });
});

test('D6: creating an escrow in a status other than pending is rejected 42501', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    const outcome = await insertEscrow({ chain, status: EscrowStatus.FUNDED });
    assert.equal(outcome.error.code, '42501');
    assert.ok((outcome.error.message ?? '').includes(PENDING_MESSAGE));
  });
});

test('D7: creating a pending escrow with funded_at set is rejected by escrows_status_timestamps', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    const outcome = await insertEscrow({ chain, fundedAt: new Date().toISOString() });
    assert.equal(outcome.error.code, '23514', `expected 23514, got ${outcome.error.code}: ${outcome.error.message}`);
    assert.equal(outcome.error.constraint, 'escrows_status_timestamps');
  });
});

test('D8: an escrow whose driver and shipper are the same user is rejected 42501', async () => {
  await inTransaction(async () => {
    // A load owned by DRIVER_A with an accepted offer from DRIVER_A: the reference
    // invariant passes, so the parties invariant is the one that fires.
    const vehicle = await insertVehicle(DRIVER_A, VehicleStatus.APPROVED);
    const load = await insertLoadSeeded({ shipper: DRIVER_A });
    const offer = await insertOfferSeeded({ load, driver: DRIVER_A, vehicle, status: OfferStatus.ACCEPTED });
    const trip = await insertTripSeeded({ offer, load, driver: DRIVER_A });

    const outcome = await insertEscrow({
      chain: { load, offer, trip, vehicle, driver: DRIVER_A, shipper: DRIVER_A },
    });
    assert.equal(outcome.error.code, '42501');
    assert.ok((outcome.error.message ?? '').includes(PARTIES_MESSAGE));
  });
});

test('D9: a second escrow for the same trip is rejected 23505 on escrows_one_per_trip', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    await insertEscrowOk({ chain });
    const outcome = await insertEscrow({ chain });
    assert.equal(outcome.error.code, '23505');
    assert.equal(outcome.error.constraint, 'escrows_one_per_trip');
  });
});

test('D10: a second active escrow for the same load is rejected 23505 on escrows_one_active_per_load', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    const first = await insertEscrowOk({ chain });
    await lockEscrow(first, chain);

    // The first trip is completed, so a second trip may exist on the load, but the first
    // escrow is still locked_for_trip and therefore still active.
    await driveTrip(chain.trip, TripStatus.COMPLETED);
    await closeAcceptedOffer(chain.offer);

    const vehicleB = await insertVehicle(DRIVER_B, VehicleStatus.APPROVED);
    const offerB = await insertOfferSeeded({ load: chain.load, driver: DRIVER_B, vehicle: vehicleB, status: OfferStatus.ACCEPTED });
    const tripB = await insertTripSeeded({ offer: offerB, load: chain.load, driver: DRIVER_B });

    const outcome = await insertEscrow({
      chain: { load: chain.load, offer: offerB, trip: tripB, vehicle: vehicleB, driver: DRIVER_B, shipper: SHIPPER_OWNER },
    });
    assert.equal(outcome.error.code, '23505');
    assert.equal(outcome.error.constraint, 'escrows_one_active_per_load');
  });
});

test('D11: after the first escrow is refunded, a second escrow for the same load is accepted', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    const first = await insertEscrowOk({ chain });
    await moveEscrow(first, EscrowStatus.FUNDED);
    await driveTrip(chain.trip, TripStatus.CANCELLED);
    const refunded = await moveEscrow(first, EscrowStatus.REFUNDED);
    assert.equal(refunded.error.code, undefined, `refund failed: ${refunded.error.message}`);

    await closeAcceptedOffer(chain.offer);
    const vehicleB = await insertVehicle(DRIVER_B, VehicleStatus.APPROVED);
    const offerB = await insertOfferSeeded({ load: chain.load, driver: DRIVER_B, vehicle: vehicleB, status: OfferStatus.ACCEPTED });
    const tripB = await insertTripSeeded({ offer: offerB, load: chain.load, driver: DRIVER_B });

    const second = await insertEscrowOk({
      chain: { load: chain.load, offer: offerB, trip: tripB, vehicle: vehicleB, driver: DRIVER_B, shipper: SHIPPER_OWNER },
    });
    assert.notEqual(second, first);
    assert.equal((await escrowRow(second)).escrow_status, EscrowStatus.PENDING);
    assert.equal((await escrowRow(first)).escrow_status, EscrowStatus.REFUNDED);
  });
});

/* ------------------------------------------------------------------------- */
/* Group E — the allowed transition subset and its trip preconditions          */
/* ------------------------------------------------------------------------- */

test('E1: pending to funded stamps funded_at and nothing else', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    const id = await insertEscrowOk({ chain });
    const outcome = await moveEscrow(id, EscrowStatus.FUNDED);
    assert.equal(outcome.error.code, undefined, `fund failed: ${outcome.error.message}`);
    const row = await escrowRow(id);
    assert.equal(row.escrow_status, EscrowStatus.FUNDED);
    assert.notEqual(row.funded_at, null);
    assert.equal(row.locked_at, null);
  });
});

test('E2: funded to locked_for_trip on a started trip stamps locked_at', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    const id = await insertEscrowOk({ chain });
    await moveEscrow(id, EscrowStatus.FUNDED);
    await driveTrip(chain.trip, TripStatus.EN_ROUTE);
    const outcome = await moveEscrow(id, EscrowStatus.LOCKED_FOR_TRIP);
    assert.equal(outcome.error.code, undefined, `lock failed: ${outcome.error.message}`);
    const row = await escrowRow(id);
    assert.equal(row.escrow_status, EscrowStatus.LOCKED_FOR_TRIP);
    assert.notEqual(row.locked_at, null);
    assert.ok(String(row.locked_at) >= String(row.funded_at), 'locked_at must not precede funded_at');
  });
});

test('E3: locking on a scheduled trip is rejected 42501', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    const id = await insertEscrowOk({ chain });
    await moveEscrow(id, EscrowStatus.FUNDED);
    const outcome = await moveEscrow(id, EscrowStatus.LOCKED_FOR_TRIP);
    assert.equal(outcome.error.code, '42501');
    assert.ok((outcome.error.message ?? '').includes(LOCK_MESSAGE));
    assert.equal((await escrowRow(id)).escrow_status, EscrowStatus.FUNDED);
  });
});

test('E4: locked_for_trip to released on a completed trip stamps released_at', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    const id = await insertEscrowOk({ chain });
    await lockEscrow(id, chain);
    await driveTrip(chain.trip, TripStatus.COMPLETED);
    const outcome = await moveEscrow(id, EscrowStatus.RELEASED);
    assert.equal(outcome.error.code, undefined, `release failed: ${outcome.error.message}`);
    const row = await escrowRow(id);
    assert.equal(row.escrow_status, EscrowStatus.RELEASED);
    assert.notEqual(row.released_at, null);
    assert.ok(String(row.released_at) >= String(row.locked_at), 'released_at must not precede locked_at');
  });
});

test('E5: releasing on an arrived trip is rejected 42501', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    const id = await insertEscrowOk({ chain });
    await lockEscrow(id, chain);
    const outcome = await moveEscrow(id, EscrowStatus.RELEASED);
    assert.equal(outcome.error.code, '42501');
    assert.ok((outcome.error.message ?? '').includes(RELEASE_MESSAGE));
  });
});

test('E6: funded to refunded on a cancelled trip stamps refunded_at and leaves locked_at null', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    const id = await insertEscrowOk({ chain });
    await moveEscrow(id, EscrowStatus.FUNDED);
    await driveTrip(chain.trip, TripStatus.CANCELLED);
    const outcome = await moveEscrow(id, EscrowStatus.REFUNDED);
    assert.equal(outcome.error.code, undefined, `refund failed: ${outcome.error.message}`);
    const row = await escrowRow(id);
    assert.equal(row.escrow_status, EscrowStatus.REFUNDED);
    assert.notEqual(row.refunded_at, null);
    assert.equal(row.locked_at, null);
    assert.equal(row.disputed_at, null);
  });
});

test('E7: refunding a funded escrow on an en_route trip is rejected 42501', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    const id = await insertEscrowOk({ chain });
    await moveEscrow(id, EscrowStatus.FUNDED);
    await driveTrip(chain.trip, TripStatus.EN_ROUTE);
    const outcome = await moveEscrow(id, EscrowStatus.REFUNDED);
    assert.equal(outcome.error.code, '42501');
    assert.ok((outcome.error.message ?? '').includes(REFUND_MESSAGE));
  });
});

test('E8: locked_for_trip to disputed on a disputed trip stamps disputed_at', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    const id = await insertEscrowOk({ chain });
    await lockEscrow(id, chain);
    await driveTrip(chain.trip, TripStatus.DISPUTED);
    const outcome = await moveEscrow(id, EscrowStatus.DISPUTED);
    assert.equal(outcome.error.code, undefined, `dispute failed: ${outcome.error.message}`);
    const row = await escrowRow(id);
    assert.equal(row.escrow_status, EscrowStatus.DISPUTED);
    assert.notEqual(row.disputed_at, null);
    assert.equal(row.dispute_reason, 'seed dispute');
  });
});

test('E9: disputing without a reason is rejected by escrows_dispute_reason_required', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    const id = await insertEscrowOk({ chain });
    await lockEscrow(id, chain);
    await driveTrip(chain.trip, TripStatus.DISPUTED);
    const outcome = await run(`UPDATE public.escrows SET escrow_status = $1 WHERE id = $2`, [EscrowStatus.DISPUTED, id]);
    assert.equal(outcome.error.code, '23514');
    assert.equal(outcome.error.constraint, 'escrows_dispute_reason_required');
  });
});

test('E10: locking cannot be undone — locked_for_trip to refunded is rejected 42501', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    const id = await insertEscrowOk({ chain });
    await lockEscrow(id, chain);
    const outcome = await moveEscrow(id, EscrowStatus.REFUNDED);
    assert.equal(outcome.error.code, '42501');
    assert.ok((outcome.error.message ?? '').includes(ILLEGAL_MESSAGE));
  });
});

/* ------------------------------------------------------------------------- */
/* Group F — illegal transitions and immutability                             */
/* ------------------------------------------------------------------------- */

test('F1: pending to released is rejected 42501', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    const id = await insertEscrowOk({ chain });
    const outcome = await moveEscrow(id, EscrowStatus.RELEASED);
    assert.equal(outcome.error.code, '42501');
    assert.ok((outcome.error.message ?? '').includes(ILLEGAL_MESSAGE));
  });
});

test('F2: pending to locked_for_trip is rejected — funding cannot be skipped', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    await driveTrip(chain.trip, TripStatus.EN_ROUTE);
    const id = await insertEscrowOk({ chain });
    const outcome = await moveEscrow(id, EscrowStatus.LOCKED_FOR_TRIP);
    assert.equal(outcome.error.code, '42501');
    assert.ok((outcome.error.message ?? '').includes(ILLEGAL_MESSAGE));
  });
});

test('F3: funded to released is rejected — locking cannot be skipped', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    const id = await insertEscrowOk({ chain });
    await moveEscrow(id, EscrowStatus.FUNDED);
    await driveTrip(chain.trip, TripStatus.COMPLETED);
    const outcome = await moveEscrow(id, EscrowStatus.RELEASED);
    assert.equal(outcome.error.code, '42501');
    assert.ok((outcome.error.message ?? '').includes(ILLEGAL_MESSAGE));
  });
});

test('F4: disputed to released is rejected with the arbitrator-ruling message', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    const id = await insertEscrowOk({ chain });
    await lockEscrow(id, chain);
    await driveTrip(chain.trip, TripStatus.DISPUTED);
    await moveEscrow(id, EscrowStatus.DISPUTED);

    const outcome = await moveEscrow(id, EscrowStatus.RELEASED);
    assert.equal(outcome.error.code, '42501');
    assert.ok((outcome.error.message ?? '').includes(ARBITRATOR_MESSAGE));
    assert.equal((await escrowRow(id)).escrow_status, EscrowStatus.DISPUTED);
  });
});

test('F5: disputed to refunded is rejected with the arbitrator-ruling message', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    const id = await insertEscrowOk({ chain });
    await lockEscrow(id, chain);
    await driveTrip(chain.trip, TripStatus.DISPUTED);
    await moveEscrow(id, EscrowStatus.DISPUTED);

    const outcome = await moveEscrow(id, EscrowStatus.REFUNDED);
    assert.equal(outcome.error.code, '42501');
    assert.ok((outcome.error.message ?? '').includes(ARBITRATOR_MESSAGE));
  });
});

test('F6: a released escrow is terminal', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    const id = await insertEscrowOk({ chain });
    await lockEscrow(id, chain);
    await driveTrip(chain.trip, TripStatus.COMPLETED);
    await moveEscrow(id, EscrowStatus.RELEASED);

    for (const target of [EscrowStatus.LOCKED_FOR_TRIP, EscrowStatus.DISPUTED]) {
      const outcome = await moveEscrow(id, target);
      assert.equal(outcome.error.code, '42501', `${target} must be refused`);
      assert.ok((outcome.error.message ?? '').includes(ILLEGAL_MESSAGE));
    }
    assert.equal((await escrowRow(id)).escrow_status, EscrowStatus.RELEASED);
  });
});

test('F7: a refunded escrow is terminal', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    const id = await insertEscrowOk({ chain });
    await moveEscrow(id, EscrowStatus.FUNDED);
    await driveTrip(chain.trip, TripStatus.CANCELLED);
    await moveEscrow(id, EscrowStatus.REFUNDED);

    for (const target of [EscrowStatus.FUNDED, EscrowStatus.RELEASED]) {
      const outcome = await moveEscrow(id, target);
      assert.equal(outcome.error.code, '42501', `${target} must be refused`);
      assert.ok((outcome.error.message ?? '').includes(ILLEGAL_MESSAGE));
    }
  });
});

test('F8: every identity, party and money column is immutable after insert', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    const id = await insertEscrowOk({ chain });

    const cases: Array<[string, string, unknown[]]> = [
      ['trip_id', 'trip_id = $1', ['00000000-0000-4000-8000-000000000000']],
      ['load_id', 'load_id = $1', ['00000000-0000-4000-8000-000000000001']],
      ['driver_id', 'driver_id = $1', [DRIVER_B]],
      ['shipper_id', 'shipper_id = $1', [SHIPPER_OTHER]],
      ['gross_amount_irr', 'gross_amount_irr = $1', ['10000']],
      ['platform_fee_bps', 'platform_fee_bps = $1', [0]],
      ['tax_bps', 'tax_bps = $1', [100]],
      ['platform_fee_irr', 'platform_fee_irr = $1', ['0']],
      ['tax_on_fee_irr', 'tax_on_fee_irr = $1', ['1']],
      ['net_driver_amount_irr', 'net_driver_amount_irr = $1', ['0']],
      ['created_at', 'created_at = $1', [new Date(Date.now() - 60_000).toISOString()]],
    ];

    for (const [label, assignment, params] of cases) {
      const outcome = await updateEscrow(id, assignment, params);
      assert.equal(outcome.error.code, '42501', `${label} must be immutable, got ${outcome.error.code}`);
      assert.ok((outcome.error.message ?? '').includes(IMMUTABLE_MESSAGE), `${label}: ${outcome.error.message}`);
    }

    const currencyChange = await updateEscrow(id, 'currency = $1', ['usd']);
    assert.equal(currencyChange.error.code, '22P02', 'the single-member enum is the layer that blocks a currency change');
  });
});

test('F9: a same-status update cannot move a lifecycle timestamp', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    const id = await insertEscrowOk({ chain });
    await moveEscrow(id, EscrowStatus.FUNDED);

    const outcome = await updateEscrow(id, 'funded_at = $1', [new Date(Date.now() + 60_000).toISOString()]);
    assert.equal(outcome.error.code, '42501');
    assert.ok((outcome.error.message ?? '').includes(TIMESTAMP_MESSAGE));
  });
});

test('F10: a transition cannot supply a stamp it does not own', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    const id = await insertEscrowOk({ chain });
    await driveTrip(chain.trip, TripStatus.EN_ROUTE);

    const outcome = await run(
      `UPDATE public.escrows
          SET escrow_status = $1, locked_at = $2
        WHERE id = $3`,
      [EscrowStatus.FUNDED, new Date().toISOString(), id],
    );
    assert.equal(outcome.error.code, '42501');
    assert.ok((outcome.error.message ?? '').includes(TIMESTAMP_MESSAGE));
    assert.equal((await escrowRow(id)).escrow_status, EscrowStatus.PENDING);
  });
});

test('F11: metadata is writable while the row stays pending, and must remain an object', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    const id = await insertEscrowOk({ chain });

    const accepted = await updateEscrow(id, 'metadata = $1', [JSON.stringify({ note: 'ok' })]);
    assert.equal(accepted.error.code, undefined, `metadata write failed: ${accepted.error.message}`);
    assert.deepEqual((await escrowRow(id)).metadata, { note: 'ok' });

    const rejected = await updateEscrow(id, 'metadata = $1', [JSON.stringify(['not', 'an', 'object'])]);
    assert.equal(rejected.error.code, '23514');
    assert.equal(rejected.error.constraint, 'escrows_metadata_object');
  });
});

/* ------------------------------------------------------------------------- */
/* Group G — actor guard                                                      */
/* ------------------------------------------------------------------------- */

const JWT_ACTORS: Array<[string, string]> = [
  ['driver', DRIVER_A],
  ['shipper', SHIPPER_OWNER],
  ['ops_admin', STAFF_OPS],
  ['super_admin', STAFF_SUPER],
  ['suspended_ops_admin', STAFF_OPS_SUSPENDED],
];

test('G1: no JWT-context UPDATE reaches an escrow row — RLS filters every row before the guard', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    const id = await insertEscrowOk({ chain });

    for (const [label, actor] of JWT_ACTORS) {
      await actAs(actor, async () => {
        const outcome = await moveEscrow(id, EscrowStatus.FUNDED);
        assert.equal(outcome.error.code, undefined, `${label}: ${outcome.error.code} ${outcome.error.message}`);
        assert.equal(outcome.affected, 0, `${label} must not update any row`);
      });
    }

    assert.equal((await escrowRow(id)).escrow_status, EscrowStatus.PENDING);
  });
});

test('G2: when a row does reach the guard, every JWT actor is refused 42501 with the backend message', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    const id = await insertEscrowOk({ chain });

    for (const [label, actor] of JWT_ACTORS) {
      // An owner session bypasses RLS, so the BEFORE trigger is the layer under test.
      await db.query(`SELECT set_config('app.current_user_id', $1, true)`, [actor]);
      const outcome = await moveEscrow(id, EscrowStatus.FUNDED);
      await db.query(`SELECT set_config('app.current_user_id', '', true)`);

      assert.equal(outcome.error.code, '42501', `${label}: ${outcome.error.code} ${outcome.error.message}`);
      assert.ok((outcome.error.message ?? '').includes(BACKEND_MESSAGE), `${label}: ${outcome.error.message}`);
    }

    assert.equal((await escrowRow(id)).escrow_status, EscrowStatus.PENDING);
  });
});

test('G3: a JWT-context insert is refused with the backend message', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    await actAs(DRIVER_A, async () => {
      const outcome = await insertEscrow({ chain });
      assert.equal(outcome.error.code, '42501');
      assert.ok((outcome.error.message ?? '').includes(BACKEND_MESSAGE));
    });
  });
});

test('G4: authenticated holds SELECT only on escrows and EXECUTE on both helpers', async () => {
  const row = (
    await queryRows<{ sel: boolean; ins: boolean; upd: boolean; del: boolean }>(
      db,
      `SELECT has_table_privilege('authenticated', 'public.escrows', 'SELECT') AS sel,
              has_table_privilege('authenticated', 'public.escrows', 'INSERT') AS ins,
              has_table_privilege('authenticated', 'public.escrows', 'UPDATE') AS upd,
              has_table_privilege('authenticated', 'public.escrows', 'DELETE') AS del`,
    )
  )[0];
  assert.ok(row);
  assert.equal(row.sel, true);
  assert.equal(row.ins, false);
  assert.equal(row.upd, false);
  assert.equal(row.del, false);

  for (const signature of ['public.tld_escrow_trip_matches(uuid, uuid, uuid, uuid)', 'public.tld_trip_status_for_escrow(uuid)']) {
    assert.equal(
      await column(`SELECT has_function_privilege('authenticated', $1::regprocedure, 'EXECUTE')`, [signature]),
      'true',
      `${signature} must be executable by authenticated`,
    );
  }
});

test('G5: PUBLIC holds no privilege on escrows and cannot execute the four new functions', async () => {
  const row = (
    await queryRows<{ sel: boolean; ins: boolean; upd: boolean; del: boolean }>(
      db,
      `SELECT has_table_privilege('public', 'public.escrows', 'SELECT') AS sel,
              has_table_privilege('public', 'public.escrows', 'INSERT') AS ins,
              has_table_privilege('public', 'public.escrows', 'UPDATE') AS upd,
              has_table_privilege('public', 'public.escrows', 'DELETE') AS del`,
    )
  )[0];
  assert.ok(row);
  assert.equal(row.sel, false);
  assert.equal(row.ins, false);
  assert.equal(row.upd, false);
  assert.equal(row.del, false);

  for (const signature of [
    'public.tld_escrow_trip_matches(uuid, uuid, uuid, uuid)',
    'public.tld_trip_status_for_escrow(uuid)',
    'public.tld_escrow_assert_invariants()',
    'public.tld_escrow_guard_write()',
  ]) {
    assert.equal(
      await column(`SELECT has_function_privilege('public', $1::regprocedure, 'EXECUTE')`, [signature]),
      'false',
      `${signature} must not be executable by PUBLIC`,
    );
  }
});

test('G6: the service-role/backend context performs the same transition the guard refused', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    const id = await insertEscrowOk({ chain });
    const outcome = await moveEscrow(id, EscrowStatus.FUNDED);
    assert.equal(outcome.error.code, undefined, `backend fund failed: ${outcome.error.message}`);
    assert.equal((await escrowRow(id)).escrow_status, EscrowStatus.FUNDED);
  });
});

/* ------------------------------------------------------------------------- */
/* Group H — visibility and recursion                                         */
/* ------------------------------------------------------------------------- */

async function visibleEscrowIds(): Promise<string[]> {
  const rows = await queryRows<{ id: string }>(db, 'SELECT id FROM public.escrows ORDER BY id');
  return rows.map((row) => row.id);
}

test('H1: DRIVER_A sees the escrow on its own trip', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    const id = await insertEscrowOk({ chain });
    await actAs(DRIVER_A, async () => {
      assert.deepEqual(await visibleEscrowIds(), [id]);
    });
  });
});

test('H2: DRIVER_B sees none of DRIVER_A\u2019s escrows', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    await insertEscrowOk({ chain });
    await actAs(DRIVER_B, async () => {
      assert.deepEqual(await visibleEscrowIds(), []);
    });
  });
});

test('H3: SHIPPER_OWNER sees the escrow on its own load', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    const id = await insertEscrowOk({ chain });
    await actAs(SHIPPER_OWNER, async () => {
      assert.deepEqual(await visibleEscrowIds(), [id]);
    });
  });
});

test('H4: SHIPPER_OTHER sees none of them', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    await insertEscrowOk({ chain });
    await actAs(SHIPPER_OTHER, async () => {
      assert.deepEqual(await visibleEscrowIds(), []);
    });
  });
});

test('H5: ops, super and finance staff see every escrow; a suspended admin sees none', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    const id = await insertEscrowOk({ chain });

    for (const staff of [STAFF_OPS, STAFF_SUPER, STAFF_FINANCE, STAFF_ARBITRATOR]) {
      await actAs(staff, async () => {
        assert.deepEqual(await visibleEscrowIds(), [id], `${staff} must see the escrow`);
      });
    }

    await actAs(STAFF_OPS_SUSPENDED, async () => {
      assert.deepEqual(await visibleEscrowIds(), [], 'a suspended admin must see nothing');
    });
  });
});

test('H6: a shipper with pending KYC and a suspended shipper see none of them', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    await insertEscrowOk({ chain });
    for (const user of [SHIPPER_PENDING_KYC, SHIPPER_SUSPENDED]) {
      await actAs(user, async () => {
        assert.deepEqual(await visibleEscrowIds(), [], `${user} must see nothing`);
      });
    }
  });
});

test('H7: every escrow, trip, offer and load SELECT completes without 42P17', async () => {
  await inTransaction(async () => {
    const chain = await seedChain();
    const id = await insertEscrowOk({ chain });
    await lockEscrow(id, chain);

    for (const user of [DRIVER_A, SHIPPER_OWNER, STAFF_OPS, STAFF_ARBITRATOR, SHIPPER_OTHER]) {
      await actAs(user, async () => {
        for (const statement of [
          'SELECT id FROM public.escrows',
          'SELECT id FROM public.trips',
          'SELECT id FROM public.offers',
          'SELECT id FROM public.loads',
        ]) {
          const outcome = await run(statement);
          assert.equal(outcome.error.code, undefined, `${statement} as ${user}: ${outcome.error.code} ${outcome.error.message}`);
        }
      });
    }
  });
});

test('H8: no escrow policy names public.trips or public.offers', async () => {
  const rows = await queryRows<{ policyname: string; qual: string | null }>(
    db,
    `SELECT policyname, qual FROM pg_policies WHERE schemaname = 'public' AND tablename = 'escrows'`,
  );
  for (const row of rows) {
    const text = row.qual ?? '';
    assert.equal(/public\.trips|public\.offers|from trips|from offers/i.test(text), false, `${row.policyname}: ${text}`);
  }
});

test('H9: row level security is enabled and no policy is permissive FOR ALL', async () => {
  assert.equal(await column(`SELECT relrowsecurity FROM pg_class WHERE oid = 'public.escrows'::regclass`), 'true');
  const rows = await queryRows<{ cmd: string }>(
    db,
    `SELECT cmd FROM pg_policies WHERE schemaname = 'public' AND tablename = 'escrows'`,
  );
  assert.equal(rows.length, 3);
  for (const row of rows) {
    assert.equal(row.cmd, 'SELECT');
  }
});

/* ------------------------------------------------------------------------- */
/* Group I — policy set, comments and authority                               */
/* ------------------------------------------------------------------------- */

test('I1: the three policy names are the expected ones', async () => {
  const rows = await queryRows<{ policyname: string }>(
    db,
    `SELECT policyname FROM pg_policies
      WHERE schemaname = 'public' AND tablename = 'escrows' ORDER BY 1`,
  );
  assert.deepEqual(rows.map((row) => row.policyname), [
    'escrows_select_driver_own',
    'escrows_select_shipper_own',
    'escrows_select_staff',
  ]);
});

test('I2: there is no INSERT, UPDATE or DELETE policy on escrows', async () => {
  assert.equal(
    await column(`
      SELECT count(*) FROM pg_policies
       WHERE schemaname = 'public' AND tablename = 'escrows' AND cmd <> 'SELECT'
    `),
    '0',
  );
});

test('I3: the guard comment keeps its reserved bypass sentence', async () => {
  const comment = await column(`
    SELECT obj_description(p.oid, 'pg_proc')
      FROM pg_proc p WHERE p.oid = 'public.tld_escrow_guard_write()'::regprocedure
  `);
  for (const phrase of GUARD_COMMENT) {
    assert.ok(comment.includes(phrase), `guard comment must contain "${phrase}", got: ${comment}`);
  }
});

test('I4: the invariant trigger comment states that it has no bypass', async () => {
  const comment = await column(`
    SELECT obj_description(p.oid, 'pg_proc')
      FROM pg_proc p WHERE p.oid = 'public.tld_escrow_assert_invariants()'::regprocedure
  `);
  for (const phrase of ASSERT_COMMENT) {
    assert.ok(comment.includes(phrase), `assert comment must contain "${phrase}", got: ${comment}`);
  }
});

test('I5: the table comment records that no ledger is stored here', async () => {
  const comment = await column(`SELECT obj_description('public.escrows'::regclass, 'pg_class')`);
  assert.ok(comment.includes('One escrow per trip'), comment);
  assert.ok(comment.toLowerCase().includes('ledger'), 'the table comment must say this table stores no ledger entries');
});

test('I6: the ledger enums remain unused by any table column', async () => {
  const rows = await queryRows<{ table_name: string; column_name: string }>(
    db,
    `SELECT c.relname AS table_name, a.attname AS column_name
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_type t ON t.oid = a.atttypid
      WHERE a.attnum > 0 AND NOT a.attisdropped
        AND t.typname IN ('ledger_entry_type', 'ledger_account_code')`,
  );
  assert.deepEqual(rows, [], 'no table may use a ledger enum yet');
});

test('I7: the four new functions have the documented security posture', async () => {
  const rows = await queryRows<{ proname: string; secdef: boolean; config: string[] | null }>(
    db,
    `SELECT p.proname, p.prosecdef AS secdef, p.proconfig AS config
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname IN
        ('tld_escrow_trip_matches', 'tld_trip_status_for_escrow',
         'tld_escrow_assert_invariants', 'tld_escrow_guard_write')
      ORDER BY 1`,
  );
  assert.equal(rows.length, 4);
  for (const row of rows) {
    assert.equal(row.secdef, true, `${row.proname} must be SECURITY DEFINER`);
    assert.deepEqual(row.config, ['search_path=public'], `${row.proname} must pin search_path`);
  }
});

test('I8: the escrow table is not referenced from the trips, offers or loads policies', async () => {
  const rows = await queryRows<{ tablename: string; policyname: string }>(
    db,
    `SELECT tablename, policyname FROM pg_policies
      WHERE schemaname = 'public' AND tablename IN ('trips', 'offers', 'loads')
        AND (coalesce(qual, '') || coalesce(with_check, '')) ~ 'escrows'`,
  );
  assert.deepEqual(rows, []);
});
