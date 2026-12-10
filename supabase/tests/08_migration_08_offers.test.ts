import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { PGlite } from '@electric-sql/pglite';
import { KycStatus, LoadStatus, OfferStatus, UserRole, UserRoleStatus, VehicleStatus } from '@tld/contracts';
import {
  applyMigrations,
  applySqlFixture,
  createDatabase,
  listMigrations,
  queryRows,
} from './helpers/pglite.js';

/**
 * Migration #8: offers.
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
 */

const MIGRATION_01 = '20261205172551_core_extensions_enums_and_helpers.sql';
const MIGRATION_02 = '20261206080455_identity_roles_kyc.sql';
const MIGRATION_03 = '20261206094818_fleet_vehicles_trailers.sql';
const MIGRATION_04 = '20261206102126_fleet_review_columns_and_guard_trigger.sql';
const MIGRATION_05 = '20261206122345_fleet_write_hardening.sql';
const MIGRATION_06 = '20261206162001_loads.sql';
const MIGRATION_07 = '20261206191503_loads_hardening.sql';
const MIGRATION_08 = '20261207002835_offers.sql';

const MIGRATIONS = [
  MIGRATION_01,
  MIGRATION_02,
  MIGRATION_03,
  MIGRATION_04,
  MIGRATION_05,
  MIGRATION_06,
  MIGRATION_07,
  MIGRATION_08,
];

const TEST_ROLE = 'tld_test_user';

const TLD_FUNCTIONS = [
  'tld_current_user_has_approved_kyc',
  'tld_current_user_role',
  'tld_current_user_role_status',
  'tld_fleet_guard_review',
  'tld_is_canonical_bigint_text',
  'tld_is_within_bigint',
  'tld_kyc_guard_review',
  'tld_load_accepts_offers',
  'tld_loads_guard_write',
  'tld_offers_guard_write',
  'tld_updated_at_touch',
  'tld_user_is_active_approved_shipper',
  'tld_user_owns_load',
  'tld_users_guard_privileged_columns',
];

const OFFER_COLUMNS: Array<[string, string]> = [
  ['id', 'uuid'],
  ['load_id', 'uuid'],
  ['driver_id', 'uuid'],
  ['vehicle_id', 'uuid'],
  ['trailer_id', 'uuid'],
  ['offer_status', 'offer_status'],
  ['amount_irr', 'int8'],
  ['currency', 'currency'],
  ['message', 'text'],
  ['expires_at', 'timestamptz'],
  ['accepted_at', 'timestamptz'],
  ['closed_at', 'timestamptz'],
  ['created_at', 'timestamptz'],
  ['updated_at', 'timestamptz'],
];

const OFFER_NOT_NULL = ['id', 'load_id', 'driver_id', 'vehicle_id', 'offer_status', 'amount_irr', 'currency', 'created_at', 'updated_at'];

const OFFER_CHECKS = [
  'offers_accepted_at_consistency',
  'offers_amount_nonnegative',
  'offers_closed_at_consistency',
  'offers_currency_irr_only',
  'offers_expires_after_creation',
  'offers_message_nonempty',
];

const OFFER_INDEXES = [
  'offers_driver_id_idx',
  'offers_load_id_idx',
  'offers_one_accepted_per_load',
  'offers_one_active_per_load_driver',
  'offers_pkey',
  'offers_status_idx',
];

const OFFER_POLICY_NAMES = [
  'offers_insert_driver_own',
  'offers_select_driver_own',
  'offers_select_shipper_load',
  'offers_select_staff',
  'offers_update_driver_own',
  'offers_update_shipper_load',
];

const LOAD_POLICY_NAMES = [
  'loads_insert_shipper_own',
  'loads_select_driver_posted',
  'loads_select_shipper_own',
  'loads_select_staff',
  'loads_update_ops',
  'loads_update_shipper_own',
];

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

const KYC_INSERT_MESSAGE = 'only active approved-KYC drivers may submit offers';
const DRIVER_ID_MESSAGE = 'offers may be submitted only for the authenticated driver';
const LOAD_OPEN_MESSAGE = 'offers may be submitted only for posted loads from active approved shippers';
const VEHICLE_MESSAGE = 'offer vehicle must be an approved vehicle owned by the bidding driver';
const TRAILER_MESSAGE = 'offer trailer must be an approved trailer owned by the bidding driver';
const PENDING_START_MESSAGE = 'new offers must start as pending with system-managed timestamps unset';
const IMMUTABLE_MESSAGE = 'offer identity, parties, vehicle and price are immutable in client context';
const LIFECYCLE_MESSAGE = 'offer lifecycle timestamps are system-managed';
const DRIVER_TRANSITION_MESSAGE = 'drivers may only withdraw their own pending offer';
const SHIPPER_KYC_MESSAGE = 'approved KYC is required to decide an offer';
const SHIPPER_TRANSITION_MESSAGE = 'shippers may only accept or reject a pending offer on their own load';
const ROLE_MESSAGE = 'offer writes are not allowed for this role';
const LOAD_TRANSITION_MESSAGE = 'load status transition is not allowed for this role';

let db: PGlite;
let appliedMigrations: string[] = [];

let vehicleA: string;
let vehicleAPending: string;
let trailerA: string;
let vehicleB: string;
let vehicleP: string;
let vehicleS: string;

let loadPosted: string;
let loadDraft: string;
let loadCancelled: string;
let loadOtherPosted: string;
let loadPendingShipperPosted: string;
let loadSuspendedShipperPosted: string;
let loadVisible: string;

let offerAVisiblePending: string;
let offerAVisibleWithdrawn: string;
let offerBVisiblePending: string;

let phase7Policies: Record<string, string[]>;

function rowsOf<T>(rows: T[]): T[] {
  return rows;
}

async function scalarInt(sql: string, params: unknown[] = []): Promise<number> {
  const rows = await queryRows<{ n: number }>(db, sql, params);
  return Number(rows[0]?.n ?? -1);
}

async function affected(sql: string, params: unknown[] = []): Promise<number> {
  const result = await db.query(sql, params);
  return result.affectedRows ?? 0;
}

async function inTransaction<T>(fn: () => Promise<T>): Promise<T> {
  await db.exec('BEGIN');
  try {
    return await fn();
  } finally {
    await db.exec('ROLLBACK');
  }
}

/** Client context for the duration of fn; the caller opened the transaction. */
async function actAs<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  await db.query("SELECT set_config('app.current_user_id', $1, true)", [userId]);
  await db.exec(`SET LOCAL ROLE ${TEST_ROLE}`);
  return fn();
}

async function expectPrivilegeError(
  operation: () => Promise<unknown>,
  message: string | RegExp,
  label: string,
): Promise<void> {
  await assert.rejects(operation, (error: unknown) => {
    const pgError = error as { code?: string; message?: string };
    assert.equal(pgError.code, '42501', `${label}: expected SQLSTATE 42501, got ${pgError.code}: ${pgError.message}`);
    if (typeof message === 'string') {
      assert.ok(
        (pgError.message ?? '').includes(message),
        `${label}: expected message to contain ${JSON.stringify(message)}, got ${JSON.stringify(pgError.message)}`,
      );
    } else {
      assert.match(pgError.message ?? '', message, `${label}: unexpected message`);
    }
    return true;
  }, `${label}: expected the statement to be refused`);
}

async function expectCheckViolation(operation: () => Promise<unknown>, label: string): Promise<void> {
  await assert.rejects(operation, (error: unknown) => {
    const pgError = error as { code?: string; message?: string };
    assert.equal(pgError.code, '23514', `${label}: expected SQLSTATE 23514, got ${pgError.code}: ${pgError.message}`);
    return true;
  }, `${label}: expected a check-constraint violation`);
}

async function expectUniqueViolation(
  operation: () => Promise<unknown>,
  indexName: string,
  label: string,
): Promise<void> {
  await assert.rejects(operation, (error: unknown) => {
    const pgError = error as { code?: string; message?: string };
    assert.equal(pgError.code, '23505', `${label}: expected SQLSTATE 23505, got ${pgError.code}: ${pgError.message}`);
    assert.ok(
      (pgError.message ?? '').includes(indexName),
      `${label}: expected the duplicate to name ${indexName}, got ${JSON.stringify(pgError.message)}`,
    );
    return true;
  }, `${label}: expected a unique violation`);
}

/**
 * ON DELETE RESTRICT raises 23001 (restrict_violation). The brief expected 23503,
 * which is the NO ACTION variant; Migration #8 keeps RESTRICT as instructed, so
 * the suite asserts the SQLSTATE the server actually produces for RESTRICT.
 */
async function expectDeleteRestricted(operation: () => Promise<unknown>, label: string): Promise<void> {
  await assert.rejects(operation, (error: unknown) => {
    const pgError = error as { code?: string; message?: string };
    assert.equal(pgError.code, '23001', `${label}: expected SQLSTATE 23001 from ON DELETE RESTRICT, got ${pgError.code}: ${pgError.message}`);
    return true;
  }, `${label}: expected the delete to be restricted`);
}

async function expectNoRecursion(operation: () => Promise<unknown>, label: string): Promise<void> {
  try {
    await operation();
  } catch (error) {
    const pgError = error as { code?: string; message?: string };
    assert.notEqual(pgError.code, '42P17', `${label}: infinite recursion detected: ${pgError.message}`);
    throw error;
  }
}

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

