import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import type { PGlite } from '@electric-sql/pglite';
import {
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
 * Migration #10: trips table and guarded trip lifecycle foundation.
 *
 * engine: local in-process PGlite/WASM — auth schema is a stub, not real Supabase auth.
 * Every behavioural case runs BEGIN ... ROLLBACK, seeds in owner context before
 * SET LOCAL ROLE, and uses transaction-local set_config. A raise aborts the
 * transaction, so a case that needs another statement after an expected error
 * rolls back to a SAVEPOINT first. auth.uid() reads app.current_user_id from
 * helpers/auth-stub.sql, which is test-only and never deployed.
 *
 * Every behavioural result below is a PGlite/WASM approximation with the stub
 * auth schema; it is not real Supabase JWT-backed RLS.
 *
 * Catalog comparisons (#1–#10 vs #1–#9) use a second throwaway database built from
 * the nine pinned filenames. That database is never closed inside this process:
 * a second PGlite instance closed in the same Node process can abort Node 24.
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

const EXPECTED_MIGRATIONS_NINE = [
  MIGRATION_01,
  MIGRATION_02,
  MIGRATION_03,
  MIGRATION_04,
  MIGRATION_05,
  MIGRATION_06,
  MIGRATION_07,
  MIGRATION_08,
  MIGRATION_09,
];

const EXPECTED_MIGRATIONS_TEN = [...EXPECTED_MIGRATIONS_NINE, MIGRATION_10];

/** sha256 of each migration file, pinned at the moment Migration #10 was added. */
const MIGRATION_SHA256: Record<string, string> = {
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
};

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

const CLIENT_INSERT_MESSAGE = 'trips are created only by the backend after offer acceptance';
const IMMUTABLE_MESSAGE = 'trip identity, parties and schedule are immutable in client context';
const COMPLETION_MESSAGE = 'trip completion is backend-controlled until proof-of-delivery exists';
const METADATA_MESSAGE = 'trip metadata is backend-controlled';
const LIFECYCLE_MESSAGE = 'trip lifecycle timestamps are system-managed';
const DRIVER_MESSAGE = 'drivers may start, arrive, cancel before pickup, or dispute an active trip';
const SHIPPER_MESSAGE = 'shippers may cancel before pickup or dispute an active trip';
const STAFF_MESSAGE = 'staff may only cancel or mark trips disputed in this phase';
const ROLE_MESSAGE = 'trip writes are not allowed for this role';
const OFFER_MATCH_MESSAGE = 'must reference an accepted offer matching offer_id, load_id and driver_id';

const GUARD_COMMENT = [
  'Guards every JWT-context write to public.trips',
  'auth.uid() IS NULL, which is the service-role/backend context',
  'keep that bypass as the first executable statement',
  'per-role transition matrix',
  'Migration #10',
];

const ASSERT_COMMENT = [
  'Asserts that a trip references an accepted offer',
  'intentionally has no auth.uid() bypass',
];

const TRIP_COLUMNS = [
  ['id', 'uuid'],
  ['offer_id', 'uuid'],
  ['load_id', 'uuid'],
  ['driver_id', 'uuid'],
  ['trip_status', 'trip_status'],
  ['scheduled_at', 'timestamptz'],
  ['en_route_at', 'timestamptz'],
  ['arrived_at', 'timestamptz'],
  ['completed_at', 'timestamptz'],
  ['cancelled_at', 'timestamptz'],
  ['disputed_at', 'timestamptz'],
  ['cancellation_reason', 'text'],
  ['dispute_reason', 'text'],
  ['created_at', 'timestamptz'],
  ['updated_at', 'timestamptz'],
  ['metadata', 'jsonb'],
] as const;

const NAMED_CHECKS = [
  'trips_metadata_object',
  'trips_cancellation_reason_nonempty',
  'trips_dispute_reason_nonempty',
  'trips_scheduled_timestamp_order',
  'trips_en_route_timestamp_consistency',
  'trips_arrived_timestamp_consistency',
  'trips_completed_timestamp_consistency',
  'trips_cancelled_timestamp_consistency',
  'trips_disputed_timestamp_consistency',
  'trips_timeline_order',
  'trips_cancelled_reason_required',
  'trips_dispute_reason_required',
];

const TRIP_POLICY_NAMES = [
  'trips_select_driver_own',
  'trips_select_shipper_load',
  'trips_select_staff',
  'trips_update_driver_own',
  'trips_update_shipper_load',
  'trips_update_staff',
];

const TRIP_INDEX_NAMES = [
  'trips_driver_id_idx',
  'trips_load_id_idx',
  'trips_offer_id_idx',
  'trips_one_active_per_load',
  'trips_one_per_offer',
  'trips_pkey',
  'trips_status_idx',
];

const TRIP_TRIGGER_NAMES = [
  'tld_trips_assert_offer_match',
  'tld_trips_guard_write',
  'trips_updated_at',
];

const NEW_HELPER_NAMES = [
  'tld_current_user_is_trip_driver',
  'tld_offer_is_accepted_for_trip',
  'tld_trips_assert_offer_match',
  'tld_trips_guard_write',
];

const FORBIDDEN_TABLE_PATTERN =
  /escrow|ledger|wallet|settlement|payout|proof|pod|delivery|location|tracking|document|dispute/i;

/** Pinned engine label printed by every behavioural message. */
const APPROXIMATION = 'PGlite/WASM approximation with stub auth; not real Supabase JWT-backed RLS.';

let db: PGlite;
let baseline: PGlite;
let vehicleA: string;
let vehicleB: string;
let vehicleP: string;
let vehicleS: string;

/* ------------------------------------------------------------------------- */
/* Transaction helpers                                                        */
/* ------------------------------------------------------------------------- */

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
    // before handing control back to the caller.
    await db.exec('RESET ROLE');
  }
}

interface QueryOutcome {
  affected: number;
  error: { code?: string; message?: string };
}

/**
 * Runs a statement and reports rowcount plus SQLSTATE instead of throwing.
 * A raise rolls back to a SAVEPOINT, so the enclosing case can keep going.
 */
let runSavepoints = 0;

async function run(sql: string, params: unknown[] = []): Promise<QueryOutcome> {
  let error: { code?: string; message?: string } = {};
  let count = 0;
  const savepoint = `tld_run_${++runSavepoints}`;
  await db.exec(`SAVEPOINT ${savepoint}`);
  try {
    const result = await db.query(sql, params);
    count = result.affectedRows ?? 0;
  } catch (caught) {
    const pgError = caught as { code?: string; message?: string };
    error = { code: pgError.code, message: pgError.message };
    await db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
    await db.exec(`RELEASE SAVEPOINT ${savepoint}`);
    return { affected: count, error };
  }
  await db.exec(`RELEASE SAVEPOINT ${savepoint}`);
  return { affected: count, error };
}

async function expectError(
  operation: () => Promise<unknown>,
  code: string,
  messagePart?: string,
): Promise<string> {
  await assert.rejects(operation, (error: unknown) => {
    const pgError = error as { code?: string; message?: string };
    assert.equal(pgError.code, code, `expected SQLSTATE ${code}, got ${pgError.code}: ${pgError.message}`);
    if (messagePart) {
      assert.ok(
        (pgError.message ?? '').includes(messagePart),
        `expected message to contain "${messagePart}", got: ${pgError.message}`,
      );
    }
    return true;
  });
  return 'rejected';
}

async function column(sql: string, params: unknown[] = []): Promise<string> {
  const rows = await queryRows<Record<string, unknown>>(db, sql, params);
  const row = rows[0];
  if (!row) return '';
  const first = Object.values(row)[0];
  return first === null || first === undefined ? '' : String(first);
}

async function tripRow(id: string): Promise<Record<string, unknown>> {
  const rows = await queryRows<Record<string, unknown>>(db, 'SELECT * FROM public.trips WHERE id = $1', [id]);
  const row = rows[0];
  assert.ok(row, `trip ${id} must exist`);
  return row;
}

async function sqlStateOf(operation: () => Promise<unknown>): Promise<string> {
  let code = 'none';
  await db.exec('SAVEPOINT probe');
  try {
    await operation();
  } catch (caught) {
    code = (caught as { code?: string }).code ?? 'unknown';
  } finally {
    await db.exec('ROLLBACK TO SAVEPOINT probe');
  }
  return code;
}

/* ------------------------------------------------------------------------- */
/* Seeds                                                                      */
/* ------------------------------------------------------------------------- */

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