async function insertTrailer(owner: string, status: VehicleStatus): Promise<string> {
  const rows = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.trailers
       (owner_id, trailer_type, vehicle_status, vehicle_documents_verified)
     VALUES ($1, 'trailer', $2, $3)
     RETURNING id`,
    [owner, status, status === VehicleStatus.APPROVED],
  );
  const id = rows[0]?.id;
  assert.ok(id, 'seed trailer insert must return an id');
  return id;
}

interface LoadSeed {
  shipper?: string;
  status?: LoadStatus;
  cargoTitle?: string;
}

async function insertLoadSeeded(options: LoadSeed = {}): Promise<string> {
  const status = options.status ?? LoadStatus.DRAFT;
  const postedAt =
    status === LoadStatus.DRAFT ? null : new Date().toISOString();
  const cancelledAt = status === LoadStatus.CANCELLED ? new Date().toISOString() : null;

  const rows = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.loads
       (shipper_id, load_status, cargo_title, pickup_province, pickup_city,
        delivery_province, delivery_city, weight_kg, amount_irr, posted_at, cancelled_at)
     VALUES ($1, $2, $3, 'tehran', 'tehran', 'tabriz', 'tabriz', 1000, 1000000, $4, $5)
     RETURNING id`,
    [options.shipper ?? SHIPPER_OWNER, status, options.cargoTitle ?? 'seed cargo', postedAt, cancelledAt],
  );
  const id = rows[0]?.id;
  assert.ok(id, 'seed load insert must return an id');
  return id;
}

function freshPostedLoad(): Promise<string> {
  return insertLoadSeeded({ shipper: SHIPPER_OWNER, status: LoadStatus.POSTED });
}

interface OfferSeed {
  load?: string;
  driver?: string;
  vehicle?: string;
  trailer?: string | null;
  status?: OfferStatus;
  amount?: string;
  message?: string | null;
  expiresAt?: string | null;
}

async function insertOfferSeeded(options: OfferSeed = {}): Promise<string> {
  const load = options.load ?? (await freshPostedLoad());
  const status = options.status ?? OfferStatus.PENDING;
  const acceptedAt = status === OfferStatus.ACCEPTED ? new Date().toISOString() : null;
  const closedAt = [OfferStatus.REJECTED, OfferStatus.WITHDRAWN, OfferStatus.EXPIRED].includes(status)
    ? new Date().toISOString()
    : null;

  const rows = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.offers
       (load_id, driver_id, vehicle_id, trailer_id, offer_status, amount_irr,
        message, expires_at, accepted_at, closed_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     RETURNING id`,
    [
      load,
      options.driver ?? DRIVER_A,
      options.vehicle ?? vehicleA,
      options.trailer ?? null,
      status,
      options.amount ?? '1000',
      options.message ?? null,
      options.expiresAt ?? null,
      acceptedAt,
      closedAt,
    ],
  );
  const id = rows[0]?.id;
  assert.ok(id, 'seed offer insert must return an id');
  return id;
}

interface OfferWrite {
  load?: string;
  driver?: string;
  vehicle?: string;
  trailer?: string | null;
  status?: OfferStatus;
  amount?: string;
  message?: string | null;
  expiresAt?: string | null;
  acceptedAt?: string | null;
  closedAt?: string | null;
}

/** A client-context offer INSERT; driver and open load default to the main fixture. */
async function writeOffer(options: OfferWrite = {}): Promise<number> {
  return affected(
    `INSERT INTO public.offers
       (load_id, driver_id, vehicle_id, trailer_id, offer_status, amount_irr,
        message, expires_at, accepted_at, closed_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      options.load ?? loadPosted,
      options.driver ?? DRIVER_A,
      options.vehicle ?? vehicleA,
      options.trailer ?? null,
      options.status ?? OfferStatus.PENDING,
      options.amount ?? '1000',
      options.message ?? null,
      options.expiresAt ?? null,
      options.acceptedAt ?? null,
      options.closedAt ?? null,
    ],
  );
}

interface OfferRow {
  offer_status: string;
  has_accepted_at: boolean;
  has_closed_at: boolean;
}

async function offerRow(id: string): Promise<OfferRow> {
  const rows = await queryRows<OfferRow>(
    db,
    `SELECT offer_status,
            accepted_at IS NOT NULL AS has_accepted_at,
            closed_at IS NOT NULL AS has_closed_at
       FROM public.offers WHERE id = $1`,
    [id],
  );
  const row = rows[0];
  assert.ok(row, `offer ${id} must exist`);
  return row;
}

async function policySetsFrom(database: PGlite): Promise<Record<string, string[]>> {
  const rows = await queryRows<{ tablename: string; policyname: string }>(
    database,
    `SELECT tablename, policyname FROM pg_policies
      WHERE schemaname = 'public'
        AND tablename IN ('users', 'kyc_records', 'vehicles', 'trailers', 'loads')
      ORDER BY tablename, policyname`,
  );
  const sets: Record<string, string[]> = {};
  for (const row of rows) {
    (sets[row.tablename] ??= []).push(row.policyname);
  }
  return sets;
}

async function publicExecute(fn: string): Promise<boolean> {
  const rows = await queryRows<{ granted: boolean }>(
    db,
    `SELECT EXISTS (
       SELECT 1
         FROM pg_proc p,
              aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) acl
        WHERE p.oid = $1::regprocedure
          AND acl.grantee = 0
          AND acl.privilege_type = 'EXECUTE'
     ) AS granted`,
    [fn],
  );
  return Boolean(rows[0]?.granted);
}

before(async () => {
  db = await createDatabase();
  await applySqlFixture(db, 'auth-stub.sql');

  assert.match(MIGRATION_08, /^\d{14}_offers\.sql$/);
  const available = listMigrations();
  assert.ok(available.length >= 8, 'this suite expects at least Migrations #1 to #8');
  assert.deepEqual(available.slice(0, 8), MIGRATIONS, 'Migrations #1 to #8 must be the first eight migration files');

  const firstSeven = await applyMigrations(db, { only: MIGRATIONS.slice(0, 7) });
  assert.deepEqual(firstSeven, MIGRATIONS.slice(0, 7));
  phase7Policies = await policySetsFrom(db);

  const eighth = await applyMigrations(db, { only: [MIGRATION_08] });
  appliedMigrations = [...firstSeven, ...eighth];
  assert.deepEqual(appliedMigrations, MIGRATIONS);
  console.log('engine: local in-process PGlite/WASM — auth schema is a stub, not real Supabase auth');
  console.log('version:', (await queryRows<{ v: string }>(db, 'SELECT version() AS v'))[0]?.v);
  console.log('migrations applied:', appliedMigrations.join(', '));

  // Stands in for Supabase's authenticated role. DELETE is deliberately absent on
  // public.offers and public.loads: the API exposes no hard delete.
  await db.exec(`GRANT USAGE ON SCHEMA public TO ${TEST_ROLE};
    GRANT SELECT, INSERT, UPDATE, DELETE
      ON public.users, public.kyc_records, public.vehicles, public.trailers
      TO ${TEST_ROLE};
    GRANT SELECT, INSERT, UPDATE ON public.loads TO ${TEST_ROLE};
    GRANT SELECT, INSERT, UPDATE ON public.offers TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_current_user_role() TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_current_user_role_status() TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_current_user_has_approved_kyc() TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_user_is_active_approved_shipper(uuid) TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_user_owns_load(uuid) TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_load_accepts_offers(uuid) TO ${TEST_ROLE};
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
  await insertUser({
    id: DRIVER_SUSPENDED,
    phone: '09120000004',
    role: UserRole.DRIVER,
    status: UserRoleStatus.SUSPENDED,
  });
  await insertUser({ id: SHIPPER_OWNER, phone: '09120000005', role: UserRole.INDIVIDUAL_SHIPPER });
  await insertUser({ id: SHIPPER_OTHER, phone: '09120000006', role: UserRole.COMPANY_SHIPPER });
  await insertUser({ id: SHIPPER_PENDING_KYC, phone: '09120000007', role: UserRole.INDIVIDUAL_SHIPPER });
  await insertUser({
    id: SHIPPER_SUSPENDED,
    phone: '09120000008',
    role: UserRole.COMPANY_SHIPPER,
    status: UserRoleStatus.SUSPENDED,
  });
  await insertUser({ id: STAFF_OPS, phone: '09120000009', role: UserRole.OPS_ADMIN });
  await insertUser({ id: STAFF_SUPER, phone: '09120000010', role: UserRole.SUPER_ADMIN });
  await insertUser({ id: STAFF_FINANCE, phone: '09120000011', role: UserRole.FINANCE_ADMIN });
  await insertUser({ id: STAFF_ARBITRATOR, phone: '09120000012', role: UserRole.DISPUTE_ARBITRATOR });
  await insertUser({
    id: STAFF_OPS_SUSPENDED,
    phone: '09120000013',
    role: UserRole.OPS_ADMIN,
    status: UserRoleStatus.SUSPENDED,
  });

  await insertKyc(DRIVER_A, KycStatus.APPROVED);
  await insertKyc(DRIVER_B, KycStatus.APPROVED);
  await insertKyc(DRIVER_PENDING_KYC, KycStatus.PENDING);
  await insertKyc(DRIVER_SUSPENDED, KycStatus.APPROVED);
  await insertKyc(SHIPPER_OWNER, KycStatus.APPROVED);
  await insertKyc(SHIPPER_OTHER, KycStatus.APPROVED);
  await insertKyc(SHIPPER_PENDING_KYC, KycStatus.PENDING);
  await insertKyc(SHIPPER_SUSPENDED, KycStatus.APPROVED);

  vehicleA = await insertVehicle(DRIVER_A, VehicleStatus.APPROVED, '11A11111');
  vehicleAPending = await insertVehicle(DRIVER_A, VehicleStatus.PENDING_DOCS, '11A22222');
  trailerA = await insertTrailer(DRIVER_A, VehicleStatus.APPROVED);
  vehicleB = await insertVehicle(DRIVER_B, VehicleStatus.APPROVED, '22B11111');
  vehicleP = await insertVehicle(DRIVER_PENDING_KYC, VehicleStatus.APPROVED, '33P11111');
  vehicleS = await insertVehicle(DRIVER_SUSPENDED, VehicleStatus.APPROVED, '44S11111');

  loadPosted = await insertLoadSeeded({ shipper: SHIPPER_OWNER, status: LoadStatus.POSTED });
  loadDraft = await insertLoadSeeded({ shipper: SHIPPER_OWNER, status: LoadStatus.DRAFT });
  loadCancelled = await insertLoadSeeded({ shipper: SHIPPER_OWNER, status: LoadStatus.CANCELLED });
  loadOtherPosted = await insertLoadSeeded({ shipper: SHIPPER_OTHER, status: LoadStatus.POSTED });
  loadPendingShipperPosted = await insertLoadSeeded({
    shipper: SHIPPER_PENDING_KYC,
    status: LoadStatus.POSTED,
  });
  loadSuspendedShipperPosted = await insertLoadSeeded({
    shipper: SHIPPER_SUSPENDED,
    status: LoadStatus.POSTED,
  });
  loadVisible = await insertLoadSeeded({ shipper: SHIPPER_OWNER, status: LoadStatus.POSTED });

  offerAVisiblePending = await insertOfferSeeded({
    load: loadVisible,
    driver: DRIVER_A,
    vehicle: vehicleA,
  });
  offerAVisibleWithdrawn = await insertOfferSeeded({
    load: loadVisible,
    driver: DRIVER_A,
    vehicle: vehicleA,
    status: OfferStatus.WITHDRAWN,
  });
  offerBVisiblePending = await insertOfferSeeded({
    load: loadVisible,
    driver: DRIVER_B,
    vehicle: vehicleB,
  });

  // phase7Policies was captured on this same database immediately before #8 was
  // applied (see above): A9 and I9 compare against the Phase 1-G policy sets.
  console.log(
    'phase-7 policy sets:',
    Object.entries(phase7Policies)
      .map(([table, names]) => `${table}=${names.length}`)
      .join(', '),
  );
});

after(async () => {
  await db.close();
});

// ---------------------------------------------------------------------------
// Group A: application and isolation
// ---------------------------------------------------------------------------

test('A1: Migration #8 applies successfully and creates public.offers', async () => {
  assert.deepEqual(appliedMigrations, MIGRATIONS);
  assert.equal(
    await scalarInt(`SELECT count(*)::int AS n FROM information_schema.tables
                      WHERE table_schema = 'public' AND table_name = 'offers'`),
    1,
  );
});

test('A2: Migration #8 is re-appliable on the same database', async () => {
  await assert.doesNotReject(() => applyMigrations(db, { only: [MIGRATION_08] }));
  assert.equal(
    await scalarInt(`SELECT count(*)::int AS n FROM information_schema.tables
                      WHERE table_schema = 'public' AND table_name = 'offers'`),
    1,
  );
});

test('A3: the applied migration list is exactly #1 to #8', async () => {
  const available = listMigrations();
  assert.ok(available.length >= 8);
  assert.deepEqual(available.slice(0, 8), MIGRATIONS);
});

test('A4: public.offers has row level security enabled', async () => {
  const rows = await queryRows<{ relrowsecurity: boolean }>(
    db,
    `SELECT relrowsecurity FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = 'offers'`,
  );
  assert.equal(rows[0]?.relrowsecurity, true);
});

test('A5: no trips table exists', async () => {
  assert.equal(
    await scalarInt(`SELECT count(*)::int AS n FROM information_schema.tables
                      WHERE table_schema = 'public' AND table_name = 'trips'`),
    0,
  );
});

test('A6: no escrow, ledger, dispute or wallet table exists', async () => {
  assert.equal(
    await scalarInt(`SELECT count(*)::int AS n FROM information_schema.tables
                      WHERE table_schema = 'public'
                        AND (table_name ~ '(escrow|ledger|dispute|wallet)')`),
    0,
  );
});

test('A7: the public tables are exactly the six expected ones', async () => {
  const rows = await queryRows<{ tablename: string }>(
    db,
    `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`,
  );
  assert.deepEqual(
    rows.map((row) => row.tablename),
    ['kyc_records', 'loads', 'offers', 'trailers', 'users', 'vehicles'],
  );
});

test('A8: loads still has its six policies and two triggers', async () => {
  const policies = await queryRows<{ policyname: string }>(
    db,
    `SELECT policyname FROM pg_policies
      WHERE schemaname = 'public' AND tablename = 'loads' ORDER BY policyname`,
  );
  assert.deepEqual(policies.map((row) => row.policyname), [...LOAD_POLICY_NAMES].sort());

  const triggers = await queryRows<{ tgname: string }>(
    db,
    `SELECT tgname FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = 'loads' AND NOT t.tgisinternal
      ORDER BY tgname`,
  );
  assert.deepEqual(triggers.map((row) => row.tgname), ['loads_updated_at', 'tld_loads_guard_write']);
});

test('A9: Migration #8 added no policy and dropped none on the pre-existing tables', async () => {
  const current = await policySetsFrom(db);
  for (const table of ['users', 'kyc_records', 'vehicles', 'trailers', 'loads']) {
    assert.deepEqual(
      current[table],
      phase7Policies[table],
      `${table}: policy names must be unchanged by Migration #8`,
    );
  }
});

// ---------------------------------------------------------------------------
// Group B: structure
// ---------------------------------------------------------------------------

test('B1: offers has the 14 columns in order with the expected types', async () => {
  const rows = await queryRows<{ column_name: string; udt_name: string }>(
    db,
    `SELECT column_name, udt_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'offers'
      ORDER BY ordinal_position`,
  );
  assert.deepEqual(
    rows.map((row) => [row.column_name, row.udt_name]),
    OFFER_COLUMNS,
  );
});

test('B2: the four foreign keys are ON DELETE RESTRICT', async () => {
  const rows = await queryRows<{ conname: string; confdeltype: string; def: string }>(
    db,
    `SELECT c.conname, c.confdeltype, pg_get_constraintdef(c.oid) AS def
       FROM pg_constraint c
       JOIN pg_class t ON t.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = 'public' AND t.relname = 'offers' AND c.contype = 'f'
      ORDER BY c.conname`,
  );
  assert.equal(rows.length, 4);
  for (const row of rows) {
    assert.equal(row.confdeltype, 'r', `${row.conname}: ON DELETE RESTRICT expected`);
    assert.match(row.def, /ON DELETE RESTRICT$/, `${row.conname}: constraint definition`);
  }
  assert.ok(rows.some((row) => row.def.includes('FOREIGN KEY (load_id) REFERENCES loads(id)')));
  assert.ok(rows.some((row) => row.def.includes('FOREIGN KEY (driver_id) REFERENCES users(id)')));
  assert.ok(rows.some((row) => row.def.includes('FOREIGN KEY (vehicle_id) REFERENCES vehicles(id)')));
  assert.ok(rows.some((row) => row.def.includes('FOREIGN KEY (trailer_id) REFERENCES trailers(id)')));
});

test('B3: only trailer_id, message, expires_at, accepted_at and closed_at are nullable', async () => {
  const rows = await queryRows<{ column_name: string; is_nullable: string }>(
    db,
    `SELECT column_name, is_nullable FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'offers'
      ORDER BY ordinal_position`,
  );
  const nullable = rows.filter((row) => row.is_nullable === 'YES').map((row) => row.column_name);
  assert.deepEqual(nullable, ['trailer_id', 'message', 'expires_at', 'accepted_at', 'closed_at']);
  for (const name of OFFER_NOT_NULL) {
    assert.equal(
      rows.find((row) => row.column_name === name)?.is_nullable,
      'NO',
      `${name}: NOT NULL expected`,
    );
  }
});

test('B4: offer_status defaults to pending and currency to irr', async () => {
  const rows = await queryRows<{ column_name: string; column_default: string | null }>(
    db,
    `SELECT column_name, column_default FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'offers'
        AND column_name IN ('offer_status', 'currency', 'amount_irr')`,
  );
  const byName = new Map(rows.map((row) => [row.column_name, row.column_default]));
  assert.match(byName.get('offer_status') ?? '', /'pending'/);
  assert.match(byName.get('currency') ?? '', /'irr'/);
});