async function insertVehicle(owner: string, status: VehicleStatus, plate: string): Promise<string> {
  const rows = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.vehicles
       (owner_id, vehicle_type, vehicle_status, plate_text, plate_normalized,
        plate_type, plate_background_color, vehicle_documents_verified)
     VALUES ($1, 'truck_10w', $2, $3, $4, 'public', 'yellow', $5)
     RETURNING id`,
    [owner, status, plate, plate.toUpperCase(), status === VehicleStatus.APPROVED],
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

interface TripSeedOptions {
  status?: TripStatus;
  scheduledAt?: Date;
}

/** Owner-context trip insert: the guard bypasses, the offer-match trigger still runs. */
async function insertTripSeeded(options: {
  offer: string;
  load: string;
  driver: string;
  status?: TripStatus;
  scheduledAt?: Date;
}): Promise<string> {
  const status = options.status ?? TripStatus.SCHEDULED;
  const scheduledAt = options.scheduledAt ?? new Date(Date.now() - 3_600_000);
  const enRouteAt =
    status === TripStatus.EN_ROUTE ? new Date(scheduledAt.getTime() + 600_000) : null;
  const arrivedAt =
    status === TripStatus.ARRIVED
      ? new Date(scheduledAt.getTime() + 1_200_000)
      : null;
  const completedAt =
    status === TripStatus.COMPLETED ? new Date(scheduledAt.getTime() + 2_400_000) : null;
  const cancelledAt =
    status === TripStatus.CANCELLED ? new Date(scheduledAt.getTime() + 600_000) : null;
  const disputedAt =
    status === TripStatus.DISPUTED ? new Date(scheduledAt.getTime() + 600_000) : null;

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
      enRouteAt?.toISOString() ?? null,
      arrivedAt?.toISOString() ?? null,
      completedAt?.toISOString() ?? null,
      cancelledAt?.toISOString() ?? null,
      disputedAt?.toISOString() ?? null,
      status === TripStatus.CANCELLED ? 'seed cancellation' : null,
      status === TripStatus.DISPUTED ? 'seed dispute' : null,
    ],
  );
  const id = rows[0]?.id;
  assert.ok(id, 'seed trip insert must return an id');
  return id;
}

/** A fresh posted load with one accepted offer and a scheduled trip on it. */
async function seedScheduledTrip(options: {
  driver?: string;
  vehicle?: string;
  shipper?: string;
} = {}): Promise<{ load: string; offer: string; trip: string }> {
  const load = await insertLoadSeeded({ shipper: options.shipper ?? SHIPPER_OWNER });
  const offer = await insertOfferSeeded({
    load,
    driver: options.driver ?? DRIVER_A,
    vehicle: options.vehicle ?? vehicleA,
    status: OfferStatus.ACCEPTED,
  });
  const trip = await insertTripSeeded({
    offer,
    load,
    driver: options.driver ?? DRIVER_A,
  });
  return { load, offer, trip };
}

/** Owner-context status move that supplies the stamps the CHECK constraints require. */
async function ownerMove(trip: string, status: TripStatus): Promise<void> {
  if (status === TripStatus.EN_ROUTE) {
    await db.query(
      `UPDATE public.trips
          SET trip_status = 'en_route', en_route_at = scheduled_at + interval '5 minutes'
        WHERE id = $1`,
      [trip],
    );
    return;
  }
  if (status === TripStatus.ARRIVED) {
    await db.query(
      `UPDATE public.trips
          SET trip_status = 'arrived', en_route_at = scheduled_at + interval '5 minutes',
              arrived_at = scheduled_at + interval '10 minutes'
        WHERE id = $1`,
      [trip],
    );
    return;
  }
  throw new Error(`ownerMove does not support ${status}`);
}

/* ------------------------------------------------------------------------- */
/* Catalog snapshots                                                          */
/* ------------------------------------------------------------------------- */

async function policySet(database: PGlite, table: string): Promise<string[]> {
  const rows = await queryRows<{ line: string }>(
    database,
    `SELECT policyname || '|' || cmd || '|' || COALESCE(qual, '') || '|' || COALESCE(with_check, '') AS line
       FROM pg_policies WHERE schemaname = 'public' AND tablename = $1 ORDER BY 1`,
    [table],
  );
  return rows.map((r) => r.line);
}

async function triggerSet(database: PGlite, table: string): Promise<string[]> {
  const rows = await queryRows<{ line: string }>(
    database,
    `SELECT pg_get_triggerdef(g.oid) AS line
       FROM pg_trigger g JOIN pg_class c ON c.oid = g.tgrelid
      WHERE c.oid = $1::regclass AND NOT g.tgisinternal ORDER BY 1`,
    [`public.${table}`],
  );
  return rows.map((r) => r.line);
}

async function indexSet(database: PGlite, table: string): Promise<string[]> {
  const rows = await queryRows<{ line: string }>(
    database,
    `SELECT indexname || '|' || indexdef FROM pg_indexes
      WHERE schemaname = 'public' AND tablename = $1 ORDER BY 1`,
    [table],
  );
  return rows.map((r) => r.line);
}

async function constraintSet(database: PGlite, table: string): Promise<string[]> {
  const rows = await queryRows<{ line: string }>(
    database,
    `SELECT con.conname || '|' || con.contype::text || '|' || pg_get_constraintdef(con.oid) AS line
       FROM pg_constraint con
      WHERE con.conrelid = $1::regclass ORDER BY 1`,
    [`public.${table}`],
  );
  return rows.map((r) => r.line);
}

async function functionNames(database: PGlite): Promise<string[]> {
  const rows = await queryRows<{ proname: string }>(
    database,
    `SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname LIKE 'tld\\_%' ORDER BY 1`,
  );
  return rows.map((r) => r.proname);
}

interface FunctionFacts {
  returns: string;
  securityDefiner: boolean;
  searchPath: string | null;
  publicExecutable: boolean;
  authenticatedExecutable: boolean;
}

async function functionFacts(database: PGlite, signature: string): Promise<FunctionFacts> {
  const rows = await queryRows<{
    returns: string;
    secdef: boolean;
    config: string[] | null;
    pubexec: boolean;
    authexec: boolean;
  }>(
    database,
    `SELECT pg_get_function_result(p.oid) AS returns,
            p.prosecdef AS secdef,
            p.proconfig AS config,
            has_function_privilege('public', p.oid, 'EXECUTE') AS pubexec,
            has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authexec
       FROM pg_proc p WHERE p.oid = $1::regprocedure`,
    [signature],
  );
  const row = rows[0];
  assert.ok(row, `function ${signature} must exist`);
  const searchPath = (row.config ?? []).find((entry) => entry.startsWith('search_path=')) ?? null;
  return {
    returns: row.returns,
    securityDefiner: row.secdef,
    searchPath,
    publicExecutable: row.pubexec,
    authenticatedExecutable: row.authexec,
  };
}

let baselineLoadPolicies: string[];
let baselineLoadTriggers: string[];
let baselineOfferPolicies: string[];
let baselineOfferTriggers: string[];
let baselineOfferIndexes: string[];
let baselineOfferConstraints: string[];
let appliedMigrations: string[];

before(async () => {
  db = await createDatabase();
  await applySqlFixture(db, 'auth-stub.sql');

  baseline = await createDatabase();
  await applySqlFixture(baseline, 'auth-stub.sql');
  const baselineApplied = await applyMigrations(baseline, { only: EXPECTED_MIGRATIONS_NINE });
  assert.deepEqual(baselineApplied, EXPECTED_MIGRATIONS_NINE, 'baseline database must hold exactly Migrations #1 to #9');
  baselineLoadPolicies = await policySet(baseline, 'loads');
  baselineLoadTriggers = await triggerSet(baseline, 'loads');
  baselineOfferPolicies = await policySet(baseline, 'offers');
  baselineOfferTriggers = await triggerSet(baseline, 'offers');
  baselineOfferIndexes = await indexSet(baseline, 'offers');
  baselineOfferConstraints = await constraintSet(baseline, 'offers');

  const firstNine = await applyMigrations(db, { only: EXPECTED_MIGRATIONS_NINE });
  assert.deepEqual(firstNine, EXPECTED_MIGRATIONS_NINE);
  // #10 applies once, then twice: every object must be re-creatable.
  await applyMigrations(db, { only: [MIGRATION_10] });
  await applyMigrations(db, { only: [MIGRATION_10] });
  appliedMigrations = [...firstNine, MIGRATION_10];

  console.log(`engine: local in-process PGlite/WASM — auth schema is a stub, not real Supabase auth`);
  console.log(APPROXIMATION);
  console.log('version:', await column('SELECT version()'));
  console.log('migrations applied:', appliedMigrations.join(', '));

  await db.exec(`GRANT USAGE ON SCHEMA public TO ${TEST_ROLE};
    GRANT SELECT, INSERT, UPDATE, DELETE
      ON public.users, public.kyc_records, public.vehicles, public.trailers
      TO ${TEST_ROLE};
    GRANT SELECT, INSERT, UPDATE ON public.loads TO ${TEST_ROLE};
    GRANT SELECT, INSERT, UPDATE ON public.offers TO ${TEST_ROLE};
    GRANT SELECT, UPDATE ON public.trips TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_current_user_role() TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_current_user_role_status() TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_current_user_has_approved_kyc() TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_user_is_active_approved_shipper(uuid) TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_user_owns_load(uuid) TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_load_accepts_offers(uuid) TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_offer_is_accepted_for_trip(uuid, uuid, uuid) TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_current_user_is_trip_driver(uuid) TO ${TEST_ROLE};
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        CREATE ROLE anon NOLOGIN;
      END IF;
    END;
    $$;`);

  await insertUser({ id: DRIVER_A, phone: '09120000001', role: UserRole.DRIVER });
  await insertUser({ id: DRIVER_B, phone: '09120000002', role: UserRole.DRIVER });
  await insertUser({ id: DRIVER_PENDING_KYC, phone: '09120000003', role: UserRole.DRIVER });
  await insertUser({ id: DRIVER_SUSPENDED, phone: '09120000004', role: UserRole.DRIVER, status: UserRoleStatus.SUSPENDED });
  await insertUser({ id: SHIPPER_OWNER, phone: '09120000005', role: UserRole.INDIVIDUAL_SHIPPER });
  await insertUser({ id: SHIPPER_OTHER, phone: '09120000006', role: UserRole.COMPANY_SHIPPER });
  await insertUser({ id: SHIPPER_PENDING_KYC, phone: '09120000007', role: UserRole.INDIVIDUAL_SHIPPER });
  await insertUser({ id: SHIPPER_SUSPENDED, phone: '09120000008', role: UserRole.COMPANY_SHIPPER, status: UserRoleStatus.SUSPENDED });
  await insertUser({ id: STAFF_OPS, phone: '09120000009', role: UserRole.OPS_ADMIN });
  await insertUser({ id: STAFF_SUPER, phone: '09120000010', role: UserRole.SUPER_ADMIN });
  await insertUser({ id: STAFF_FINANCE, phone: '09120000011', role: UserRole.FINANCE_ADMIN });
  await insertUser({ id: STAFF_ARBITRATOR, phone: '09120000012', role: UserRole.DISPUTE_ARBITRATOR });
  await insertUser({ id: STAFF_OPS_SUSPENDED, phone: '09120000013', role: UserRole.OPS_ADMIN, status: UserRoleStatus.SUSPENDED });

  for (const uid of [DRIVER_A, DRIVER_B, DRIVER_SUSPENDED, SHIPPER_OWNER, SHIPPER_OTHER, SHIPPER_SUSPENDED]) {
    await insertKyc(uid, KycStatus.APPROVED);
  }
  await insertKyc(DRIVER_PENDING_KYC, KycStatus.PENDING);
  await insertKyc(SHIPPER_PENDING_KYC, KycStatus.PENDING);

  vehicleA = await insertVehicle(DRIVER_A, VehicleStatus.APPROVED, '11A11111');
  vehicleB = await insertVehicle(DRIVER_B, VehicleStatus.APPROVED, '22B11111');
  vehicleP = await insertVehicle(DRIVER_PENDING_KYC, VehicleStatus.APPROVED, '33C11111');
  vehicleS = await insertVehicle(DRIVER_SUSPENDED, VehicleStatus.APPROVED, '44D11111');
});

after(async () => {
  await db.close();
});

/* ------------------------------------------------------------------------- */
/* Group A: application and isolation                                         */
/* ------------------------------------------------------------------------- */

test('A1: pinned migration list ends at Migration #10 and every pinned hash matches', async () => {
  const available = listMigrations();
  assert.ok(available.length >= 10, 'this suite expects at least Migrations #1 to #10');
  assert.deepEqual(available.slice(0, 10), EXPECTED_MIGRATIONS_TEN, 'Migrations #1 to #10 must be the first ten migration files');
  assert.deepEqual(appliedMigrations, EXPECTED_MIGRATIONS_TEN);

  for (const name of EXPECTED_MIGRATIONS_TEN) {
    assert.equal(sha256OfMigration(name), MIGRATION_SHA256[name], `pinned sha256 mismatch for ${name}`);
  }
});

test('A2: applying Migration #10 twice is idempotent', async () => {
  assert.equal(appliedMigrations.filter((name) => name === MIGRATION_10).length, 1);
  const policies = await queryRows<{ n: number }>(
    db,
    "SELECT count(*)::int AS n FROM pg_policies WHERE schemaname = 'public' AND tablename = 'trips'",
  );
  const triggers = await queryRows<{ n: number }>(
    db,
    `SELECT count(*)::int AS n FROM pg_trigger g JOIN pg_class c ON c.oid = g.tgrelid
      WHERE c.oid = 'public.trips'::regclass AND NOT g.tgisinternal`,
  );
  assert.equal(policies[0]?.n, 6, 'a second application must not duplicate trips policies');
  assert.equal(triggers[0]?.n, 3, 'a second application must not duplicate trips triggers');
  assert.equal((await functionNames(db)).length, 18, 'a second application must not duplicate functions');
});

test('A3: the applied filename list is exactly Migrations #1 to #10', async () => {
  assert.deepEqual(appliedMigrations, EXPECTED_MIGRATIONS_TEN);
  assert.deepEqual(listMigrations().slice(0, 10), EXPECTED_MIGRATIONS_TEN);
});

test('A4: public.trips exists as a table', async () => {
  const rows = await queryRows<{ table_type: string }>(
    db,
    `SELECT table_type FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = 'trips'`,
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.table_type, 'BASE TABLE');
});

test('A5: no escrow, ledger, dispute, wallet, POD, location, document or settlement table exists', async () => {
  const rows = await queryRows<{ relname: string }>(
    db,
    `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') ORDER BY 1`,
  );
  const offending = rows.map((r) => r.relname).filter((name) => FORBIDDEN_TABLE_PATTERN.test(name));
  assert.deepEqual(offending, []);
});