test('B5: amount_irr is a non-null bigint', async () => {
  const rows = await queryRows<{ data_type: string; udt_name: string; is_nullable: string }>(
    db,
    `SELECT data_type, udt_name, is_nullable FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'offers' AND column_name = 'amount_irr'`,
  );
  assert.equal(rows[0]?.udt_name, 'int8');
  assert.equal(rows[0]?.is_nullable, 'NO');
});

test('B6: the six named CHECK constraints exist', async () => {
  const rows = await queryRows<{ conname: string; contype: string; def: string }>(
    db,
    `SELECT c.conname, c.contype::text AS contype, pg_get_constraintdef(c.oid) AS def
       FROM pg_constraint c
       JOIN pg_class t ON t.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = 'public' AND t.relname = 'offers' AND c.contype = 'c'
      ORDER BY c.conname`,
  );
  assert.deepEqual(rows.map((row) => row.conname), OFFER_CHECKS);
  const byName = new Map(rows.map((row) => [row.conname, row.def]));
  assert.match(byName.get('offers_amount_nonnegative') ?? '', /amount_irr >= 0/);
  assert.match(byName.get('offers_currency_irr_only') ?? '', /currency = 'irr'/);
  assert.match(byName.get('offers_expires_after_creation') ?? '', /expires_at > created_at/);
  assert.match(byName.get('offers_accepted_at_consistency') ?? '', /accepted_at IS NOT NULL/);
  assert.match(byName.get('offers_closed_at_consistency') ?? '', /closed_at IS NOT NULL/);
});

test('B7: offers has an updated_at trigger and a write-guard trigger', async () => {
  const rows = await queryRows<{ tgname: string }>(
    db,
    `SELECT tgname FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = 'offers' AND NOT t.tgisinternal
      ORDER BY tgname`,
  );
  assert.deepEqual(rows.map((row) => row.tgname), ['offers_updated_at', 'tld_offers_guard_write']);
});

test('B8: offers has exactly five indexes plus the primary key', async () => {
  const rows = await queryRows<{ indexname: string }>(
    db,
    `SELECT indexname FROM pg_indexes
      WHERE schemaname = 'public' AND tablename = 'offers' ORDER BY indexname`,
  );
  assert.deepEqual(rows.map((row) => row.indexname), OFFER_INDEXES);
});

test('B9: offers_one_active_per_load_driver is a partial unique index over pending and accepted', async () => {
  const rows = await queryRows<{ indexdef: string }>(
    db,
    `SELECT indexdef FROM pg_indexes
      WHERE schemaname = 'public' AND tablename = 'offers'
        AND indexname = 'offers_one_active_per_load_driver'`,
  );
  const def = rows[0]?.indexdef ?? '';
  assert.match(def, /UNIQUE INDEX/);
  assert.match(def, /\(load_id, driver_id\)/);
  assert.match(def, /WHERE/);
  assert.match(def, /'pending'::offer_status/);
  assert.match(def, /'accepted'::offer_status/);
});

test('B10: offers_one_accepted_per_load is a partial unique index over accepted', async () => {
  const rows = await queryRows<{ indexdef: string }>(
    db,
    `SELECT indexdef FROM pg_indexes
      WHERE schemaname = 'public' AND tablename = 'offers'
        AND indexname = 'offers_one_accepted_per_load'`,
  );
  const def = rows[0]?.indexdef ?? '';
  assert.match(def, /UNIQUE INDEX/);
  assert.match(def, /\(load_id\)/);
  assert.match(def, /WHERE/);
  assert.match(def, /'accepted'::offer_status/);
});

test('B11: the public tld_ functions are the previous eleven plus the three new ones', async () => {
  const rows = await queryRows<{ proname: string }>(
    db,
    `SELECT proname FROM pg_proc
      WHERE pronamespace = 'public'::regnamespace AND proname LIKE 'tld\_%'
      ORDER BY proname`,
  );
  assert.deepEqual(rows.map((row) => row.proname), TLD_FUNCTIONS);
});

test('B12: the two visibility helpers are SECURITY DEFINER, pinned, and not executable by anon or PUBLIC', async () => {
  const helpers = [
    'public.tld_user_owns_load(uuid)',
    'public.tld_load_accepts_offers(uuid)',
  ];
  for (const fn of helpers) {
    const rows = await queryRows<{ prosecdef: boolean; proconfig: string[] | null; prorettype: string }>(
      db,
      `SELECT prosecdef, proconfig, format_type(prorettype, NULL) AS prorettype
         FROM pg_proc WHERE oid = $1::regprocedure`,
      [fn],
    );
    assert.equal(rows[0]?.prosecdef, true, `${fn}: SECURITY DEFINER expected`);
    assert.ok((rows[0]?.proconfig ?? []).includes('search_path=public'), `${fn}: pinned search_path expected`);
    assert.equal(rows[0]?.prorettype, 'boolean', `${fn}: boolean return expected`);
    assert.equal(
      await scalarInt(`SELECT has_function_privilege('authenticated', $1, 'EXECUTE')::int AS n`, [fn]),
      1,
      `${fn}: authenticated must execute it`,
    );
    assert.equal(
      await scalarInt(`SELECT has_function_privilege('anon', $1, 'EXECUTE')::int AS n`, [fn]),
      0,
      `${fn}: anon must not execute it`,
    );
    assert.equal(await publicExecute(fn), false, `${fn}: PUBLIC must not execute it`);
  }
});

test('B13: tld_offers_guard_write is a SECURITY DEFINER trigger function with no direct EXECUTE grant', async () => {
  const rows = await queryRows<{ prosecdef: boolean; proconfig: string[] | null; prorettype: string }>(
    db,
    `SELECT prosecdef, proconfig, format_type(prorettype, NULL) AS prorettype
       FROM pg_proc WHERE oid = 'public.tld_offers_guard_write()'::regprocedure`,
  );
  assert.equal(rows[0]?.prosecdef, true);
  assert.ok((rows[0]?.proconfig ?? []).includes('search_path=public'));
  assert.equal(rows[0]?.prorettype, 'trigger');
  assert.equal(
    await scalarInt(`SELECT has_function_privilege('authenticated', 'public.tld_offers_guard_write()', 'EXECUTE')::int AS n`),
    0,
  );
  assert.equal(
    await scalarInt(`SELECT has_function_privilege('anon', 'public.tld_offers_guard_write()', 'EXECUTE')::int AS n`),
    0,
  );
  assert.equal(await publicExecute('public.tld_offers_guard_write()'), false);
});

// ---------------------------------------------------------------------------
// Group C: CHECK constraints and foreign keys, owner context (backend path)
// ---------------------------------------------------------------------------

test('C1: amount_irr rejects a negative value and accepts zero and a positive value', async () => {
  await inTransaction(async () => {
    await db.exec('SAVEPOINT c1');
    await expectCheckViolation(() => writeOffer({ amount: '-1' }), 'C1 negative');
    await db.exec('ROLLBACK TO SAVEPOINT c1');

    assert.equal(await writeOffer({ amount: '0', load: await freshPostedLoad() }), 1);
    assert.equal(await writeOffer({ amount: '5000', load: await freshPostedLoad() }), 1);
  });
});

test('C2: message rejects an empty and a whitespace-only string and accepts NULL', async () => {
  await inTransaction(async () => {
    await db.exec('SAVEPOINT c2');
    await expectCheckViolation(() => writeOffer({ message: '' }), 'C2 empty');
    await db.exec('ROLLBACK TO SAVEPOINT c2');
    await db.exec('SAVEPOINT c2');
    await expectCheckViolation(() => writeOffer({ message: '   ' }), 'C2 whitespace');
    await db.exec('ROLLBACK TO SAVEPOINT c2');

    assert.equal(await writeOffer({ message: null }), 1);
  });
});

test('C3: expires_at must be after created_at and a later value is accepted', async () => {
  await inTransaction(async () => {
    const earlyLoad = await freshPostedLoad();
    await db.exec('SAVEPOINT c3');
    await expectCheckViolation(
      () =>
        db.query(
          `INSERT INTO public.offers (load_id, driver_id, vehicle_id, amount_irr, created_at, expires_at)
           VALUES ($1, $2, $3, 1000, now(), now() - interval '1 hour')`,
          [earlyLoad, DRIVER_A, vehicleA],
        ),
      'C3 earlier expires_at',
    );
    await db.exec('ROLLBACK TO SAVEPOINT c3');

    assert.equal(await writeOffer({ expiresAt: new Date(Date.now() + 3_600_000).toISOString() }), 1);
  });
});

test('C4: a pending offer with accepted_at set is rejected', async () => {
  await inTransaction(async () => {
    await expectCheckViolation(
      () => writeOffer({ acceptedAt: new Date().toISOString() }),
      'C4 pending with accepted_at',
    );
  });
});

test('C5: an accepted offer without accepted_at is rejected', async () => {
  await inTransaction(async () => {
    await expectCheckViolation(
      () => writeOffer({ status: OfferStatus.ACCEPTED, acceptedAt: null }),
      'C5 accepted without accepted_at',
    );
  });
});

test('C6: an accepted offer with closed_at set is rejected', async () => {
  await inTransaction(async () => {
    await expectCheckViolation(
      () =>
        writeOffer({
          status: OfferStatus.ACCEPTED,
          acceptedAt: new Date().toISOString(),
          closedAt: new Date().toISOString(),
        }),
      'C6 accepted with closed_at',
    );
  });
});

test('C7: rejected, withdrawn and expired each require closed_at', async () => {
  await inTransaction(async () => {
    for (const status of [OfferStatus.REJECTED, OfferStatus.WITHDRAWN, OfferStatus.EXPIRED]) {
      await db.exec('SAVEPOINT c7');
      await expectCheckViolation(() => writeOffer({ status, closedAt: null }), `C7 ${status} without closed_at`);
      await db.exec('ROLLBACK TO SAVEPOINT c7');
    }
  });
});

test('C8: a pending offer with closed_at set is rejected', async () => {
  await inTransaction(async () => {
    await expectCheckViolation(
      () => writeOffer({ closedAt: new Date().toISOString() }),
      'C8 pending with closed_at',
    );
  });
});

test('C9: a numeric 100.4 cast into amount_irr stores the bigint 100', async () => {
  // Canonical Money validation lives in @tld/contracts; the database only stores bigint.
  await inTransaction(async () => {
    const rows = await queryRows<{ id: string }>(
      db,
      `INSERT INTO public.offers (load_id, driver_id, vehicle_id, amount_irr)
       VALUES ($1, $2, $3, 100.4::numeric) RETURNING id`,
      [await freshPostedLoad(), DRIVER_A, vehicleA],
    );
    const id = rows[0]?.id;
    assert.ok(id);
    const read = await queryRows<{ amount: string }>(
      db,
      `SELECT amount_irr::text AS amount FROM public.offers WHERE id = $1`,
      [id],
    );
    assert.equal(read[0]?.amount, '100');
  });
});

test('C10: deleting a load with an offer is restricted by the foreign key; a load without offers deletes', async () => {
  await inTransaction(async () => {
    const withOffer = await freshPostedLoad();
    await insertOfferSeeded({ load: withOffer, driver: DRIVER_A, vehicle: vehicleA });

    // RESTRICT reports 23001 (restrict_violation); the brief expected 23503,
    // which describes the NO ACTION variant. The migration keeps RESTRICT.
    await db.exec('SAVEPOINT c10');
    await expectDeleteRestricted(() => affected('DELETE FROM public.loads WHERE id = $1', [withOffer]), 'C10');
    await db.exec('ROLLBACK TO SAVEPOINT c10');

    const withoutOffer = await freshPostedLoad();
    assert.equal(await affected('DELETE FROM public.loads WHERE id = $1', [withoutOffer]), 1);
  });
});

test('C11: deleting a vehicle referenced by an offer is restricted by the foreign key', async () => {
  await inTransaction(async () => {
    const vehicle = await insertVehicle(DRIVER_A, VehicleStatus.APPROVED, '11DEL001');
    await insertOfferSeeded({ load: await freshPostedLoad(), driver: DRIVER_A, vehicle });

    await db.exec('SAVEPOINT c11');
    await expectDeleteRestricted(() => affected('DELETE FROM public.vehicles WHERE id = $1', [vehicle]), 'C11');
    await db.exec('ROLLBACK TO SAVEPOINT c11');

    const unreferenced = await insertVehicle(DRIVER_A, VehicleStatus.APPROVED, '11DEL002');
    assert.equal(await affected('DELETE FROM public.vehicles WHERE id = $1', [unreferenced]), 1);
  });
});

// ---------------------------------------------------------------------------
// Group D: driver insert guard
// ---------------------------------------------------------------------------

test('D1: an active approved-KYC driver submits a pending offer on a posted load', async () => {
  await inTransaction(async () => {
    await actAs(DRIVER_A, async () => {
      assert.equal(await writeOffer(), 1);
    });
    await db.exec('RESET ROLE');
    const rows = await queryRows<{ offer_status: string; driver_id: string }>(
      db,
      `SELECT offer_status, driver_id FROM public.offers WHERE load_id = $1 AND driver_id = $2`,
      [loadPosted, DRIVER_A],
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.offer_status, OfferStatus.PENDING);
  });
});

test('D2: an approved trailer owned by the driver is accepted', async () => {
  await inTransaction(async () => {
    await actAs(DRIVER_A, async () => {
      assert.equal(await writeOffer({ trailer: trailerA }), 1);
    });
  });
});

test('D3: a vehicle still pending documents is refused by the trigger', async () => {
  await inTransaction(async () => {
    await actAs(DRIVER_A, async () => {
      await expectPrivilegeError(() => writeOffer({ vehicle: vehicleAPending }), VEHICLE_MESSAGE, 'D3');
    });
  });
  console.log('D3 layer: BEFORE trigger, SQLSTATE 42501');
});

test('D4: another driver\'s approved vehicle is refused by the trigger', async () => {
  await inTransaction(async () => {
    await actAs(DRIVER_A, async () => {
      await expectPrivilegeError(() => writeOffer({ vehicle: vehicleB }), VEHICLE_MESSAGE, 'D4');
    });
  });
  console.log('D4 layer: BEFORE trigger, SQLSTATE 42501');
});

test('D5: driver_id must be the authenticated user (trigger, not RLS)', async () => {
  await inTransaction(async () => {
    await actAs(DRIVER_A, async () => {
      await expectPrivilegeError(() => writeOffer({ driver: DRIVER_B }), DRIVER_ID_MESSAGE, 'D5');
    });
  });
  console.log('D5 layer: BEFORE trigger, SQLSTATE 42501 (fires before RLS WITH CHECK)');
});

test('D6: a driver whose KYC is pending is refused', async () => {
  await inTransaction(async () => {
    await actAs(DRIVER_PENDING_KYC, async () => {
      await expectPrivilegeError(
        () => writeOffer({ driver: DRIVER_PENDING_KYC, vehicle: vehicleP }),
        KYC_INSERT_MESSAGE,
        'D6',
      );
    });
  });
  console.log('D6 layer: BEFORE trigger, SQLSTATE 42501');
});

test('D7: a suspended driver is refused', async () => {
  await inTransaction(async () => {
    await actAs(DRIVER_SUSPENDED, async () => {
      await expectPrivilegeError(
        () => writeOffer({ driver: DRIVER_SUSPENDED, vehicle: vehicleS }),
        KYC_INSERT_MESSAGE,
        'D7',
      );
    });
  });
  console.log('D7 layer: BEFORE trigger, SQLSTATE 42501');
});

test('D8: a shipper cannot insert an offer', async () => {
  await inTransaction(async () => {
    await actAs(SHIPPER_OWNER, async () => {
      await expectPrivilegeError(() => writeOffer({ driver: SHIPPER_OWNER }), KYC_INSERT_MESSAGE, 'D8');
    });
  });
  console.log('D8 layer: BEFORE trigger, SQLSTATE 42501');
});

test('D9: staff cannot insert an offer', async () => {
  await inTransaction(async () => {
    await actAs(STAFF_OPS, async () => {
      await expectPrivilegeError(() => writeOffer({ driver: STAFF_OPS }), KYC_INSERT_MESSAGE, 'D9');
    });
  });
  console.log('D9 layer: BEFORE trigger, SQLSTATE 42501');
});

test('D10: a draft load does not accept offers', async () => {
  await inTransaction(async () => {
    await actAs(DRIVER_A, async () => {
      await expectPrivilegeError(() => writeOffer({ load: loadDraft }), LOAD_OPEN_MESSAGE, 'D10');
    });
  });
  console.log('D10 layer: BEFORE trigger, SQLSTATE 42501');
});

test('D11: a cancelled load does not accept offers', async () => {
  await inTransaction(async () => {
    await actAs(DRIVER_A, async () => {
      await expectPrivilegeError(() => writeOffer({ load: loadCancelled }), LOAD_OPEN_MESSAGE, 'D11');
    });
  });
  console.log('D11 layer: BEFORE trigger, SQLSTATE 42501');
});

test('D12: a posted load from a suspended shipper does not accept offers', async () => {
  await inTransaction(async () => {
    await actAs(DRIVER_A, async () => {
      await expectPrivilegeError(() => writeOffer({ load: loadSuspendedShipperPosted }), LOAD_OPEN_MESSAGE, 'D12');
    });
  });
  console.log('D12 layer: BEFORE trigger, SQLSTATE 42501');
});

test('D13: a posted load from a pending-KYC shipper does not accept offers', async () => {
  await inTransaction(async () => {
    await actAs(DRIVER_A, async () => {
      await expectPrivilegeError(() => writeOffer({ load: loadPendingShipperPosted }), LOAD_OPEN_MESSAGE, 'D13');
    });
  });
  console.log('D13 layer: BEFORE trigger, SQLSTATE 42501');
});

test('D14: a new offer must be pending (trigger, before the CHECK would fire)', async () => {
  await inTransaction(async () => {
    await actAs(DRIVER_A, async () => {
      await expectPrivilegeError(
        () => writeOffer({ status: OfferStatus.ACCEPTED, acceptedAt: new Date().toISOString() }),
        PENDING_START_MESSAGE,
        'D14',
      );
    });
  });
  console.log('D14 layer: BEFORE trigger, SQLSTATE 42501');
});