test('A6: the public table list is exactly users, kyc_records, vehicles, trailers, loads, offers, trips', async () => {
  const rows = await queryRows<{ relname: string }>(
    db,
    `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r' ORDER BY 1`,
  );
  assert.deepEqual(
    rows.map((r) => r.relname),
    ['kyc_records', 'loads', 'offers', 'trailers', 'trips', 'users', 'vehicles'],
  );
});

test('A7: loads policy and trigger sets are byte-identical to a #1-#9 database', async () => {
  assert.deepEqual(await policySet(db, 'loads'), baselineLoadPolicies);
  assert.deepEqual(await triggerSet(db, 'loads'), baselineLoadTriggers);
});

test('A8: offers policy, trigger, index and constraint sets are byte-identical to a #1-#9 database', async () => {
  assert.deepEqual(await policySet(db, 'offers'), baselineOfferPolicies);
  assert.deepEqual(await triggerSet(db, 'offers'), baselineOfferTriggers);
  assert.deepEqual(await indexSet(db, 'offers'), baselineOfferIndexes);
  assert.deepEqual(await constraintSet(db, 'offers'), baselineOfferConstraints);
});

test('A9: public tld_% function count is 18 and the four new names are exactly the trips set', async () => {
  const names = await functionNames(db);
  const before9 = await functionNames(baseline);
  assert.equal(names.length, 18);
  assert.equal(before9.length, 14);
  const added = names.filter((name) => !before9.includes(name)).sort();
  assert.deepEqual(added, NEW_HELPER_NAMES);
  assert.deepEqual(
    names.filter((name) => before9.includes(name)),
    before9,
    'no pre-existing function may be dropped or renamed',
  );
});

test('A10: no policy was added to users, kyc_records, vehicles, trailers, loads or offers', async () => {
  for (const table of ['users', 'kyc_records', 'vehicles', 'trailers', 'loads', 'offers']) {
    assert.deepEqual(await policySet(db, table), await policySet(baseline, table), `policies changed on ${table}`);
  }
});

/* ------------------------------------------------------------------------- */
/* Group B: structure                                                         */
/* ------------------------------------------------------------------------- */

test('B1: trips has exactly 16 columns in the specified order with the specified udt_name values', async () => {
  const rows = await queryRows<{ column_name: string; udt_name: string; ordinal: number; nullable: string }>(
    db,
    `SELECT column_name, udt_name, ordinal_position AS ordinal, is_nullable AS nullable
       FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'trips'
      ORDER BY ordinal_position`,
  );
  assert.deepEqual(
    rows.map((r) => [r.column_name, r.udt_name]),
    TRIP_COLUMNS.map(([name, type]) => [name, type]),
  );
  const nullable = rows.filter((r) => r.nullable === 'YES').map((r) => r.column_name);
  assert.deepEqual(nullable, [
    'en_route_at',
    'arrived_at',
    'completed_at',
    'cancelled_at',
    'disputed_at',
    'cancellation_reason',
    'dispute_reason',
  ]);
});

test("B2: offer_id, load_id and driver_id are foreign keys with confdeltype 'r'", async () => {
  const rows = await queryRows<{ conname: string; confdeltype: string; def: string }>(
    db,
    `SELECT con.conname, con.confdeltype::text AS confdeltype, pg_get_constraintdef(con.oid) AS def
       FROM pg_constraint con
      WHERE con.conrelid = 'public.trips'::regclass AND con.contype = 'f' ORDER BY 1`,
  );
  assert.deepEqual(rows.map((r) => r.conname), [
    'trips_driver_id_fkey',
    'trips_load_id_fkey',
    'trips_offer_id_fkey',
  ]);
  for (const row of rows) {
    assert.equal(row.confdeltype, 'r', `${row.conname}: ${row.def}`);
    assert.match(row.def, /ON DELETE RESTRICT/);
  }
});

test('B3: trip_status is public.trip_status, NOT NULL, default scheduled', async () => {
  const rows = await queryRows<{ udt_schema: string; udt_name: string; column_default: string; is_nullable: string }>(
    db,
    `SELECT udt_schema, udt_name, column_default, is_nullable
       FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'trips' AND column_name = 'trip_status'`,
  );
  assert.deepEqual(rows[0], {
    udt_schema: 'public',
    udt_name: 'trip_status',
    column_default: "'scheduled'::trip_status",
    is_nullable: 'NO',
  });
});

test("B4: metadata is jsonb NOT NULL default '{}'::jsonb", async () => {
  const rows = await queryRows<{ udt_name: string; column_default: string; is_nullable: string }>(
    db,
    `SELECT udt_name, column_default, is_nullable FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'trips' AND column_name = 'metadata'`,
  );
  assert.deepEqual(rows[0], {
    udt_name: 'jsonb',
    column_default: "'{}'::jsonb",
    is_nullable: 'NO',
  });
});

test('B5: the twelve named CHECK constraints exist and are printed', async () => {
  const rows = await queryRows<{ conname: string; def: string }>(
    db,
    `SELECT con.conname, pg_get_constraintdef(con.oid) AS def
       FROM pg_constraint con
      WHERE con.conrelid = 'public.trips'::regclass AND con.contype = 'c' ORDER BY 1`,
  );
  assert.deepEqual(
    rows.map((r) => r.conname),
    [...NAMED_CHECKS].sort(),
  );
  for (const row of rows) console.log(`${row.conname}: ${row.def}`);
  const metadata = rows.find((r) => r.conname === 'trips_metadata_object');
  assert.match(metadata?.def ?? '', /jsonb_typeof\(metadata\) = 'object'/);
  const timeline = rows.find((r) => r.conname === 'trips_timeline_order');
  assert.match(timeline?.def ?? '', /completed_at >= arrived_at/);
});

test('B6: the trips trigger set is exactly trips_updated_at, tld_trips_guard_write, tld_trips_assert_offer_match', async () => {
  const rows = await queryRows<{ tgname: string; def: string }>(
    db,
    `SELECT g.tgname, pg_get_triggerdef(g.oid) AS def
       FROM pg_trigger g WHERE g.tgrelid = 'public.trips'::regclass AND NOT g.tgisinternal ORDER BY 1`,
  );
  assert.deepEqual(rows.map((r) => r.tgname), TRIP_TRIGGER_NAMES);
  for (const row of rows) console.log(`${row.tgname}: ${row.def}`);
  const guard = rows.find((r) => r.tgname === 'tld_trips_guard_write');
  assert.match(guard?.def ?? '', /BEFORE INSERT OR UPDATE ON public\.trips/);
  const assertTrigger = rows.find((r) => r.tgname === 'tld_trips_assert_offer_match');
  assert.match(assertTrigger?.def ?? '', /BEFORE INSERT OR UPDATE OF offer_id, load_id, driver_id ON public\.trips/);
});

test('B7: the trips index set is the primary key plus the six specified indexes', async () => {
  const rows = await queryRows<{ indexname: string }>(
    db,
    `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'trips' ORDER BY 1`,
  );
  assert.deepEqual(rows.map((r) => r.indexname), TRIP_INDEX_NAMES);
});

test('B8: trips_one_per_offer is unique on offer_id', async () => {
  const def = await column(
    `SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'trips_one_per_offer'`,
  );
  assert.match(def, /CREATE UNIQUE INDEX trips_one_per_offer/);
  assert.match(def, /\(offer_id\)$/);
});

test('B9: trips_one_active_per_load is a partial unique index whose predicate excludes completed and cancelled', async () => {
  const def = await column(
    `SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'trips_one_active_per_load'`,
  );
  assert.match(def, /CREATE UNIQUE INDEX trips_one_active_per_load/);
  assert.match(def, /ON public\.trips USING btree \(load_id\)/);
  assert.match(def, /WHERE \(trip_status <> ALL \(ARRAY\['completed'::trip_status, 'cancelled'::trip_status\]\)\)/);
});