test('D15: a new offer may not pre-set accepted_at', async () => {
  await inTransaction(async () => {
    await actAs(DRIVER_A, async () => {
      await expectPrivilegeError(
        () => writeOffer({ acceptedAt: new Date().toISOString() }),
        PENDING_START_MESSAGE,
        'D15',
      );
    });
  });
  console.log('D15 layer: BEFORE trigger, SQLSTATE 42501');
});

test('D16: the service-role path may insert another driver with its vehicle and an expired status', async () => {
  await inTransaction(async () => {
    assert.equal(
      await writeOffer({
        driver: DRIVER_B,
        vehicle: vehicleB,
        status: OfferStatus.EXPIRED,
        closedAt: new Date().toISOString(),
      }),
      1,
    );
  });
});

// ---------------------------------------------------------------------------
// Group E: uniqueness and lifecycle at the database level
// ---------------------------------------------------------------------------

test('E1: one driver cannot hold two active offers on the same load', async () => {
  await inTransaction(async () => {
    await actAs(DRIVER_A, async () => {
      assert.equal(await writeOffer(), 1);
      await db.exec('SAVEPOINT e1');
      await expectUniqueViolation(() => writeOffer(), 'offers_one_active_per_load_driver', 'E1');
      await db.exec('ROLLBACK TO SAVEPOINT e1');
    });
  });
});

test('E2: two drivers may each hold a pending offer on the same load', async () => {
  await inTransaction(async () => {
    await actAs(DRIVER_A, async () => {
      assert.equal(await writeOffer(), 1);
    });
    await actAs(DRIVER_B, async () => {
      assert.equal(await writeOffer({ driver: DRIVER_B, vehicle: vehicleB }), 1);
    });
  });
});

test('E3: a driver may bid again after withdrawing', async () => {
  await inTransaction(async () => {
    await actAs(DRIVER_A, async () => {
      assert.equal(await writeOffer(), 1);
      assert.equal(
        await affected(
          `UPDATE public.offers SET offer_status = 'withdrawn'
            WHERE load_id = $1 AND driver_id = $2 AND offer_status = 'pending'`,
          [loadPosted, DRIVER_A],
        ),
        1,
      );
      assert.equal(await writeOffer(), 1);
    });
  });
});

test('E4: only one accepted offer per load is allowed', async () => {
  await inTransaction(async () => {
    assert.ok(await insertOfferSeeded({ load: loadPosted, status: OfferStatus.ACCEPTED, driver: DRIVER_A, vehicle: vehicleA }));
    await db.exec('SAVEPOINT e4');
    await expectUniqueViolation(
      () => insertOfferSeeded({ load: loadPosted, status: OfferStatus.ACCEPTED, driver: DRIVER_B, vehicle: vehicleB }),
      'offers_one_accepted_per_load',
      'E4',
    );
    await db.exec('ROLLBACK TO SAVEPOINT e4');
  });
});

test('E5: accepting a second pending offer when one is already accepted raises 23505', async () => {
  await inTransaction(async () => {
    assert.ok(await insertOfferSeeded({ load: loadPosted, status: OfferStatus.ACCEPTED, driver: DRIVER_A, vehicle: vehicleA }));
    const pendingB = await insertOfferSeeded({ load: loadPosted, driver: DRIVER_B, vehicle: vehicleB });
    await actAs(SHIPPER_OWNER, async () => {
      await expectUniqueViolation(
        () => affected(`UPDATE public.offers SET offer_status = 'accepted' WHERE id = $1`, [pendingB]),
        'offers_one_accepted_per_load',
        'E5',
      );
    });
  });
});

// ---------------------------------------------------------------------------
// Group F: driver update guard and RLS
// ---------------------------------------------------------------------------

test('F1: a driver may edit the message of its own pending offer', async () => {
  await inTransaction(async () => {
    const offer = await insertOfferSeeded();
    await actAs(DRIVER_A, async () => {
      assert.equal(
        await affected(`UPDATE public.offers SET message = 'new message' WHERE id = $1`, [offer]),
        1,
      );
    });
    await db.exec('RESET ROLE');
    const rows = await queryRows<{ offer_status: string; message: string | null }>(
      db,
      `SELECT offer_status, message FROM public.offers WHERE id = $1`,
      [offer],
    );
    assert.equal(rows[0]?.offer_status, OfferStatus.PENDING);
    assert.equal(rows[0]?.message, 'new message');
  });
});

test('F2: a driver may withdraw its own pending offer and the guard sets closed_at', async () => {
  await inTransaction(async () => {
    const offer = await insertOfferSeeded();
    await actAs(DRIVER_A, async () => {
      assert.equal(
        await affected(`UPDATE public.offers SET offer_status = 'withdrawn' WHERE id = $1`, [offer]),
        1,
      );
    });
    await db.exec('RESET ROLE');
    const row = await offerRow(offer);
    assert.equal(row.offer_status, OfferStatus.WITHDRAWN);
    assert.equal(row.has_closed_at, true);
    assert.equal(row.has_accepted_at, false);
  });
});

test('F3: a driver cannot accept its own offer', async () => {
  await inTransaction(async () => {
    const offer = await insertOfferSeeded();
    await actAs(DRIVER_A, async () => {
      await expectPrivilegeError(
        () => affected(`UPDATE public.offers SET offer_status = 'accepted' WHERE id = $1`, [offer]),
        DRIVER_TRANSITION_MESSAGE,
        'F3',
      );
    });
  });
});

test('F4: a driver cannot reject its own offer', async () => {
  await inTransaction(async () => {
    const offer = await insertOfferSeeded();
    await actAs(DRIVER_A, async () => {
      await expectPrivilegeError(
        () => affected(`UPDATE public.offers SET offer_status = 'rejected' WHERE id = $1`, [offer]),
        DRIVER_TRANSITION_MESSAGE,
        'F4',
      );
    });
  });
});

test('F5: a driver cannot mark its offer expired', async () => {
  await inTransaction(async () => {
    const offer = await insertOfferSeeded();
    await actAs(DRIVER_A, async () => {
      await expectPrivilegeError(
        () => affected(`UPDATE public.offers SET offer_status = 'expired' WHERE id = $1`, [offer]),
        DRIVER_TRANSITION_MESSAGE,
        'F5',
      );
    });
  });
  console.log('F3-F5 layer: BEFORE trigger, SQLSTATE 42501');
});

test('F6: a driver cannot change the amount', async () => {
  await inTransaction(async () => {
    const offer = await insertOfferSeeded();
    await actAs(DRIVER_A, async () => {
      await expectPrivilegeError(
        () => affected(`UPDATE public.offers SET amount_irr = 9999 WHERE id = $1`, [offer]),
        IMMUTABLE_MESSAGE,
        'F6',
      );
    });
  });
});

test('F7: a driver cannot change the vehicle', async () => {
  await inTransaction(async () => {
    const offer = await insertOfferSeeded();
    await actAs(DRIVER_A, async () => {
      await expectPrivilegeError(
        () => affected(`UPDATE public.offers SET vehicle_id = $2 WHERE id = $1`, [offer, vehicleAPending]),
        IMMUTABLE_MESSAGE,
        'F7',
      );
    });
  });
});

test('F8: a driver cannot move an offer to another load', async () => {
  await inTransaction(async () => {
    const offer = await insertOfferSeeded();
    await actAs(DRIVER_A, async () => {
      await expectPrivilegeError(
        () => affected(`UPDATE public.offers SET load_id = $2 WHERE id = $1`, [offer, loadDraft]),
        IMMUTABLE_MESSAGE,
        'F8',
      );
    });
  });
  console.log('F6-F8 layer: BEFORE trigger, SQLSTATE 42501');
});

test('F9: a driver cannot set a lifecycle timestamp directly', async () => {
  await inTransaction(async () => {
    const offer = await insertOfferSeeded();
    await actAs(DRIVER_A, async () => {
      await expectPrivilegeError(
        () => affected(`UPDATE public.offers SET closed_at = now() WHERE id = $1`, [offer]),
        LIFECYCLE_MESSAGE,
        'F9',
      );
    });
  });
});

test('F10: a driver cannot update another driver\'s offer (RLS USING hides it)', async () => {
  await inTransaction(async () => {
    const offer = await insertOfferSeeded();
    await actAs(DRIVER_B, async () => {
      assert.equal(
        await affected(`UPDATE public.offers SET message = 'hijack' WHERE id = $1`, [offer]),
        0,
      );
    });
  });
});

test('F11: a withdrawn offer is no longer updatable by its driver', async () => {
  await inTransaction(async () => {
    const offer = await insertOfferSeeded({ status: OfferStatus.WITHDRAWN });
    await actAs(DRIVER_A, async () => {
      assert.equal(
        await affected(`UPDATE public.offers SET message = 'late edit' WHERE id = $1`, [offer]),
        0,
      );
    });
  });
});

test('F12: a suspended driver cannot update its own pending offer', async () => {
  await inTransaction(async () => {
    const offer = await insertOfferSeeded({ driver: DRIVER_SUSPENDED, vehicle: vehicleS });
    await actAs(DRIVER_SUSPENDED, async () => {
      assert.equal(
        await affected(`UPDATE public.offers SET message = 'still here' WHERE id = $1`, [offer]),
        0,
      );
    });
  });
  console.log('F10-F12 layer: RLS USING produced affected 0 (no trigger error)');
});

// ---------------------------------------------------------------------------
// Group G: shipper decisions and the loads boundary
// ---------------------------------------------------------------------------

test('G1: the owning active approved-KYC shipper accepts a pending offer and accepted_at is set', async () => {
  await inTransaction(async () => {
    const offer = await insertOfferSeeded();
    await actAs(SHIPPER_OWNER, async () => {
      assert.equal(
        await affected(`UPDATE public.offers SET offer_status = 'accepted' WHERE id = $1`, [offer]),
        1,
      );
    });
    await db.exec('RESET ROLE');
    const row = await offerRow(offer);
    assert.equal(row.offer_status, OfferStatus.ACCEPTED);
    assert.equal(row.has_accepted_at, true);
    assert.equal(row.has_closed_at, false);
  });
});

test('G2: the owning shipper rejects a pending offer and closed_at is set', async () => {
  await inTransaction(async () => {
    const offer = await insertOfferSeeded();
    await actAs(SHIPPER_OWNER, async () => {
      assert.equal(
        await affected(`UPDATE public.offers SET offer_status = 'rejected' WHERE id = $1`, [offer]),
        1,
      );
    });
    await db.exec('RESET ROLE');
    const row = await offerRow(offer);
    assert.equal(row.offer_status, OfferStatus.REJECTED);
    assert.equal(row.has_closed_at, true);
    assert.equal(row.has_accepted_at, false);
  });
});

test('G3: a shipper cannot withdraw a driver offer', async () => {
  await inTransaction(async () => {
    const offer = await insertOfferSeeded();
    await actAs(SHIPPER_OWNER, async () => {
      await expectPrivilegeError(
        () => affected(`UPDATE public.offers SET offer_status = 'withdrawn' WHERE id = $1`, [offer]),
        SHIPPER_TRANSITION_MESSAGE,
        'G3',
      );
    });
  });
});

test('G4: a shipper cannot expire a driver offer', async () => {
  await inTransaction(async () => {
    const offer = await insertOfferSeeded();
    await actAs(SHIPPER_OWNER, async () => {
      await expectPrivilegeError(
        () => affected(`UPDATE public.offers SET offer_status = 'expired' WHERE id = $1`, [offer]),
        SHIPPER_TRANSITION_MESSAGE,
        'G4',
      );
    });
  });
});

test('G5: a shipper cannot change the offered amount', async () => {
  await inTransaction(async () => {
    const offer = await insertOfferSeeded();
    await actAs(SHIPPER_OWNER, async () => {
      await expectPrivilegeError(
        () => affected(`UPDATE public.offers SET amount_irr = 1 WHERE id = $1`, [offer]),
        IMMUTABLE_MESSAGE,
        'G5',
      );
    });
  });
  console.log('G3-G5 layer: BEFORE trigger, SQLSTATE 42501');
});

test('G6: another shipper cannot decide an offer on a load it does not own', async () => {
  await inTransaction(async () => {
    const offer = await insertOfferSeeded();
    await actAs(SHIPPER_OTHER, async () => {
      assert.equal(
        await affected(`UPDATE public.offers SET offer_status = 'accepted' WHERE id = $1`, [offer]),
        0,
      );
    });
  });
});

test('G7: a shipper whose KYC is pending cannot decide an offer', async () => {
  await inTransaction(async () => {
    const offer = await insertOfferSeeded({ load: loadPendingShipperPosted });
    await actAs(SHIPPER_PENDING_KYC, async () => {
      await expectPrivilegeError(
        () => affected(`UPDATE public.offers SET offer_status = 'accepted' WHERE id = $1`, [offer]),
        SHIPPER_KYC_MESSAGE,
        'G7',
      );
    });
  });
  console.log('G7 layer: BEFORE trigger, SQLSTATE 42501 (RLS USING passes for the owner)');
});

test('G8: a suspended shipper cannot decide an offer on its own load', async () => {
  await inTransaction(async () => {
    const offer = await insertOfferSeeded({ load: loadSuspendedShipperPosted });
    await actAs(SHIPPER_SUSPENDED, async () => {
      assert.equal(
        await affected(`UPDATE public.offers SET offer_status = 'accepted' WHERE id = $1`, [offer]),
        0,
      );
    });
  });
});

test('G9: an already accepted offer is no longer decidable by the shipper', async () => {
  await inTransaction(async () => {
    const offer = await insertOfferSeeded({ status: OfferStatus.ACCEPTED });
    await actAs(SHIPPER_OWNER, async () => {
      assert.equal(
        await affected(`UPDATE public.offers SET offer_status = 'rejected' WHERE id = $1`, [offer]),
        0,
      );
    });
  });
  console.log('G6/G8/G9 layer: RLS USING produced affected 0 (no trigger error)');
});

test('G10: a shipper cannot set accepted_at directly', async () => {
  await inTransaction(async () => {
    const offer = await insertOfferSeeded();
    await actAs(SHIPPER_OWNER, async () => {
      await expectPrivilegeError(
        () => affected(`UPDATE public.offers SET accepted_at = now() WHERE id = $1`, [offer]),
        LIFECYCLE_MESSAGE,
        'G10',
      );
    });
  });
});

test('G11: accepting an offer does not change the load status in the same statement', async () => {
  await inTransaction(async () => {
    const offer = await insertOfferSeeded();
    await actAs(SHIPPER_OWNER, async () => {
      assert.equal(
        await affected(`UPDATE public.offers SET offer_status = 'accepted' WHERE id = $1`, [offer]),
        1,
      );
    });
    await db.exec('RESET ROLE');
    const rows = await queryRows<{ load_status: string }>(
      db,
      `SELECT load_status FROM public.loads WHERE id = $1`,
      [loadPosted],
    );
    assert.equal(rows[0]?.load_status, LoadStatus.POSTED);
  });
});

test('G12: a shipper cannot move a posted load to offer_accepted (still backend-controlled)', async () => {
  await inTransaction(async () => {
    await actAs(SHIPPER_OWNER, async () => {
      await expectPrivilegeError(
        () => affected(`UPDATE public.loads SET load_status = 'offer_accepted' WHERE id = $1`, [loadPosted]),
        LOAD_TRANSITION_MESSAGE,
        'G12',
      );
    });
  });
  console.log('G12 layer: Migration #7 BEFORE trigger on loads, SQLSTATE 42501');
});

// ---------------------------------------------------------------------------
// Group H: staff is read-only and the backend path
// ---------------------------------------------------------------------------

async function staffUpdateAttempt(userId: string, label: string): Promise<void> {
  await inTransaction(async () => {
    const offer = await insertOfferSeeded();
    await actAs(userId, async () => {
      assert.equal(
        await affected(`UPDATE public.offers SET message = 'staff edit' WHERE id = $1`, [offer]),
        0,
        `${label}: staff must not update an offer`,
      );
    });
  });
}

test('H1: ops_admin cannot update an offer', () => staffUpdateAttempt(STAFF_OPS, 'H1'));
test('H2: super_admin cannot update an offer', () => staffUpdateAttempt(STAFF_SUPER, 'H2'));
test('H3: finance_admin cannot update an offer', () => staffUpdateAttempt(STAFF_FINANCE, 'H3'));
test('H4: dispute_arbitrator cannot update an offer', () => staffUpdateAttempt(STAFF_ARBITRATOR, 'H4'));

test('H5: a suspended staff member sees no offers', async () => {
  await inTransaction(async () => {
    await actAs(STAFF_OPS_SUSPENDED, async () => {
      assert.equal(await scalarInt('SELECT count(*)::int AS n FROM public.offers'), 0);
    });
  });
});

test('H6: the backend may move a pending offer to expired with closed_at', async () => {
  await inTransaction(async () => {
    const offer = await insertOfferSeeded();
    assert.equal(
      await affected(
        `UPDATE public.offers SET offer_status = 'expired', closed_at = now() WHERE id = $1`,
        [offer],
      ),
      1,
    );
    const row = await offerRow(offer);
    assert.equal(row.offer_status, OfferStatus.EXPIRED);
    assert.equal(row.has_closed_at, true);
  });
});

test('H7: the backend may move an accepted offer back to pending with accepted_at cleared', async () => {
  await inTransaction(async () => {
    const offer = await insertOfferSeeded({ status: OfferStatus.ACCEPTED });
    assert.equal(
      await affected(
        `UPDATE public.offers SET offer_status = 'pending', accepted_at = NULL WHERE id = $1`,
        [offer],
      ),
      1,
    );
    const row = await offerRow(offer);
    assert.equal(row.offer_status, OfferStatus.PENDING);
    assert.equal(row.has_accepted_at, false);
  });
});

// ---------------------------------------------------------------------------
// Group I: non-recursive visibility
// ---------------------------------------------------------------------------

function sorted(ids: string[]): string[] {
  return [...ids].sort();
}

async function visibleOfferIdsFor(loadId: string): Promise<string[]> {
  const rows = await queryRows<{ id: string }>(
    db,
    `SELECT id FROM public.offers WHERE load_id = $1 ORDER BY id`,
    [loadId],
  );
  return rows.map((row) => row.id);
}