test('B10: helpers return boolean, are SECURITY DEFINER, search_path public, executable by authenticated only', async () => {
  for (const signature of [
    'public.tld_offer_is_accepted_for_trip(uuid, uuid, uuid)',
    'public.tld_current_user_is_trip_driver(uuid)',
  ]) {
    const facts = await functionFacts(db, signature);
    assert.equal(facts.returns, 'boolean', signature);
    assert.equal(facts.securityDefiner, true, signature);
    assert.equal(facts.searchPath, 'search_path=public', signature);
    assert.equal(facts.authenticatedExecutable, true, signature);
    assert.equal(facts.publicExecutable, false, `${signature} must not be executable by PUBLIC`);
  }
});

test('B11: trigger functions return trigger and PUBLIC cannot execute them', async () => {
  for (const signature of ['public.tld_trips_guard_write()', 'public.tld_trips_assert_offer_match()']) {
    const facts = await functionFacts(db, signature);
    assert.equal(facts.returns, 'trigger', signature);
    assert.equal(facts.securityDefiner, true, signature);
    assert.equal(facts.searchPath, 'search_path=public', signature);
    assert.equal(facts.publicExecutable, false, `${signature} must not be executable by PUBLIC`);
  }

  const guardComment = await column(
    "SELECT obj_description('public.tld_trips_guard_write()'::regprocedure, 'pg_proc')",
  );
  for (const part of GUARD_COMMENT) assert.ok(guardComment.includes(part), `guard comment is missing: ${part}`);
  const assertComment = await column(
    "SELECT obj_description('public.tld_trips_assert_offer_match()'::regprocedure, 'pg_proc')",
  );
  for (const part of ASSERT_COMMENT) assert.ok(assertComment.includes(part), `assert comment is missing: ${part}`);
});

/* ------------------------------------------------------------------------- */
/* Group C: constraints and backend insert                                    */
/* ------------------------------------------------------------------------- */

test('C1: service-role creates a trip for an accepted offer — affected 1, status scheduled', async () => {
  await inTransaction(async () => {
    const load = await insertLoadSeeded();
    const offer = await insertOfferSeeded({ load, driver: DRIVER_A, vehicle: vehicleA, status: OfferStatus.ACCEPTED });

    const rows = await queryRows<{ id: string; trip_status: string; scheduled_at: string | null }>(
      db,
      `INSERT INTO public.trips (offer_id, load_id, driver_id) VALUES ($1, $2, $3)
       RETURNING id, trip_status, scheduled_at`,
      [offer, load, DRIVER_A],
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.trip_status, 'scheduled');
    assert.ok(rows[0]?.scheduled_at, 'scheduled_at must default to now()');
  });
});

test('C2: service-role trip for a pending offer — 42501 accepted offer matching', async () => {
  await inTransaction(async () => {
    const load = await insertLoadSeeded();
    const offer = await insertOfferSeeded({ load, driver: DRIVER_A, vehicle: vehicleA, status: OfferStatus.PENDING });
    await expectError(
      () => db.query('INSERT INTO public.trips (offer_id, load_id, driver_id) VALUES ($1, $2, $3)', [offer, load, DRIVER_A]),
      '42501',
      OFFER_MATCH_MESSAGE,
    );
  });
});

test('C3: service-role trip for a withdrawn offer — 42501', async () => {
  await inTransaction(async () => {
    const load = await insertLoadSeeded();
    const offer = await insertOfferSeeded({ load, driver: DRIVER_A, vehicle: vehicleA, status: OfferStatus.WITHDRAWN });
    await expectError(
      () => db.query('INSERT INTO public.trips (offer_id, load_id, driver_id) VALUES ($1, $2, $3)', [offer, load, DRIVER_A]),
      '42501',
      OFFER_MATCH_MESSAGE,
    );
  });
});

test('C4: service-role trip with a mismatched load_id — 42501', async () => {
  await inTransaction(async () => {
    const load = await insertLoadSeeded();
    const otherLoad = await insertLoadSeeded();
    const offer = await insertOfferSeeded({ load, driver: DRIVER_A, vehicle: vehicleA, status: OfferStatus.ACCEPTED });
    await expectError(
      () => db.query('INSERT INTO public.trips (offer_id, load_id, driver_id) VALUES ($1, $2, $3)', [offer, otherLoad, DRIVER_A]),
      '42501',
      OFFER_MATCH_MESSAGE,
    );
  });
});

test('C5: service-role trip with a mismatched driver_id — 42501', async () => {
  await inTransaction(async () => {
    const load = await insertLoadSeeded();
    const offer = await insertOfferSeeded({ load, driver: DRIVER_A, vehicle: vehicleA, status: OfferStatus.ACCEPTED });
    await expectError(
      () => db.query('INSERT INTO public.trips (offer_id, load_id, driver_id) VALUES ($1, $2, $3)', [offer, load, DRIVER_B]),
      '42501',
      OFFER_MATCH_MESSAGE,
    );
  });
});

test('C6: a second trip for the same offer — 23505 on trips_one_per_offer', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip();
    await expectError(
      () => db.query('INSERT INTO public.trips (offer_id, load_id, driver_id) VALUES ($1, $2, $3)', [seeded.offer, seeded.load, DRIVER_A]),
      '23505',
      'trips_one_per_offer',
    );
  });
});

test('C7: a second active trip for the same load — 23505 on trips_one_active_per_load', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip();
    assert.equal((await tripRow(seeded.trip)).trip_status, 'scheduled');
    // offers_one_accepted_per_load allows one accepted offer per load, so the only way to
    // reach the trips index is to lift it for this rollback-only case.
    await db.exec('DROP INDEX public.offers_one_accepted_per_load');
    const secondOffer = await insertOfferSeeded({
      load: seeded.load,
      driver: DRIVER_B,
      vehicle: vehicleB,
      status: OfferStatus.ACCEPTED,
    });
    await expectError(
      () => db.query('INSERT INTO public.trips (offer_id, load_id, driver_id) VALUES ($1, $2, $3)', [secondOffer, seeded.load, DRIVER_B]),
      '23505',
      'trips_one_active_per_load',
    );
  });
});

test('C8: after completion the offers uniqueness still blocks a second trip, and trips would allow it', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip();
    const scheduledAt = new Date(Date.now() - 3_600_000);
    const enRouteAt = new Date(scheduledAt.getTime() + 600_000);
    const arrivedAt = new Date(scheduledAt.getTime() + 1_200_000);
    const completedAt = new Date(scheduledAt.getTime() + 1_800_000);
    const completed = await run(
      `UPDATE public.trips
          SET trip_status = 'completed', en_route_at = $2, arrived_at = $3, completed_at = $4
        WHERE id = $1`,
      [seeded.trip, enRouteAt.toISOString(), arrivedAt.toISOString(), completedAt.toISOString()],
    );
    assert.equal(completed.error.code, undefined, completed.error.message);
    assert.equal(completed.affected, 1);
    assert.equal((await tripRow(seeded.trip)).trip_status, 'completed');

    const secondOffer = await insertOfferSeeded({
      load: seeded.load,
      driver: DRIVER_B,
      vehicle: vehicleB,
      status: OfferStatus.PENDING,
    });

    // Layer 1: the offers table refuses a second accepted offer for one load.
    await db.exec('SAVEPOINT accept');
    const accept = await run(
      `UPDATE public.offers SET offer_status = 'accepted', accepted_at = now() WHERE id = $1`,
      [secondOffer],
    );
    await db.exec('ROLLBACK TO SAVEPOINT accept');
    assert.equal(accept.error.code, '23505', `expected offers layer to block, got ${accept.error.code}`);
    assert.match(accept.error.message ?? '', /offers_one_accepted_per_load/);

    // Layer 2: with that constraint lifted, the completed trip no longer blocks a second
    // trip on the same load, so trips_one_active_per_load is not the limiting factor.
    await db.exec('DROP INDEX public.offers_one_accepted_per_load');
    const accepted = await run(
      `UPDATE public.offers SET offer_status = 'accepted', accepted_at = now() WHERE id = $1`,
      [secondOffer],
    );
    assert.equal(accepted.error.code, undefined, accepted.error.message);
    const secondTrip = await run(
      'INSERT INTO public.trips (offer_id, load_id, driver_id) VALUES ($1, $2, $3)',
      [secondOffer, seeded.load, DRIVER_B],
    );
    assert.equal(secondTrip.error.code, undefined, secondTrip.error.message);
    assert.equal(secondTrip.affected, 1);
  });
});

test('C9: deleting a referenced offer — 23001 on trips_offer_id_fkey', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip();
    await db.exec('SAVEPOINT remove');
    const outcome = await run('DELETE FROM public.offers WHERE id = $1', [seeded.offer]);
    await db.exec('ROLLBACK TO SAVEPOINT remove');
    assert.equal(outcome.error.code, '23001', outcome.error.message);
    assert.match(outcome.error.message ?? '', /trips_offer_id_fkey/);
  });
});

test('C10: deleting a referenced load — 23001, raised by offers before trips', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip();
    await db.exec('SAVEPOINT remove');
    const outcome = await run('DELETE FROM public.loads WHERE id = $1', [seeded.load]);
    await db.exec('ROLLBACK TO SAVEPOINT remove');
    assert.equal(outcome.error.code, '23001', outcome.error.message);
    assert.match(outcome.error.message ?? '', /offers_load_id_fkey/);
    console.log(`C10 actual constraint: ${outcome.error.message}`);
  });
});

test('C11: metadata = [] is rejected with 23514 trips_metadata_object', async () => {
  await inTransaction(async () => {
    const load = await insertLoadSeeded();
    const offer = await insertOfferSeeded({ load, driver: DRIVER_A, vehicle: vehicleA, status: OfferStatus.ACCEPTED });
    await expectError(
      () => db.query(
        `INSERT INTO public.trips (offer_id, load_id, driver_id, metadata) VALUES ($1, $2, $3, '[]'::jsonb)`,
        [offer, load, DRIVER_A],
      ),
      '23514',
      'trips_metadata_object',
    );
  });
});