test('I1: a driver sees its own offers across statuses', async () => {
  await inTransaction(async () => {
    await actAs(DRIVER_A, async () => {
      assert.deepEqual(
        sorted(await visibleOfferIdsFor(loadVisible)),
        sorted([offerAVisiblePending, offerAVisibleWithdrawn]),
      );
    });
  });
});

test('I2: a driver does not see another driver\'s offer on the same load', async () => {
  await inTransaction(async () => {
    await actAs(DRIVER_A, async () => {
      assert.equal(
        await scalarInt('SELECT count(*)::int AS n FROM public.offers WHERE id = $1', [offerBVisiblePending]),
        0,
      );
    });
  });
});

test('I3: the owning shipper sees every offer on its load, from both drivers', async () => {
  await inTransaction(async () => {
    await actAs(SHIPPER_OWNER, async () => {
      assert.deepEqual(
        sorted(await visibleOfferIdsFor(loadVisible)),
        sorted([offerAVisiblePending, offerAVisibleWithdrawn, offerBVisiblePending]),
      );
    });
  });
});

test('I4: another shipper sees no offer on a load it does not own', async () => {
  await inTransaction(async () => {
    await actAs(SHIPPER_OTHER, async () => {
      assert.equal(await visibleOfferIdsFor(loadVisible).then((ids) => ids.length), 0);
    });
  });
});

test('I5: each active staff role sees every offer', async () => {
  for (const staff of [STAFF_OPS, STAFF_SUPER, STAFF_FINANCE, STAFF_ARBITRATOR]) {
    await inTransaction(async () => {
      await actAs(staff, async () => {
        assert.deepEqual(
          sorted(await visibleOfferIdsFor(loadVisible)),
          sorted([offerAVisiblePending, offerAVisibleWithdrawn, offerBVisiblePending]),
          `${staff}: full offer visibility expected`,
        );
      });
    });
  }
});

test('I6: a suspended staff member sees nothing', async () => {
  await inTransaction(async () => {
    await actAs(STAFF_OPS_SUSPENDED, async () => {
      assert.equal(await scalarInt('SELECT count(*)::int AS n FROM public.offers'), 0);
    });
  });
});

test('I7: driver and shipper SELECTs on offers and loads raise no 42P17', async () => {
  await inTransaction(async () => {
    await actAs(DRIVER_A, async () => {
      await expectNoRecursion(() => queryRows(db, 'SELECT id FROM public.offers'), 'I7 driver offers');
      await expectNoRecursion(() => queryRows(db, 'SELECT id FROM public.loads'), 'I7 driver loads');
    });
    await db.exec('RESET ROLE');
    await actAs(SHIPPER_OWNER, async () => {
      await expectNoRecursion(() => queryRows(db, 'SELECT id FROM public.offers'), 'I7 shipper offers');
      await expectNoRecursion(() => queryRows(db, 'SELECT id FROM public.loads'), 'I7 shipper loads');
    });
  });
});

test('I8: an offer on a draft or cancelled load does not make that load visible to its driver', async () => {
  await inTransaction(async () => {
    await insertOfferSeeded({ load: loadDraft });
    await insertOfferSeeded({ load: loadCancelled });
    await actAs(DRIVER_A, async () => {
      const rows = await queryRows<{ id: string }>(
        db,
        `SELECT id FROM public.loads WHERE id = ANY($1::uuid[])`,
        [[loadDraft, loadCancelled, loadPosted]],
      );
      assert.deepEqual(rows.map((row) => row.id), [loadPosted]);
    });
  });
});

test('I9: Migration #8 changed no loads policy', async () => {
  const current = await policySetsFrom(db);
  assert.deepEqual(current.loads, phase7Policies.loads);
});

// ---------------------------------------------------------------------------
// Group J: RLS policies and privileges
// ---------------------------------------------------------------------------

test('J1: offers has row level security enabled and six policies', async () => {
  assert.equal(
    await scalarInt(`SELECT count(*)::int AS n FROM pg_policies
                      WHERE schemaname = 'public' AND tablename = 'offers'`),
    6,
  );
});

test('J2: the six policy names and commands are the expected ones', async () => {
  const rows = await queryRows<{ policyname: string; cmd: string }>(
    db,
    `SELECT policyname, cmd FROM pg_policies
      WHERE schemaname = 'public' AND tablename = 'offers' ORDER BY policyname`,
  );
  assert.deepEqual(rows.map((row) => row.policyname), OFFER_POLICY_NAMES);
  assert.deepEqual(
    rows.map((row) => row.cmd),
    ['INSERT', 'SELECT', 'SELECT', 'SELECT', 'UPDATE', 'UPDATE'],
  );
});

test('J3: policy expressions express ownership and the status boundary', async () => {
  const rows = await queryRows<{ policyname: string; qual: string | null; with_check: string | null }>(
    db,
    `SELECT policyname, qual, with_check FROM pg_policies
      WHERE schemaname = 'public' AND tablename = 'offers'`,
  );
  const byName = new Map(rows.map((row) => [row.policyname, row]));

  assert.match(byName.get('offers_select_driver_own')?.qual ?? '', /driver_id = auth\.uid\(\)/);
  assert.match(byName.get('offers_select_shipper_load')?.qual ?? '', /tld_user_owns_load\(load_id\)/);
  const staffQual = byName.get('offers_select_staff')?.qual ?? '';
  for (const role of ['super_admin', 'ops_admin', 'finance_admin', 'dispute_arbitrator']) {
    assert.match(staffQual, new RegExp(role), `staff SELECT policy must include ${role}`);
  }
  assert.match(staffQual, /tld_current_user_role_status\(\) = 'active'/);

  const insertCheck = byName.get('offers_insert_driver_own')?.with_check ?? '';
  assert.match(insertCheck, /driver_id = auth\.uid\(\)/);
  assert.match(insertCheck, /tld_current_user_role\(\) = 'driver'/);
  assert.match(insertCheck, /tld_current_user_role_status\(\) = 'active'/);
  assert.match(insertCheck, /tld_current_user_has_approved_kyc\(\)/);
  assert.match(insertCheck, /offer_status = 'pending'/);
  assert.match(insertCheck, /accepted_at IS NULL/);
  assert.match(insertCheck, /closed_at IS NULL/);

  const driverUpdate = byName.get('offers_update_driver_own');
  assert.match(driverUpdate?.qual ?? '', /offer_status = 'pending'/);
  assert.match(driverUpdate?.with_check ?? '', /offer_status = ANY/);

  const shipperUpdate = byName.get('offers_update_shipper_load');
  assert.match(shipperUpdate?.qual ?? '', /tld_user_owns_load\(load_id\)/);
  assert.match(shipperUpdate?.with_check ?? '', /offer_status = ANY/);
});

test('J4: offers has no DELETE policy', async () => {
  assert.equal(
    await scalarInt(`SELECT count(*)::int AS n FROM pg_policies
                      WHERE schemaname = 'public' AND tablename = 'offers' AND cmd = 'DELETE'`),
    0,
  );
});

test('J5: authenticated has SELECT, INSERT and UPDATE on offers but not DELETE', async () => {
  const expected: Array<[string, number]> = [
    ['SELECT', 1],
    ['INSERT', 1],
    ['UPDATE', 1],
    ['DELETE', 0],
  ];
  for (const [privilege, want] of expected) {
    assert.equal(
      await scalarInt(`SELECT has_table_privilege('authenticated', 'public.offers', $1)::int AS n`, [privilege]),
      want,
      `authenticated ${privilege}`,
    );
  }
});

test('J6: anon holds no privilege on offers', async () => {
  for (const privilege of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
    assert.equal(
      await scalarInt(`SELECT has_table_privilege('anon', 'public.offers', $1)::int AS n`, [privilege]),
      0,
      `anon ${privilege}`,
    );
  }
});

test('J7: load privileges are unchanged from Migration #7', async () => {
  const expected: Array<[string, number]> = [
    ['SELECT', 1],
    ['INSERT', 1],
    ['UPDATE', 1],
    ['DELETE', 0],
  ];
  for (const [privilege, want] of expected) {
    assert.equal(
      await scalarInt(`SELECT has_table_privilege('authenticated', 'public.loads', $1)::int AS n`, [privilege]),
      want,
      `authenticated loads ${privilege}`,
    );
  }
  for (const privilege of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
    assert.equal(
      await scalarInt(`SELECT has_table_privilege('anon', 'public.loads', $1)::int AS n`, [privilege]),
      0,
      `anon loads ${privilege}`,
    );
  }
});

test('J8: offers has no fee, tax, net, escrow or ledger column', async () => {
  assert.equal(
    await scalarInt(`SELECT count(*)::int AS n FROM information_schema.columns
                      WHERE table_schema = 'public' AND table_name = 'offers'
                        AND column_name ~ '(fee|tax|net|escrow|ledger)'`),
    0,
  );
});

test('J9: no trips relation, type or function exists', async () => {
  assert.equal(await scalarInt(`SELECT count(*)::int AS n FROM pg_class WHERE relname = 'trips'`), 0);
  assert.equal(await scalarInt(`SELECT count(*)::int AS n FROM pg_type WHERE typname = 'trips'`), 0);
  assert.equal(await scalarInt(`SELECT count(*)::int AS n FROM pg_proc WHERE proname ~ '(^|_)trips?($|_)'`), 0);
});