test('C12: a cancelled trip with an empty cancellation_reason is rejected with 23514', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip();
    await db.exec('SAVEPOINT reason');
    await expectError(
      () => db.query(
        `UPDATE public.trips
            SET trip_status = 'cancelled', cancelled_at = now(), cancellation_reason = ''
          WHERE id = $1`,
        [seeded.trip],
      ),
      '23514',
      'trips_cancellation_reason_nonempty',
    );
    await db.exec('ROLLBACK TO SAVEPOINT reason');
  });
});

test('C13: a disputed trip with an empty dispute_reason is rejected with 23514', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip();
    await db.exec('SAVEPOINT reason');
    await expectError(
      () => db.query(
        `UPDATE public.trips
            SET trip_status = 'disputed', disputed_at = now(), dispute_reason = '   '
          WHERE id = $1`,
        [seeded.trip],
      ),
      '23514',
      'trips_dispute_reason_nonempty',
    );
    await db.exec('ROLLBACK TO SAVEPOINT reason');
  });
});

test('C14: completed with en_route_at, arrived_at and completed_at is accepted', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip();
    const scheduledAt = new Date(Date.now() - 3_600_000);
    const enRouteAt = new Date(scheduledAt.getTime() + 600_000);
    const arrivedAt = new Date(scheduledAt.getTime() + 1_200_000);
    const completedAt = new Date(scheduledAt.getTime() + 1_800_000);
    const outcome = await run(
      `UPDATE public.trips
          SET trip_status = 'completed', en_route_at = $2, arrived_at = $3, completed_at = $4
        WHERE id = $1`,
      [seeded.trip, enRouteAt.toISOString(), arrivedAt.toISOString(), completedAt.toISOString()],
    );
    assert.equal(outcome.error.code, undefined, outcome.error.message);
    assert.equal(outcome.affected, 1);
    const row = await tripRow(seeded.trip);
    assert.ok(row.en_route_at && row.arrived_at && row.completed_at, 'cumulative timeline must be stored');
  });
});

test('C15: arrived_at without en_route_at is rejected with 23514 trips_timeline_order', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip();
    await db.exec('SAVEPOINT arrived');
    const outcome = await run(
      `UPDATE public.trips SET trip_status = 'arrived', arrived_at = now() WHERE id = $1`,
      [seeded.trip],
    );
    await db.exec('ROLLBACK TO SAVEPOINT arrived');
    assert.equal(outcome.error.code, '23514', outcome.error.message);
    assert.match(outcome.error.message ?? '', /trips_timeline_order/);
  });
});

test('C16: completed_at without arrived_at is rejected with 23514 trips_timeline_order', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip();
    await db.exec('SAVEPOINT completed');
    const outcome = await run(
      `UPDATE public.trips
          SET trip_status = 'completed', en_route_at = now() - interval '20 minutes', completed_at = now()
        WHERE id = $1`,
      [seeded.trip],
    );
    await db.exec('ROLLBACK TO SAVEPOINT completed');
    assert.equal(outcome.error.code, '23514', outcome.error.message);
    assert.match(outcome.error.message ?? '', /trips_timeline_order/);
  });
});

test('C17: cancelled requires cancelled_at and cancellation_reason', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip();

    await db.exec('SAVEPOINT no_stamp');
    const missingStamp = await run(
      `UPDATE public.trips SET trip_status = 'cancelled', cancellation_reason = 'probing the timestamp rule' WHERE id = $1`,
      [seeded.trip],
    );
    await db.exec('ROLLBACK TO SAVEPOINT no_stamp');
    assert.equal(missingStamp.error.code, '23514', missingStamp.error.message);
    assert.match(missingStamp.error.message ?? '', /trips_cancelled_timestamp_consistency/);

    await db.exec('SAVEPOINT no_reason');
    const missingReason = await run(
      `UPDATE public.trips SET trip_status = 'cancelled', cancelled_at = now() WHERE id = $1`,
      [seeded.trip],
    );
    await db.exec('ROLLBACK TO SAVEPOINT no_reason');
    assert.equal(missingReason.error.code, '23514', missingReason.error.message);
    assert.match(missingReason.error.message ?? '', /trips_cancelled_reason_required/);
  });
});

test('C18: disputed requires disputed_at and dispute_reason', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip();

    await db.exec('SAVEPOINT no_stamp');
    const missingStamp = await run(
      `UPDATE public.trips SET trip_status = 'disputed', dispute_reason = 'probing the timestamp rule' WHERE id = $1`,
      [seeded.trip],
    );
    await db.exec('ROLLBACK TO SAVEPOINT no_stamp');
    assert.equal(missingStamp.error.code, '23514', missingStamp.error.message);
    assert.match(missingStamp.error.message ?? '', /trips_disputed_timestamp_consistency/);

    await db.exec('SAVEPOINT no_reason');
    const missingReason = await run(
      `UPDATE public.trips SET trip_status = 'disputed', disputed_at = now() WHERE id = $1`,
      [seeded.trip],
    );
    await db.exec('ROLLBACK TO SAVEPOINT no_reason');
    assert.equal(missingReason.error.code, '23514', missingReason.error.message);
    assert.match(missingReason.error.message ?? '', /trips_dispute_reason_required/);
  });
});

/* ------------------------------------------------------------------------- */
/* Group D: insert privileges                                                 */
/* ------------------------------------------------------------------------- */

test('D1: DRIVER_A INSERT into trips — 42501 permission denied at the table privilege layer', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip();
    await actAs(DRIVER_A, async () => {
      const outcome = await run('INSERT INTO public.trips (offer_id, load_id, driver_id) VALUES ($1, $2, $3)', [
        seeded.offer,
        seeded.load,
        DRIVER_A,
      ]);
      assert.equal(outcome.error.code, '42501', outcome.error.message);
      assert.match(outcome.error.message ?? '', /permission denied for table trips/);
    });
  });
});

test('D2: SHIPPER_OWNER INSERT into trips — rejected at the table privilege layer', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip();
    await actAs(SHIPPER_OWNER, async () => {
      const outcome = await run('INSERT INTO public.trips (offer_id, load_id, driver_id) VALUES ($1, $2, $3)', [
        seeded.offer,
        seeded.load,
        DRIVER_A,
      ]);
      assert.equal(outcome.error.code, '42501', outcome.error.message);
      assert.match(outcome.error.message ?? '', /permission denied for table trips/);
    });
  });
});

test('D3: STAFF_OPS INSERT into trips — rejected at the table privilege layer', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip();
    await actAs(STAFF_OPS, async () => {
      const outcome = await run('INSERT INTO public.trips (offer_id, load_id, driver_id) VALUES ($1, $2, $3)', [
        seeded.offer,
        seeded.load,
        DRIVER_A,
      ]);
      assert.equal(outcome.error.code, '42501', outcome.error.message);
      assert.match(outcome.error.message ?? '', /permission denied for table trips/);
    });
  });
});

test('D4: authenticated has SELECT and UPDATE on trips but neither INSERT nor DELETE', async () => {
  const rows = await queryRows<{ sel: boolean; upd: boolean; ins: boolean; del: boolean }>(
    db,
    `SELECT has_table_privilege('authenticated', 'public.trips', 'SELECT') AS sel,
            has_table_privilege('authenticated', 'public.trips', 'UPDATE') AS upd,
            has_table_privilege('authenticated', 'public.trips', 'INSERT') AS ins,
            has_table_privilege('authenticated', 'public.trips', 'DELETE') AS del`,
  );
  assert.deepEqual(rows[0], { sel: true, upd: true, ins: false, del: false });
});

test('D5: PUBLIC holds no privilege on trips', async () => {
  const rows = await queryRows<{ sel: boolean; upd: boolean; ins: boolean; del: boolean }>(
    db,
    `SELECT has_table_privilege('public', 'public.trips', 'SELECT') AS sel,
            has_table_privilege('public', 'public.trips', 'UPDATE') AS upd,
            has_table_privilege('public', 'public.trips', 'INSERT') AS ins,
            has_table_privilege('public', 'public.trips', 'DELETE') AS del`,
  );
  assert.deepEqual(rows[0], { sel: false, upd: false, ins: false, del: false });
});

/* ------------------------------------------------------------------------- */
/* Group E: driver transitions                                                */
/* ------------------------------------------------------------------------- */

test('E1: DRIVER_A scheduled -> en_route — affected 1, en_route_at set', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip();
    await actAs(DRIVER_A, async () => {
      const outcome = await run(`UPDATE public.trips SET trip_status = 'en_route' WHERE id = $1`, [seeded.trip]);
      assert.equal(outcome.error.code, undefined, outcome.error.message);
      assert.equal(outcome.affected, 1);
      const row = await tripRow(seeded.trip);
      assert.equal(row.trip_status, 'en_route');
      assert.ok(row.en_route_at, 'en_route_at must be set by the guard');
    });
  });
});

test('E2: DRIVER_A en_route -> arrived — affected 1, arrived_at set', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip();
    await ownerMove(seeded.trip, TripStatus.EN_ROUTE);
    await actAs(DRIVER_A, async () => {
      const outcome = await run(`UPDATE public.trips SET trip_status = 'arrived' WHERE id = $1`, [seeded.trip]);
      assert.equal(outcome.error.code, undefined, outcome.error.message);
      assert.equal(outcome.affected, 1);
      const row = await tripRow(seeded.trip);
      assert.equal(row.trip_status, 'arrived');
      assert.ok(row.en_route_at && row.arrived_at, 'both stamps must be present');
    });
  });
});

test('E3: DRIVER_A scheduled -> cancelled with a reason — affected 1', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip();
    await actAs(DRIVER_A, async () => {
      const outcome = await run(
        `UPDATE public.trips SET trip_status = 'cancelled', cancellation_reason = 'truck broke down' WHERE id = $1`,
        [seeded.trip],
      );
      assert.equal(outcome.error.code, undefined, outcome.error.message);
      assert.equal(outcome.affected, 1);
      const row = await tripRow(seeded.trip);
      assert.equal(row.trip_status, 'cancelled');
      assert.ok(row.cancelled_at, 'cancelled_at must be set by the guard');
    });
  });
});

test('E4: DRIVER_A en_route -> disputed with a reason — affected 1', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip();
    await ownerMove(seeded.trip, TripStatus.EN_ROUTE);
    await actAs(DRIVER_A, async () => {
      const outcome = await run(
        `UPDATE public.trips SET trip_status = 'disputed', dispute_reason = 'cargo damaged' WHERE id = $1`,
        [seeded.trip],
      );
      assert.equal(outcome.error.code, undefined, outcome.error.message);
      assert.equal(outcome.affected, 1);
      assert.equal((await tripRow(seeded.trip)).trip_status, 'disputed');
    });
  });
});

test('E5: DRIVER_A arrived -> disputed with a reason — affected 1', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip();
    await ownerMove(seeded.trip, TripStatus.EN_ROUTE);
    await db.query(`UPDATE public.trips SET trip_status = 'arrived' WHERE id = $1`, [seeded.trip]);
    await actAs(DRIVER_A, async () => {
      const outcome = await run(
        `UPDATE public.trips SET trip_status = 'disputed', dispute_reason = 'refused unloading' WHERE id = $1`,
        [seeded.trip],
      );
      assert.equal(outcome.error.code, undefined, outcome.error.message);
      assert.equal(outcome.affected, 1);
    });
  });
});

test('E6: DRIVER_A scheduled -> completed — 42501, driver completion is forbidden', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip();
    await actAs(DRIVER_A, async () => {
      const outcome = await run(`UPDATE public.trips SET trip_status = 'completed' WHERE id = $1`, [seeded.trip]);
      assert.equal(outcome.error.code, '42501', outcome.error.message);
      assert.match(outcome.error.message ?? '', new RegExp(DRIVER_MESSAGE));
    });
  });
});

test('E7: DRIVER_A arrived -> completed — 42501 until proof-of-delivery exists', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip();
    await ownerMove(seeded.trip, TripStatus.ARRIVED);
    await actAs(DRIVER_A, async () => {
      const outcome = await run(`UPDATE public.trips SET trip_status = 'completed' WHERE id = $1`, [seeded.trip]);
      assert.equal(outcome.error.code, '42501', outcome.error.message);
      assert.match(outcome.error.message ?? '', new RegExp(DRIVER_MESSAGE));
    });
  });
});

test('E8: DRIVER_A scheduled -> disputed — 42501, dispute only from en_route or arrived', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip();
    await actAs(DRIVER_A, async () => {
      const outcome = await run(
        `UPDATE public.trips SET trip_status = 'disputed', dispute_reason = 'early dispute' WHERE id = $1`,
        [seeded.trip],
      );
      assert.equal(outcome.error.code, '42501', outcome.error.message);
    });
  });
});

test('E9: DRIVER_A en_route -> cancelled — 42501, driver may only cancel before pickup', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip();
    await ownerMove(seeded.trip, TripStatus.EN_ROUTE);
    await actAs(DRIVER_A, async () => {
      const outcome = await run(
        `UPDATE public.trips SET trip_status = 'cancelled', cancellation_reason = 'too late' WHERE id = $1`,
        [seeded.trip],
      );
      assert.equal(outcome.error.code, '42501', outcome.error.message);
    });
  });
});

test('E10: DRIVER_A edits completed_at directly — 42501 completion message', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip();
    await actAs(DRIVER_A, async () => {
      const outcome = await run(`UPDATE public.trips SET completed_at = now() WHERE id = $1`, [seeded.trip]);
      assert.equal(outcome.error.code, '42501', outcome.error.message);
      assert.match(outcome.error.message ?? '', new RegExp(COMPLETION_MESSAGE));
    });
  });
});

test('E11: DRIVER_A edits metadata — 42501 metadata message', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip();
    await actAs(DRIVER_A, async () => {
      const outcome = await run(`UPDATE public.trips SET metadata = '{"pod": true}'::jsonb WHERE id = $1`, [seeded.trip]);
      assert.equal(outcome.error.code, '42501', outcome.error.message);
      assert.match(outcome.error.message ?? '', new RegExp(METADATA_MESSAGE));
    });
  });
});

test('E12: DRIVER_A edits offer_id — 42501 from the immutability rule and from the offer-match trigger', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip();
    const other = await seedScheduledTrip();

    await actAs(DRIVER_A, async () => {
      await db.exec('SAVEPOINT schedule');
      const scheduleChange = await run(
        `UPDATE public.trips SET scheduled_at = scheduled_at + interval '1 minute' WHERE id = $1`,
        [seeded.trip],
      );
      await db.exec('ROLLBACK TO SAVEPOINT schedule');
      assert.equal(scheduleChange.error.code, '42501', scheduleChange.error.message);
      assert.match(scheduleChange.error.message ?? '', new RegExp(IMMUTABLE_MESSAGE));
      console.log(`E12 layer for an immutable scheduled_at: tld_trips_guard_write — ${scheduleChange.error.message}`);

      await db.exec('SAVEPOINT other_offer');
      const foreignOffer = await run(`UPDATE public.trips SET offer_id = $2 WHERE id = $1`, [seeded.trip, other.offer]);
      await db.exec('ROLLBACK TO SAVEPOINT other_offer');
      assert.equal(foreignOffer.error.code, '42501', foreignOffer.error.message);
      console.log(`E12 layer for a foreign offer_id: tld_trips_assert_offer_match — ${foreignOffer.error.message}`);
      assert.equal((await tripRow(seeded.trip)).offer_id, seeded.offer, 'the row must be unchanged');
    });
  });
});

test('E13: DRIVER_B updates DRIVER_A trip — RLS leaves 0 rows', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip();
    await actAs(DRIVER_B, async () => {
      const outcome = await run(`UPDATE public.trips SET trip_status = 'en_route' WHERE id = $1`, [seeded.trip]);
      assert.equal(outcome.error.code, undefined, `unexpected error: ${outcome.error.code} ${outcome.error.message}`);
      assert.equal(outcome.affected, 0, 'trips_update_driver_own must hide another driver row');
    });
    assert.equal((await tripRow(seeded.trip)).trip_status, 'scheduled');
  });
});

test('E14: DRIVER_PENDING_KYC updates its own trip — 42501 from the guard KYC check', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip({ driver: DRIVER_PENDING_KYC, vehicle: vehicleP });
    await actAs(DRIVER_PENDING_KYC, async () => {
      await db.exec('SAVEPOINT kyc');
      const outcome = await run(`UPDATE public.trips SET trip_status = 'en_route' WHERE id = $1`, [seeded.trip]);
      await db.exec('ROLLBACK TO SAVEPOINT kyc');
      assert.equal(outcome.error.code, '42501', `actual layer: ${outcome.error.code} ${outcome.error.message}`);
      assert.equal(outcome.affected, 0);
      assert.match(outcome.error.message ?? '', new RegExp(DRIVER_MESSAGE));
    });
    assert.equal((await tripRow(seeded.trip)).trip_status, 'scheduled');
  });
});

test('E15: DRIVER_SUSPENDED updates its own trip — RLS leaves 0 rows', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip({ driver: DRIVER_SUSPENDED, vehicle: vehicleS });
    await actAs(DRIVER_SUSPENDED, async () => {
      const outcome = await run(`UPDATE public.trips SET trip_status = 'en_route' WHERE id = $1`, [seeded.trip]);
      assert.equal(outcome.error.code, undefined, `unexpected error: ${outcome.error.code} ${outcome.error.message}`);
      assert.equal(outcome.affected, 0, 'trips_update_driver_own requires role_status active');
    });
    assert.equal((await tripRow(seeded.trip)).trip_status, 'scheduled');
  });
});

test('E16: driver transitions on a terminal trip leave 0 rows', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip();
    await db.query(
      `UPDATE public.trips SET trip_status = 'completed', en_route_at = scheduled_at + interval '1 minute',
              arrived_at = scheduled_at + interval '2 minutes', completed_at = scheduled_at + interval '3 minutes'
        WHERE id = $1`,
      [seeded.trip],
    );
    await actAs(DRIVER_A, async () => {
      const outcome = await run(
        `UPDATE public.trips SET trip_status = 'disputed', dispute_reason = 'late' WHERE id = $1`,
        [seeded.trip],
      );
      assert.equal(outcome.error.code, undefined, outcome.error.message);
      assert.equal(outcome.affected, 0, 'a completed trip must not be updatable by the driver');
    });
  });
});

/* ------------------------------------------------------------------------- */
/* Group F: shipper transitions                                               */
/* ------------------------------------------------------------------------- */

test('F1: SHIPPER_OWNER scheduled -> cancelled with a reason — affected 1', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip();
    await actAs(SHIPPER_OWNER, async () => {
      const outcome = await run(
        `UPDATE public.trips SET trip_status = 'cancelled', cancellation_reason = 'cargo sold locally' WHERE id = $1`,
        [seeded.trip],
      );
      assert.equal(outcome.error.code, undefined, outcome.error.message);
      assert.equal(outcome.affected, 1);
      assert.ok((await tripRow(seeded.trip)).cancelled_at);
    });
  });
});

test('F2: SHIPPER_OWNER scheduled -> disputed with a reason — affected 1', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip();
    await actAs(SHIPPER_OWNER, async () => {
      const outcome = await run(
        `UPDATE public.trips SET trip_status = 'disputed', dispute_reason = 'driver refused' WHERE id = $1`,
        [seeded.trip],
      );
      assert.equal(outcome.error.code, undefined, outcome.error.message);
      assert.equal(outcome.affected, 1);
    });
  });
});

test('F3: SHIPPER_OWNER en_route -> disputed with a reason — affected 1', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip();
    await ownerMove(seeded.trip, TripStatus.EN_ROUTE);
    await actAs(SHIPPER_OWNER, async () => {
      const outcome = await run(
        `UPDATE public.trips SET trip_status = 'disputed', dispute_reason = 'wrong route' WHERE id = $1`,
        [seeded.trip],
      );
      assert.equal(outcome.error.code, undefined, outcome.error.message);
      assert.equal(outcome.affected, 1);
    });
  });
});

test('F4: SHIPPER_OWNER arrived -> disputed with a reason — affected 1', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip();
    await ownerMove(seeded.trip, TripStatus.ARRIVED);
    await actAs(SHIPPER_OWNER, async () => {
      const outcome = await run(
        `UPDATE public.trips SET trip_status = 'disputed', dispute_reason = 'cargo short' WHERE id = $1`,
        [seeded.trip],
      );
      assert.equal(outcome.error.code, undefined, outcome.error.message);
      assert.equal(outcome.affected, 1);
    });
  });
});

test('F5: SHIPPER_OWNER scheduled -> en_route — 42501, shippers do not drive', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip();
    await actAs(SHIPPER_OWNER, async () => {
      const outcome = await run(`UPDATE public.trips SET trip_status = 'en_route' WHERE id = $1`, [seeded.trip]);
      assert.equal(outcome.error.code, '42501', outcome.error.message);
      assert.match(outcome.error.message ?? '', new RegExp(SHIPPER_MESSAGE));
    });
  });
});

test('F6: SHIPPER_OWNER en_route -> arrived — 42501', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip();
    await ownerMove(seeded.trip, TripStatus.EN_ROUTE);
    await actAs(SHIPPER_OWNER, async () => {
      const outcome = await run(`UPDATE public.trips SET trip_status = 'arrived' WHERE id = $1`, [seeded.trip]);
      assert.equal(outcome.error.code, '42501', outcome.error.message);
    });
  });
});

test('F7: SHIPPER_OWNER arrived -> completed — 42501', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip();
    await ownerMove(seeded.trip, TripStatus.ARRIVED);
    await actAs(SHIPPER_OWNER, async () => {
      const outcome = await run(`UPDATE public.trips SET trip_status = 'completed' WHERE id = $1`, [seeded.trip]);
      assert.equal(outcome.error.code, '42501', outcome.error.message);
    });
  });
});

test('F8: SHIPPER_OWNER edits metadata — 42501 metadata message', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip();
    await actAs(SHIPPER_OWNER, async () => {
      const outcome = await run(`UPDATE public.trips SET metadata = '{"note": 1}'::jsonb WHERE id = $1`, [seeded.trip]);
      assert.equal(outcome.error.code, '42501', outcome.error.message);
      assert.match(outcome.error.message ?? '', new RegExp(METADATA_MESSAGE));
    });
  });
});

test('F9: SHIPPER_OTHER updates a trip on someone else load — RLS leaves 0 rows', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip();
    await actAs(SHIPPER_OTHER, async () => {
      const outcome = await run(
        `UPDATE public.trips SET trip_status = 'cancelled', cancellation_reason = 'not mine' WHERE id = $1`,
        [seeded.trip],
      );
      assert.equal(outcome.error.code, undefined, `unexpected error: ${outcome.error.code} ${outcome.error.message}`);
      assert.equal(outcome.affected, 0, 'trips_update_shipper_load must hide a foreign load');
    });
  });
});

test('F10: SHIPPER_PENDING_KYC updates a trip on its own load — 42501 from the guard KYC check', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip({ shipper: SHIPPER_PENDING_KYC });
    await actAs(SHIPPER_PENDING_KYC, async () => {
      const outcome = await run(
        `UPDATE public.trips SET trip_status = 'cancelled', cancellation_reason = 'no kyc' WHERE id = $1`,
        [seeded.trip],
      );
      assert.equal(outcome.error.code, '42501', `actual layer: ${outcome.error.code} ${outcome.error.message}`);
      assert.match(outcome.error.message ?? '', new RegExp(SHIPPER_MESSAGE));
    });
  });
});

test('F11: SHIPPER_SUSPENDED updates a trip on its own load — RLS leaves 0 rows', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip({ shipper: SHIPPER_SUSPENDED });
    await actAs(SHIPPER_SUSPENDED, async () => {
      const outcome = await run(
        `UPDATE public.trips SET trip_status = 'cancelled', cancellation_reason = 'suspended' WHERE id = $1`,
        [seeded.trip],
      );
      assert.equal(outcome.error.code, undefined, `unexpected error: ${outcome.error.code} ${outcome.error.message}`);
      assert.equal(outcome.affected, 0, 'trips_update_shipper_load requires role_status active');
    });
  });
});

/* ------------------------------------------------------------------------- */
/* Group G: staff and backend paths                                           */
/* ------------------------------------------------------------------------- */

test('G1: STAFF_OPS scheduled -> cancelled with a reason — affected 1', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip();
    await actAs(STAFF_OPS, async () => {
      const outcome = await run(
        `UPDATE public.trips SET trip_status = 'cancelled', cancellation_reason = 'ops cancelled' WHERE id = $1`,
        [seeded.trip],
      );
      assert.equal(outcome.error.code, undefined, outcome.error.message);
      assert.equal(outcome.affected, 1);
    });
  });
});

test('G2: STAFF_SUPER en_route -> cancelled — affected 1, previous start stamp cleared', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip();
    await ownerMove(seeded.trip, TripStatus.EN_ROUTE);
    await actAs(STAFF_SUPER, async () => {
      const outcome = await run(
        `UPDATE public.trips SET trip_status = 'cancelled', cancellation_reason = 'ops cancelled after start' WHERE id = $1`,
        [seeded.trip],
      );
      assert.equal(outcome.error.code, undefined, outcome.error.message);
      assert.equal(outcome.affected, 1);
    });
    const row = await tripRow(seeded.trip);
    assert.equal(row.trip_status, 'cancelled');
    assert.ok(row.cancelled_at);
    // trips_en_route_timestamp_consistency admits en_route_at only from
    // en_route/arrived/completed/disputed, so cancelling must clear it.
    assert.equal(row.en_route_at, null);
    console.log(`G2 cleared en_route_at: ${row.en_route_at === null}; cancelled_at set: ${row.cancelled_at !== null}`);
  });
});

test('G3: STAFF_OPS arrived -> disputed with a reason — affected 1', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip();
    await ownerMove(seeded.trip, TripStatus.ARRIVED);
    await actAs(STAFF_OPS, async () => {
      const outcome = await run(
        `UPDATE public.trips SET trip_status = 'disputed', dispute_reason = 'ops escalated' WHERE id = $1`,
        [seeded.trip],
      );
      assert.equal(outcome.error.code, undefined, outcome.error.message);
      assert.equal(outcome.affected, 1);
    });
  });
});

test('G4: STAFF_FINANCE updates a trip — RLS leaves 0 rows', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip();
    await actAs(STAFF_FINANCE, async () => {
      const outcome = await run(
        `UPDATE public.trips SET trip_status = 'cancelled', cancellation_reason = 'finance' WHERE id = $1`,
        [seeded.trip],
      );
      assert.equal(outcome.error.code, undefined, `unexpected error: ${outcome.error.code} ${outcome.error.message}`);
      assert.equal(outcome.affected, 0, 'trips_update_staff admits only super_admin and ops_admin');
    });
  });
});

test('G5: STAFF_ARBITRATOR updates a trip — RLS leaves 0 rows', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip();
    await actAs(STAFF_ARBITRATOR, async () => {
      const outcome = await run(
        `UPDATE public.trips SET trip_status = 'disputed', dispute_reason = 'arbitrator' WHERE id = $1`,
        [seeded.trip],
      );
      assert.equal(outcome.error.code, undefined, `unexpected error: ${outcome.error.code} ${outcome.error.message}`);
      assert.equal(outcome.affected, 0, 'trips_update_staff admits only super_admin and ops_admin');
    });
  });
});

test('G6: STAFF_OPS_SUSPENDED updates a trip — RLS leaves 0 rows', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip();
    await actAs(STAFF_OPS_SUSPENDED, async () => {
      const outcome = await run(
        `UPDATE public.trips SET trip_status = 'cancelled', cancellation_reason = 'suspended ops' WHERE id = $1`,
        [seeded.trip],
      );
      assert.equal(outcome.error.code, undefined, `unexpected error: ${outcome.error.code} ${outcome.error.message}`);
      assert.equal(outcome.affected, 0, 'trips_update_staff requires role_status active');
    });
  });
});

test('G7: service-role completes a scheduled trip without the timeline — 23514 trips_timeline_order', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip();
    await db.exec('SAVEPOINT backend');
    const outcome = await run(
      `UPDATE public.trips SET trip_status = 'completed', completed_at = now() WHERE id = $1`,
      [seeded.trip],
    );
    await db.exec('ROLLBACK TO SAVEPOINT backend');
    assert.equal(outcome.error.code, '23514', outcome.error.message);
    assert.match(outcome.error.message ?? '', /trips_timeline_order/);
    console.log(`G7 backend completion layer: 23514 ${outcome.error.message}`);
  });
});

test('G8: service-role completes a trip with the full timeline — affected 1', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip();
    const outcome = await run(
      `UPDATE public.trips
          SET trip_status = 'completed',
              en_route_at = scheduled_at + interval '10 minutes',
              arrived_at = scheduled_at + interval '20 minutes',
              completed_at = scheduled_at + interval '30 minutes'
        WHERE id = $1`,
      [seeded.trip],
    );
    assert.equal(outcome.error.code, undefined, outcome.error.message);
    assert.equal(outcome.affected, 1);
    assert.equal((await tripRow(seeded.trip)).trip_status, 'completed');
  });
});

test('G9: service-role writes metadata — affected 1', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip();
    const outcome = await run(`UPDATE public.trips SET metadata = '{"backend": true}'::jsonb WHERE id = $1`, [seeded.trip]);
    assert.equal(outcome.error.code, undefined, outcome.error.message);
    assert.equal(outcome.affected, 1);
    assert.deepEqual((await tripRow(seeded.trip)).metadata, { backend: true });
  });
});

test('G10: service-role changes the offer triple — 42501 from tld_trips_assert_offer_match', async () => {
  await inTransaction(async () => {
    const seeded = await seedScheduledTrip();
    const other = await seedScheduledTrip();

    await db.exec('SAVEPOINT mismatch');
    const outcome = await run(`UPDATE public.trips SET offer_id = $2 WHERE id = $1`, [seeded.trip, other.offer]);
    await db.exec('ROLLBACK TO SAVEPOINT mismatch');
    assert.equal(outcome.error.code, '42501', outcome.error.message);
    assert.match(outcome.error.message ?? '', new RegExp(OFFER_MATCH_MESSAGE));
    console.log(`G10 layer: tld_trips_assert_offer_match — ${outcome.error.message}`);
  });
});

/* ------------------------------------------------------------------------- */
/* Group H: visibility                                                        */
/* ------------------------------------------------------------------------- */

interface VisibilityFixture {
  ownerScheduled: string;
  ownerEnRoute: string;
  ownerArrived: string;
  ownerCompleted: string;
  ownerCancelled: string;
  otherTrip: string;
  total: number;
}

async function seedVisibilityFixture(): Promise<VisibilityFixture> {
  const scheduled = await seedScheduledTrip({ driver: DRIVER_A });
  const enRoute = await seedScheduledTrip({ driver: DRIVER_A, shipper: SHIPPER_OWNER });
  await ownerMove(enRoute.trip, TripStatus.EN_ROUTE);
  const arrived = await seedScheduledTrip({ driver: DRIVER_A, shipper: SHIPPER_OWNER });
  await ownerMove(arrived.trip, TripStatus.ARRIVED);
  const completed = await seedScheduledTrip({ driver: DRIVER_B, vehicle: vehicleB, shipper: SHIPPER_OWNER });
  await db.query(
    `UPDATE public.trips
        SET trip_status = 'completed', en_route_at = scheduled_at + interval '5 minutes',
            arrived_at = scheduled_at + interval '10 minutes', completed_at = scheduled_at + interval '15 minutes'
      WHERE id = $1`,
    [completed.trip],
  );
  const cancelled = await seedScheduledTrip({ driver: DRIVER_B, vehicle: vehicleB, shipper: SHIPPER_OWNER });
  await db.query(
    `UPDATE public.trips SET trip_status = 'cancelled', cancelled_at = now(), cancellation_reason = 'seed cancel' WHERE id = $1`,
    [cancelled.trip],
  );
  const other = await seedScheduledTrip({ driver: DRIVER_B, vehicle: vehicleB, shipper: SHIPPER_OTHER });

  return {
    ownerScheduled: scheduled.trip,
    ownerEnRoute: enRoute.trip,
    ownerArrived: arrived.trip,
    ownerCompleted: completed.trip,
    ownerCancelled: cancelled.trip,
    otherTrip: other.trip,
    total: 6,
  };
}

async function visibleTripIds(): Promise<string[]> {
  const rows = await queryRows<{ id: string }>(db, 'SELECT id FROM public.trips');
  return rows.map((r) => r.id).sort();
}

test('H1: DRIVER_A sees its own trips across statuses', async () => {
  await inTransaction(async () => {
    const fixture = await seedVisibilityFixture();
    await actAs(DRIVER_A, async () => {
      const ids = await visibleTripIds();
      assert.deepEqual(ids, [fixture.ownerScheduled, fixture.ownerEnRoute, fixture.ownerArrived].sort());
    });
  });
});

test('H2: DRIVER_A does not see another driver trip', async () => {
  await inTransaction(async () => {
    const fixture = await seedVisibilityFixture();
    await actAs(DRIVER_A, async () => {
      const rows = await queryRows<{ n: number }>(
        db,
        'SELECT count(*)::int AS n FROM public.trips WHERE id = $1',
        [fixture.otherTrip],
      );
      assert.equal(rows[0]?.n, 0);
    });
  });
});

test('H3: SHIPPER_OWNER sees every trip on its own loads', async () => {
  await inTransaction(async () => {
    const fixture = await seedVisibilityFixture();
    await actAs(SHIPPER_OWNER, async () => {
      const ids = await visibleTripIds();
      assert.deepEqual(ids, [
        fixture.ownerScheduled,
        fixture.ownerEnRoute,
        fixture.ownerArrived,
        fixture.ownerCompleted,
        fixture.ownerCancelled,
      ].sort());
    });
  });
});

test('H4: SHIPPER_OTHER sees only trips on its own load', async () => {
  await inTransaction(async () => {
    const fixture = await seedVisibilityFixture();
    await actAs(SHIPPER_OTHER, async () => {
      const ids = await visibleTripIds();
      assert.deepEqual(ids, [fixture.otherTrip]);
    });
  });
});

test('H5: admin roles see every trip', async () => {
  await inTransaction(async () => {
    const fixture = await seedVisibilityFixture();
    for (const staff of [STAFF_OPS, STAFF_SUPER, STAFF_FINANCE, STAFF_ARBITRATOR]) {
      await actAs(staff, async () => {
        const ids = await visibleTripIds();
        assert.equal(ids.length, fixture.total, `${staff} must see ${fixture.total} trips`);
      });
    }
  });
});

test('H6: STAFF_OPS_SUSPENDED sees 0 trips', async () => {
  await inTransaction(async () => {
    await seedVisibilityFixture();
    await actAs(STAFF_OPS_SUSPENDED, async () => {
      const ids = await visibleTripIds();
      assert.deepEqual(ids, []);
    });
  });
});

test('H7: every trips, offers and loads SELECT completes without SQLSTATE 42P17', async () => {
  await inTransaction(async () => {
    await seedVisibilityFixture();
    const probes: Array<[string, string]> = [
      [DRIVER_A, 'trips'],
      [SHIPPER_OWNER, 'trips'],
      [STAFF_OPS, 'trips'],
      [DRIVER_A, 'offers'],
      [SHIPPER_OWNER, 'offers'],
      [DRIVER_A, 'loads'],
      [SHIPPER_OWNER, 'loads'],
    ];
    for (const [user, table] of probes) {
      await actAs(user, async () => {
        const code = await sqlStateOf(() => db.query(`SELECT count(*) FROM public.${table}`));
        assert.equal(code, 'none', `${user} SELECT ${table} raised ${code}`);
      });
    }
  });
});

test('H8: no trips policy references public.offers directly', async () => {
  const rows = await queryRows<{ policyname: string; qual: string | null; check: string | null }>(
    db,
    `SELECT policyname, qual, with_check AS check FROM pg_policies
      WHERE schemaname = 'public' AND tablename = 'trips' ORDER BY 1`,
  );
  assert.equal(rows.length, 6);
  for (const row of rows) {
    assert.doesNotMatch(row.qual ?? '', /offers/i, `${row.policyname} USING must not read offers`);
    assert.doesNotMatch(row.check ?? '', /offers/i, `${row.policyname} WITH CHECK must not read offers`);
    console.log(`${row.policyname} USING: ${row.qual} | WITH CHECK: ${row.check}`);
  }
});

/* ------------------------------------------------------------------------- */
/* Group I: policies and privileges                                           */
/* ------------------------------------------------------------------------- */

test('I1: row level security is enabled on public.trips', async () => {
  const rows = await queryRows<{ rls: boolean }>(
    db,
    "SELECT relrowsecurity AS rls FROM pg_class WHERE oid = 'public.trips'::regclass",
  );
  assert.equal(rows[0]?.rls, true);
});

test('I2: the trips policy names are exactly the six specified', async () => {
  const rows = await queryRows<{ policyname: string }>(
    db,
    "SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'trips' ORDER BY 1",
  );
  assert.deepEqual(rows.map((r) => r.policyname), [...TRIP_POLICY_NAMES].sort());
});

test('I3: the trips policy count is 6', async () => {
  const rows = await queryRows<{ n: number }>(
    db,
    "SELECT count(*)::int AS n FROM pg_policies WHERE schemaname = 'public' AND tablename = 'trips'",
  );
  assert.equal(rows[0]?.n, 6);
});

test('I4: no INSERT policy exists on trips', async () => {
  const rows = await queryRows<{ n: number }>(
    db,
    "SELECT count(*)::int AS n FROM pg_policies WHERE schemaname = 'public' AND tablename = 'trips' AND cmd = 'INSERT'",
  );
  assert.equal(rows[0]?.n, 0);
});

test('I5: no DELETE policy exists on trips', async () => {
  const rows = await queryRows<{ n: number }>(
    db,
    "SELECT count(*)::int AS n FROM pg_policies WHERE schemaname = 'public' AND tablename = 'trips' AND cmd = 'DELETE'",
  );
  assert.equal(rows[0]?.n, 0);
});

test('I6: authenticated on trips can SELECT and UPDATE, not INSERT and DELETE', async () => {
  const rows = await queryRows<{ sel: boolean; upd: boolean; ins: boolean; del: boolean }>(
    db,
    `SELECT has_table_privilege('authenticated', 'public.trips', 'SELECT') AS sel,
            has_table_privilege('authenticated', 'public.trips', 'UPDATE') AS upd,
            has_table_privilege('authenticated', 'public.trips', 'INSERT') AS ins,
            has_table_privilege('authenticated', 'public.trips', 'DELETE') AS del`,
  );
  assert.deepEqual(rows[0], { sel: true, upd: true, ins: false, del: false });
});

test('I7: PUBLIC on trips has no privilege', async () => {
  const rows = await queryRows<{ sel: boolean; upd: boolean; ins: boolean; del: boolean }>(
    db,
    `SELECT has_table_privilege('public', 'public.trips', 'SELECT') AS sel,
            has_table_privilege('public', 'public.trips', 'UPDATE') AS upd,
            has_table_privilege('public', 'public.trips', 'INSERT') AS ins,
            has_table_privilege('public', 'public.trips', 'DELETE') AS del`,
  );
  assert.deepEqual(rows[0], { sel: false, upd: false, ins: false, del: false });
});

test('I8: authenticated privileges on loads and offers are unchanged', async () => {
  for (const table of ['loads', 'offers']) {
    const current = await queryRows<{ privs: string }>(
      db,
      `SELECT array_to_string(array(
                SELECT privilege_type FROM information_schema.table_privileges
                 WHERE table_schema = 'public' AND table_name = $1 AND grantee = 'authenticated'
                 ORDER BY 1), '+') AS privs`,
      [table],
    );
    const before9 = await queryRows<{ privs: string }>(
      baseline,
      `SELECT array_to_string(array(
                SELECT privilege_type FROM information_schema.table_privileges
                 WHERE table_schema = 'public' AND table_name = $1 AND grantee = 'authenticated'
                 ORDER BY 1), '+') AS privs`,
      [table],
    );
    assert.equal(current[0]?.privs, before9[0]?.privs, `${table} privileges changed`);
    assert.equal(current[0]?.privs, 'INSERT+SELECT+UPDATE');
  }
});

test('I9: trips carries no fee, tax, net, escrow, ledger, payout, settlement, POD, location or document column', async () => {
  const forbidden = /fee|tax|net_|escrow|ledger|payout|settlement|proof|pod|signature|location|tracking|document|photo/i;
  const rows = await queryRows<{ column_name: string }>(
    db,
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'trips'`,
  );
  const offending = rows.map((r) => r.column_name).filter((name) => forbidden.test(name));
  assert.deepEqual(offending, []);
});

test('I10: every behavioural result in this suite is a PGlite/WASM approximation with stub auth', async () => {
  assert.equal(APPROXIMATION, 'PGlite/WASM approximation with stub auth; not real Supabase JWT-backed RLS.');
  console.log(APPROXIMATION);
});
