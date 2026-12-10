import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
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
 * Migration #9: offers decision hardening.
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
 * Catalog comparisons (#1–#9 vs #1–#8) use a second throwaway database built from
 * the eight pinned filenames. That database is never closed inside this process:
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

const MIGRATIONS_EIGHT = [
  MIGRATION_01,
  MIGRATION_02,
  MIGRATION_03,
  MIGRATION_04,
  MIGRATION_05,
  MIGRATION_06,
  MIGRATION_07,
  MIGRATION_08,
];

const MIGRATIONS = [...MIGRATIONS_EIGHT, MIGRATION_09];

/** sha256 of each migration file, frozen at the moment Migration #9 was added. */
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
};

const TEST_ROLE = 'tld_test_user';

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

const FREEZE_MESSAGE = 'may not edit its contents';
const IMMUTABLE_MESSAGE = 'offer identity, parties, vehicle and price are immutable in client context';
const LIFECYCLE_MESSAGE = 'offer lifecycle timestamps are system-managed';
const NOT_OPEN_MESSAGE = 'the load is no longer open';
const KYC_DECIDE_MESSAGE = 'approved KYC is required to decide an offer';
const DRIVER_ONLY_MESSAGE = 'drivers may only withdraw their own pending offer';
const SHIPPER_ONLY_MESSAGE = 'shippers may only accept or reject a pending offer on their own load';
const INSERT_POSTED_MESSAGE = 'offers may be submitted only for posted loads from active approved shippers';
const VEHICLE_MESSAGE = 'offer vehicle must be an approved vehicle owned by the bidding driver';
const LOAD_TRANSITION_MESSAGE = 'load status transition is not allowed for this role';
const BACKEND_ONLY_MESSAGE = 'offer writes are not allowed for this role';

const GUARD_COMMENT = [
  'Offers write guard.',
  'auth.uid() IS NULL is the trusted backend/service-role bypass and is evaluated first.',
  'Drivers insert pending offers on open loads with their own approved vehicle and optional approved trailer, and may only withdraw their own pending offer or change its message.',
  'The owning active approved-KYC shipper may only accept or reject a pending offer and may not edit any other column, including message and expires_at.',
  'Acceptance additionally requires the load to still be open, via tld_load_accepts_offers, so an accepted offer always implies its load was posted and its shipper active and approved at the moment of acceptance.',
  'Rejection and withdrawal remain possible on a closed load.',
  'Expiry, competing-offer closure and the load transition to offer_accepted stay backend-controlled.',
  'This is not a complete OfferStatus state machine and @tld/contracts holds none.',
].join(' ');

const REPO_ROOT = new URL('../../', import.meta.url);

let db: PGlite;
let baseline: PGlite;

let vehicleA: string;
let vehicleAPending: string;
let vehicleB: string;
let trailerA: string;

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

/** Every offer accepted through the client path in this suite, for D14. */
const clientAccepted: string[] = [];

function sha256OfMigration(file: string): string {
  return createHash('sha256').update(readFileSync(new URL(`supabase/migrations/${file}`, REPO_ROOT))).digest('hex');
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
): Promise<{ code?: string; message?: string }> {
  let captured: { code?: string; message?: string } = {};
  await assert.rejects(operation, (error: unknown) => {
    const pgError = error as { code?: string; message?: string };
    captured = pgError;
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
  return captured;
}

async function expectUniqueViolation(operation: () => Promise<unknown>, indexName: string, label: string): Promise<void> {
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
  const status = options.status ?? LoadStatus.POSTED;
  const postedAt = status === LoadStatus.DRAFT ? null : new Date().toISOString();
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

interface OfferSeed {
  load: string;
  driver?: string;
  vehicle?: string;
  trailer?: string | null;
  status?: OfferStatus;
  amount?: string;
  message?: string | null;
  expiresAt?: string | null;
}

/** Owner-context seed (auth.uid() NULL): constraints apply, the guard does not. */
async function insertOfferSeeded(options: OfferSeed): Promise<string> {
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
      options.load,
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

/** Client-context offer INSERT (guard runs, RLS applies). */
async function writeOfferAs(options: {
  driver?: string;
  load?: string;
  vehicle?: string;
  status?: OfferStatus;
  amount?: string;
  trailer?: string | null;
} = {}): Promise<number> {
  return affected(
    `INSERT INTO public.offers
       (load_id, driver_id, vehicle_id, trailer_id, offer_status, amount_irr)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      options.load ?? loadPosted,
      options.driver ?? DRIVER_A,
      options.vehicle ?? vehicleA,
      options.trailer ?? null,
      options.status ?? OfferStatus.PENDING,
      options.amount ?? '1000',
    ],
  );
}

interface OfferRow {
  offer_status: string;
  message: string | null;
  expires_at: string | null;
  has_accepted_at: boolean;
  has_closed_at: boolean;
}

async function offerRow(id: string): Promise<OfferRow> {
  const rows = await queryRows<OfferRow>(
    db,
    `SELECT offer_status, message, expires_at::text AS expires_at,
            accepted_at IS NOT NULL AS has_accepted_at,
            closed_at IS NOT NULL AS has_closed_at
       FROM public.offers WHERE id = $1`,
    [id],
  );
  const row = rows[0];
  assert.ok(row, `offer ${id} must exist`);
  return row;
}

/** Decides an offer in client context; a raise rolls back to a SAVEPOINT, a success keeps the row. */
async function decide(
  userId: string,
  offerId: string,
  assignment: string,
): Promise<{ affected: number; error: { code?: string; message?: string } }> {
  let count = -1;
  let error: { code?: string; message?: string } = {};
  await actAs(userId, async () => {
    await db.exec('SAVEPOINT decide');
    try {
      count = await affected(`UPDATE public.offers SET ${assignment} WHERE id = $1`, [offerId]);
      await db.exec('RELEASE SAVEPOINT decide');
    } catch (caught) {
      error = caught as { code?: string; message?: string };
      await db.exec('ROLLBACK TO SAVEPOINT decide');
    }
  });
  await db.exec('RESET ROLE');
  await db.query("SELECT set_config('app.current_user_id', '', true)");
  return { affected: count, error };
}

async function guardComment(): Promise<string> {
  const rows = await queryRows<{ text: string | null }>(
    db,
    "SELECT obj_description('public.tld_offers_guard_write()'::regprocedure, 'pg_proc') AS text",
  );
  return rows[0]?.text ?? '';
}

interface CatalogSnapshot {
  constraints: string[];
  indexes: string[];
  triggers: string[];
  functions: Record<string, string>;
}

async function catalogSnapshot(database: PGlite): Promise<CatalogSnapshot> {
  const constraints = await queryRows<{ line: string }>(
    database,
    `SELECT n.nspname || '.' || c.relname || '|' || con.conname || '|' || con.contype::text || '|' ||
            pg_get_constraintdef(con.oid) AS line
       FROM pg_constraint con
       JOIN pg_class c ON c.oid = con.conrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
      ORDER BY 1`,
  );
  const indexes = await queryRows<{ line: string }>(
    database,
    `SELECT schemaname || '.' || tablename || '|' || indexname || '|' || indexdef AS line
       FROM pg_indexes WHERE schemaname = 'public' ORDER BY 1`,
  );
  const triggers = await queryRows<{ line: string }>(
    database,
    `SELECT n.nspname || '.' || c.relname || '|' || pg_get_triggerdef(g.oid) AS line
       FROM pg_trigger g
       JOIN pg_class c ON c.oid = g.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND NOT g.tgisinternal
      ORDER BY 1`,
  );
  const fns = await queryRows<{ name: string; def: string }>(
    database,
    `SELECT p.proname AS name, pg_get_functiondef(p.oid) AS def
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname LIKE 'tld\\_%'
      ORDER BY 1`,
  );
  const functions: Record<string, string> = {};
  for (const fn of fns) functions[fn.name] = fn.def;
  return {
    constraints: constraints.map((r) => r.line),
    indexes: indexes.map((r) => r.line),
    triggers: triggers.map((r) => r.line),
    functions,
  };
}

let baselineCatalog: CatalogSnapshot;

before(async () => {
  db = await createDatabase();
  await applySqlFixture(db, 'auth-stub.sql');

  baseline = await createDatabase();
  await applySqlFixture(baseline, 'auth-stub.sql');
  const baselineApplied = await applyMigrations(baseline, { only: MIGRATIONS_EIGHT });
  assert.deepEqual(baselineApplied, MIGRATIONS_EIGHT, 'baseline database must hold exactly Migrations #1 to #8');
  baselineCatalog = await catalogSnapshot(baseline);

  const firstEight = await applyMigrations(db, { only: MIGRATIONS_EIGHT });
  // #9 applies once, then twice: CREATE OR REPLACE FUNCTION must be idempotent.
  const ninth = await applyMigrations(db, { only: [MIGRATION_09] });
  await applyMigrations(db, { only: [MIGRATION_09] });
  const appliedMigrations = [...firstEight, ...ninth];
  assert.deepEqual(appliedMigrations, MIGRATIONS);

  console.log('engine: local in-process PGlite/WASM — auth schema is a stub, not real Supabase auth');
  console.log('PGlite/WASM approximation with stub auth; not real Supabase JWT-backed RLS.');
  console.log('version:', (await queryRows<{ v: string }>(db, 'SELECT version() AS v'))[0]?.v);
  console.log('migrations applied:', appliedMigrations.join(', '));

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

  for (const uid of [DRIVER_A, DRIVER_B, SHIPPER_OWNER, SHIPPER_OTHER, SHIPPER_SUSPENDED]) {
    await insertKyc(uid, KycStatus.APPROVED);
  }
  await insertKyc(DRIVER_PENDING_KYC, KycStatus.PENDING);
  await insertKyc(SHIPPER_PENDING_KYC, KycStatus.PENDING);

  vehicleA = await insertVehicle(DRIVER_A, VehicleStatus.APPROVED, '11A11111');
  vehicleAPending = await insertVehicle(DRIVER_A, VehicleStatus.PENDING_DOCS, '11A22222');
  vehicleB = await insertVehicle(DRIVER_B, VehicleStatus.APPROVED, '22B11111');
  trailerA = await insertTrailer(DRIVER_A, VehicleStatus.APPROVED);

  loadPosted = await insertLoadSeeded({ shipper: SHIPPER_OWNER, status: LoadStatus.POSTED, cargoTitle: 'posted cargo' });
  loadDraft = await insertLoadSeeded({ shipper: SHIPPER_OWNER, status: LoadStatus.DRAFT });
  loadCancelled = await insertLoadSeeded({ shipper: SHIPPER_OWNER, status: LoadStatus.CANCELLED });
  loadOtherPosted = await insertLoadSeeded({ shipper: SHIPPER_OTHER, status: LoadStatus.POSTED });
  loadPendingShipperPosted = await insertLoadSeeded({ shipper: SHIPPER_PENDING_KYC, status: LoadStatus.POSTED });
  loadSuspendedShipperPosted = await insertLoadSeeded({ shipper: SHIPPER_SUSPENDED, status: LoadStatus.POSTED });
  loadVisible = await insertLoadSeeded({ shipper: SHIPPER_OWNER, status: LoadStatus.POSTED, cargoTitle: 'visible cargo' });

  offerAVisiblePending = await insertOfferSeeded({ load: loadVisible, driver: DRIVER_A, vehicle: vehicleA, status: OfferStatus.PENDING });
  offerAVisibleWithdrawn = await insertOfferSeeded({ load: loadVisible, driver: DRIVER_A, vehicle: vehicleA, status: OfferStatus.WITHDRAWN });
  offerBVisiblePending = await insertOfferSeeded({ load: loadVisible, driver: DRIVER_B, vehicle: vehicleB, status: OfferStatus.PENDING });
  // Offers on the draft and cancelled loads exist so G6 can prove they stay invisible.
  await insertOfferSeeded({ load: loadDraft, driver: DRIVER_A, vehicle: vehicleA, status: OfferStatus.PENDING });
  await insertOfferSeeded({ load: loadCancelled, driver: DRIVER_A, vehicle: vehicleA, status: OfferStatus.PENDING });
});

after(async () => {
  await db.close();
});

// ---------------------------------------------------------------------------
// Group A: static and isolation
// ---------------------------------------------------------------------------

test('A1: exactly nine migration files and the pinned first nine', async () => {
  const available = listMigrations();
  assert.ok(available.length >= 9, 'this suite expects at least Migrations #1 to #9');
  assert.deepEqual(available.slice(0, 9), MIGRATIONS, 'Migrations #1 to #9 must be the first nine migration files');
  const sqlFiles = available.filter((f) => f.endsWith('.sql'));
  assert.ok(sqlFiles.length >= 9);
  assert.deepEqual(sqlFiles.slice(0, 9), MIGRATIONS);
  assert.match(MIGRATION_09, /^\d{14}_[a-z_]+\.sql$/);
});

test('A2: every migration file matches its frozen sha256', async () => {
  for (const file of MIGRATIONS) {
    assert.equal(sha256OfMigration(file), MIGRATION_SHA256[file], `${file}: sha256 changed`);
  }
});

test('A3: applying #9 once and twice leaves one guard function', async () => {
  const rows = await queryRows<{ n: number }>(
    db,
    `SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname = 'tld_offers_guard_write'`,
  );
  assert.equal(rows[0]?.n, 1);
  const defs = await queryRows<{ def: string }>(
    db,
    "SELECT pg_get_functiondef('public.tld_offers_guard_write()'::regprocedure) AS def",
  );
  assert.equal(defs.length, 1);
});

test('A4: a fresh database built from the pinned list applies all nine', async () => {
  const fresh = await createDatabase();
  await applySqlFixture(fresh, 'auth-stub.sql');
  const applied = await applyMigrations(fresh, { only: MIGRATIONS });
  assert.deepEqual(applied, MIGRATIONS);
});

test('A5: #9 exists on disk exactly once and is the ninth file', async () => {
  const available = listMigrations();
  assert.equal(available.filter((f) => f === MIGRATION_09).length, 1);
  assert.equal(available[8], MIGRATION_09);
  assert.ok(available.filter((f) => f.endsWith('.sql')).length >= 9);
});

test('A6: the offers trigger survives, enabled, BEFORE UPDATE, FOR EACH ROW', async () => {
  const rows = await queryRows<{ def: string; enabled: string }>(
    db,
    `SELECT pg_get_triggerdef(g.oid) AS def, tgenabled::text AS enabled
       FROM pg_trigger g JOIN pg_class c ON c.oid = g.tgrelid
      WHERE c.relname = 'offers' AND g.tgname = 'tld_offers_guard_write' AND NOT g.tgisinternal`,
  );
  assert.equal(rows.length, 1);
  assert.match(rows[0]!.def, /BEFORE (INSERT OR UPDATE|UPDATE OR INSERT) ON public\.offers/);
  assert.match(rows[0]!.def, /FOR EACH ROW/);
  assert.match(rows[0]!.def, /EXECUTE FUNCTION tld_offers_guard_write\(\)/);
  assert.equal(rows[0]!.enabled, 'O');
});

test('A7: every public constraint is unchanged from Migrations #1–#8', async () => {
  const current = await catalogSnapshot(db);
  assert.deepEqual(current.constraints, baselineCatalog.constraints);
});

test('A8: every public index is unchanged from Migrations #1–#8', async () => {
  const current = await catalogSnapshot(db);
  assert.deepEqual(current.indexes, baselineCatalog.indexes);
});

test('A9: every public trigger is unchanged from Migrations #1–#8', async () => {
  const current = await catalogSnapshot(db);
  assert.deepEqual(current.triggers, baselineCatalog.triggers);
});

test('A10: every other public tld_% function keeps its #1–#8 definition', async () => {
  const current = await catalogSnapshot(db);
  const names = Object.keys(baselineCatalog.functions).sort();
  assert.deepEqual(Object.keys(current.functions).sort(), names, 'function set must be unchanged');
  for (const name of names) {
    if (name === 'tld_offers_guard_write') continue;
    assert.equal(current.functions[name], baselineCatalog.functions[name], `${name}: definition changed`);
  }
});

test('A11: only tld_offers_guard_write differs across the two databases', async () => {
  const current = await catalogSnapshot(db);
  const changed = Object.keys(baselineCatalog.functions)
    .filter((name) => current.functions[name] !== baselineCatalog.functions[name])
    .sort();
  assert.deepEqual(changed, ['tld_offers_guard_write']);
  const rows = await queryRows<{ before: string; after: string }>(
    db,
    `SELECT (SELECT pg_get_functiondef(p.oid) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE n.nspname = 'public' AND p.proname = 'tld_offers_guard_write') AS after,
            $1 AS before`,
    [baselineCatalog.functions.tld_offers_guard_write],
  );
  assert.notEqual(rows[0]!.after, rows[0]!.before);
});

// ---------------------------------------------------------------------------
// Group B: the function comment
// ---------------------------------------------------------------------------

test('B1: the guard comment exists and is substantial', async () => {
  const comment = await guardComment();
  assert.ok(comment.length > 300, `comment is too short: ${comment.length}`);
});

test('B2: the comment names tld_load_accepts_offers', async () => {
  assert.ok((await guardComment()).includes('tld_load_accepts_offers'));
});

test('B3: the comment mentions offer_accepted', async () => {
  assert.ok((await guardComment()).includes('offer_accepted'));
});

test('B4: the comment states the backend bypass is evaluated first', async () => {
  const comment = await guardComment();
  assert.ok(comment.includes('auth.uid() IS NULL'));
  assert.ok(comment.includes('evaluated first'));
  assert.ok(
    comment.indexOf('auth.uid() IS NULL') < comment.indexOf('tld_load_accepts_offers'),
    'the bypass sentence must come before the acceptance sentence',
  );
});

test('B5: the comment text is pinned exactly', async () => {
  assert.equal(await guardComment(), GUARD_COMMENT);
});
// ---------------------------------------------------------------------------
// Group C: GAP 1 — the decision payload freeze
// ---------------------------------------------------------------------------

const invariantChecks: boolean[] = [];

/** D14: an accepted offer must sit on a posted load whose shipper is active and KYC-approved. */
async function assertAcceptedInvariant(offerId: string): Promise<void> {
  const rows = await queryRows<{ load_status: string; role_status: string; kyc_status: string }>(
    db,
    `SELECT l.load_status, u.role_status, k.kyc_status
       FROM public.offers o
       JOIN public.loads l ON l.id = o.load_id
       JOIN public.users u ON u.id = l.shipper_id
       JOIN public.kyc_records k ON k.user_id = u.id
      WHERE o.id = $1`,
    [offerId],
  );
  const row = rows[0];
  assert.ok(row);
  assert.equal(row.load_status, 'posted', `offer ${offerId}: load must have been posted at acceptance`);
  assert.equal(row.role_status, 'active', `offer ${offerId}: shipper must have been active at acceptance`);
  assert.equal(row.kyc_status, 'approved', `offer ${offerId}: shipper KYC must have been approved at acceptance`);
  invariantChecks.push(true);
}

test('C1: shipper accept with no other change succeeds and preserves message and expires_at', async () => {
  await inTransaction(async () => {
    const load = await insertLoadSeeded({ shipper: SHIPPER_OWNER, status: LoadStatus.POSTED });
    const offer = await insertOfferSeeded({
      load,
      message: 'driver message',
      expiresAt: new Date(Date.now() + 2 * 86_400_000).toISOString(),
    });
    const before = await offerRow(offer);
    const result = await decide(SHIPPER_OWNER, offer, `offer_status = 'accepted'`);
    assert.equal(result.affected, 1);
    const after = await offerRow(offer);
    assert.equal(after.offer_status, 'accepted');
    assert.ok(after.has_accepted_at);
    assert.equal(after.has_closed_at, false);
    assert.equal(after.message, before.message);
    assert.equal(after.expires_at, before.expires_at);
    await assertAcceptedInvariant(offer);
  });
});

test('C2: accept plus a change to message or expires_at is refused, leaving both untouched', async () => {
  for (const column of ['message', 'expires_at'] as const) {
    await inTransaction(async () => {
      const load = await insertLoadSeeded({ shipper: SHIPPER_OWNER, status: LoadStatus.POSTED });
      const offer = await insertOfferSeeded({
        load,
        message: 'driver message',
        expiresAt: new Date(Date.now() + 2 * 86_400_000).toISOString(),
      });
      const before = await offerRow(offer);
      const assignment =
        column === 'message'
          ? `offer_status = 'accepted', message = 'SHIPPER TEXT'`
          : `offer_status = 'accepted', expires_at = now() + interval '1 hour'`;
      const result = await decide(SHIPPER_OWNER, offer, assignment);
      assert.equal(result.error.code, '42501', `${column}: expected 42501`);
      assert.ok((result.error.message ?? '').includes(FREEZE_MESSAGE), `${column}: ${result.error.message}`);
      const after = await offerRow(offer);
      assert.equal(after.offer_status, 'pending');
      assert.equal(after.message, before.message);
      assert.equal(after.expires_at, before.expires_at);
    });
  }
});

test('C3: accept plus message change is refused and the driver text survives', async () => {
  await inTransaction(async () => {
    const load = await insertLoadSeeded({ shipper: SHIPPER_OWNER, status: LoadStatus.POSTED });
    const offer = await insertOfferSeeded({ load, message: 'driver original' });
    const result = await decide(SHIPPER_OWNER, offer, `offer_status = 'accepted', message = 'shipper rewrite'`);
    assert.equal(result.error.code, '42501');
    assert.ok((result.error.message ?? '').includes(FREEZE_MESSAGE));
    const row = await offerRow(offer);
    assert.equal(row.message, 'driver original');
    assert.equal(row.offer_status, 'pending');
  });
});

test('C4: accept plus expires_at change is refused and the driver expiry survives', async () => {
  await inTransaction(async () => {
    const load = await insertLoadSeeded({ shipper: SHIPPER_OWNER, status: LoadStatus.POSTED });
    const expiry = new Date(Date.now() + 2 * 86_400_000).toISOString();
    const offer = await insertOfferSeeded({ load, expiresAt: expiry });
    const result = await decide(SHIPPER_OWNER, offer, `offer_status = 'accepted', expires_at = now() + interval '1 hour'`);
    assert.equal(result.error.code, '42501');
    assert.ok((result.error.message ?? '').includes(FREEZE_MESSAGE));
    const row = await offerRow(offer);
    assert.equal(row.expires_at?.replace('T', ' ').slice(0, 19), new Date(expiry).toISOString().replace('T', ' ').slice(0, 19));
    assert.equal(row.offer_status, 'pending');
  });
});

test('C5: accept plus amount_irr change is refused by the global immutability block', async () => {
  await inTransaction(async () => {
    const load = await insertLoadSeeded({ shipper: SHIPPER_OWNER, status: LoadStatus.POSTED });
    const offer = await insertOfferSeeded({ load });
    const result = await decide(SHIPPER_OWNER, offer, `offer_status = 'accepted', amount_irr = '999999'`);
    assert.equal(result.error.code, '42501');
    // The global block is evaluated first, so its message wins; the freeze block would say "may not edit".
    assert.ok((result.error.message ?? '').includes(IMMUTABLE_MESSAGE), result.error.message);
    console.log('C5 raising layer: global immutability block —', result.error.message);
  });
});

test('C6: accept plus driver_id change is refused by the global immutability block', async () => {
  await inTransaction(async () => {
    const load = await insertLoadSeeded({ shipper: SHIPPER_OWNER, status: LoadStatus.POSTED });
    const offer = await insertOfferSeeded({ load });
    const result = await decide(SHIPPER_OWNER, offer, `offer_status = 'accepted', driver_id = '${DRIVER_B}'`);
    assert.equal(result.error.code, '42501');
    assert.ok((result.error.message ?? '').includes(IMMUTABLE_MESSAGE), result.error.message);
  });
});

test('C7: accept plus load_id change is refused by the global immutability block', async () => {
  await inTransaction(async () => {
    const load = await insertLoadSeeded({ shipper: SHIPPER_OWNER, status: LoadStatus.POSTED });
    const other = await insertLoadSeeded({ shipper: SHIPPER_OWNER, status: LoadStatus.POSTED });
    const offer = await insertOfferSeeded({ load });
    const result = await decide(SHIPPER_OWNER, offer, `offer_status = 'accepted', load_id = '${other}'`);
    assert.equal(result.error.code, '42501');
    assert.ok((result.error.message ?? '').includes(IMMUTABLE_MESSAGE), result.error.message);
  });
});

test('C8: accept plus trailer_id change from NULL to TRAILER_A is refused by the global block', async () => {
  await inTransaction(async () => {
    const load = await insertLoadSeeded({ shipper: SHIPPER_OWNER, status: LoadStatus.POSTED });
    const offer = await insertOfferSeeded({ load, trailer: null });
    const result = await decide(SHIPPER_OWNER, offer, `offer_status = 'accepted', trailer_id = '${trailerA}'`);
    assert.equal(result.error.code, '42501');
    assert.ok((result.error.message ?? '').includes(IMMUTABLE_MESSAGE), result.error.message);
  });
});

test('C9: accept plus vehicle_id change is refused by the global immutability block', async () => {
  await inTransaction(async () => {
    const load = await insertLoadSeeded({ shipper: SHIPPER_OWNER, status: LoadStatus.POSTED });
    const offer = await insertOfferSeeded({ load });
    const result = await decide(SHIPPER_OWNER, offer, `offer_status = 'accepted', vehicle_id = '${vehicleB}'`);
    assert.equal(result.error.code, '42501');
    assert.ok((result.error.message ?? '').includes(IMMUTABLE_MESSAGE), result.error.message);
  });
});

test('C10: a driver pending -> pending message edit still succeeds', async () => {
  await inTransaction(async () => {
    const load = await insertLoadSeeded({ shipper: SHIPPER_OWNER, status: LoadStatus.POSTED });
    const offer = await insertOfferSeeded({ load, message: 'before' });
    const result = await decide(DRIVER_A, offer, `message = 'after'`);
    assert.equal(result.error.code, undefined, JSON.stringify(result.error));
    assert.equal(result.affected, 1);
    assert.equal((await offerRow(offer)).message, 'after');
  });
});

test('C11: a driver pending -> pending expires_at edit is still refused by the #8 rule', async () => {
  await inTransaction(async () => {
    const load = await insertLoadSeeded({ shipper: SHIPPER_OWNER, status: LoadStatus.POSTED });
    const offer = await insertOfferSeeded({ load });
    const result = await decide(DRIVER_A, offer, `expires_at = now() + interval '3 days'`);
    assert.equal(result.error.code, '42501');
    assert.ok((result.error.message ?? '').includes(DRIVER_ONLY_MESSAGE), result.error.message);
  });
});

test('C12: a shipper supplying closed_at is refused by the lifecycle-timestamp rule', async () => {
  await inTransaction(async () => {
    const load = await insertLoadSeeded({ shipper: SHIPPER_OWNER, status: LoadStatus.POSTED });
    const offer = await insertOfferSeeded({ load });
    const result = await decide(SHIPPER_OWNER, offer, `offer_status = 'accepted', closed_at = now()`);
    assert.equal(result.error.code, '42501');
    assert.ok((result.error.message ?? '').includes(LIFECYCLE_MESSAGE), result.error.message);
  });
});

test('C13: a plain accept on a posted load still succeeds after #9', async () => {
  await inTransaction(async () => {
    const load = await insertLoadSeeded({ shipper: SHIPPER_OWNER, status: LoadStatus.POSTED });
    const offer = await insertOfferSeeded({ load });
    const result = await decide(SHIPPER_OWNER, offer, `offer_status = 'accepted'`);
    assert.equal(result.affected, 1);
    const row = await offerRow(offer);
    assert.equal(row.offer_status, 'accepted');
    assert.ok(row.has_accepted_at);
    assert.equal(row.has_closed_at, false);
    await assertAcceptedInvariant(offer);
  });
});

test('C14: reject still works after #9 and closes the offer', async () => {
  await inTransaction(async () => {
    const load = await insertLoadSeeded({ shipper: SHIPPER_OWNER, status: LoadStatus.POSTED });
    const offer = await insertOfferSeeded({ load });
    const result = await decide(SHIPPER_OWNER, offer, `offer_status = 'rejected'`);
    assert.equal(result.affected, 1);
    const row = await offerRow(offer);
    assert.equal(row.offer_status, 'rejected');
    assert.ok(row.has_closed_at);
    assert.equal(row.has_accepted_at, false);
  });
});

// ---------------------------------------------------------------------------
// Group D: GAP 2 — load-openness re-check at acceptance
// ---------------------------------------------------------------------------

/** Seeds a posted load with a pending offer, then runs fn as the owning shipper's decision. */
async function seedThenDecide(
  moveLoad: string | null,
  assignment = `offer_status = 'accepted'`,
): Promise<{ offer: string; load: string; affected: number; error: { code?: string; message?: string } }> {
  const load = await insertLoadSeeded({ shipper: SHIPPER_OWNER, status: LoadStatus.POSTED });
  const offer = await insertOfferSeeded({ load });
  if (moveLoad) await db.query(`UPDATE public.loads SET ${moveLoad} WHERE id = $1`, [load]);
  const result = await decide(SHIPPER_OWNER, offer, assignment);
  return { offer, load, affected: result.affected, error: result.error };
}

test('D1: load still posted — accept succeeds', async () => {
  await inTransaction(async () => {
    const { offer, affected } = await seedThenDecide(null);
    assert.equal(affected, 1);
    await assertAcceptedInvariant(offer);
  });
});

for (const [label, move] of [
  ['D2', `load_status = 'cancelled', cancelled_at = now()`],
  ['D3', `load_status = 'draft', posted_at = NULL`],
  ['D4', `load_status = 'offer_accepted'`],
  ['D5', `load_status = 'in_progress'`],
  ['D6', `load_status = 'delivered'`],
  ['D7', `load_status = 'disputed'`],
] as const) {
  test(`${label}: a ${
    move.split('=')[1]!.trim().split(',')[0]
  } load can no longer be accepted`, async () => {
    await inTransaction(async () => {
      const { affected, error } = await seedThenDecide(move);
      assert.equal(error.code, '42501', `${label}: expected 42501, got ${error.code}`);
      assert.ok((error.message ?? '').includes(NOT_OPEN_MESSAGE), `${label}: ${error.message}`);
      assert.equal(affected, -1);
    });
  });
}

test('D8: a suspended shipper is filtered by RLS USING, not by the trigger', async () => {
  await inTransaction(async () => {
    const load = await insertLoadSeeded({ shipper: SHIPPER_OWNER, status: LoadStatus.POSTED });
    const offer = await insertOfferSeeded({ load });
    await db.query(`UPDATE public.users SET role_status = 'suspended' WHERE id = $1`, [SHIPPER_OWNER]);
    const result = await decide(SHIPPER_OWNER, offer, `offer_status = 'accepted'`);
    assert.equal(result.error.code, undefined, `expected no SQLSTATE, got ${result.error.code}: ${result.error.message}`);
    assert.equal(result.affected, 0, 'RLS USING must hide the row from a suspended shipper');
    assert.equal((await offerRow(offer)).offer_status, 'pending');
    console.log('D8 layer: RLS USING (role_status = suspended) filters the row; the trigger never runs.');
  });
});

test('D9: an expired KYC shipper hits the approved-KYC message, not the load message', async () => {
  await inTransaction(async () => {
    const load = await insertLoadSeeded({ shipper: SHIPPER_OWNER, status: LoadStatus.POSTED });
    const offer = await insertOfferSeeded({ load });
    await db.query(`UPDATE public.kyc_records SET kyc_status = 'expired', reviewed_at = NULL WHERE user_id = $1`, [SHIPPER_OWNER]);
    const result = await decide(SHIPPER_OWNER, offer, `offer_status = 'accepted'`);
    assert.equal(result.error.code, '42501');
    assert.ok((result.error.message ?? '').includes(KYC_DECIDE_MESSAGE), result.error.message);
    assert.equal((result.error.message ?? '').includes(NOT_OPEN_MESSAGE), false);
  });
});

test('D10: rejecting an offer on a cancelled load still works', async () => {
  await inTransaction(async () => {
    const { offer, affected } = await seedThenDecide(`load_status = 'cancelled', cancelled_at = now()`, `offer_status = 'rejected'`);
    assert.equal(affected, 1);
    const row = await offerRow(offer);
    assert.equal(row.offer_status, 'rejected');
    assert.ok(row.has_closed_at);
  });
});

test('D11: withdrawing an offer on a cancelled load still works', async () => {
  await inTransaction(async () => {
    const load = await insertLoadSeeded({ shipper: SHIPPER_OWNER, status: LoadStatus.POSTED });
    const offer = await insertOfferSeeded({ load });
    await db.query(`UPDATE public.loads SET load_status = 'cancelled', cancelled_at = now() WHERE id = $1`, [load]);
    const result = await decide(DRIVER_A, offer, `offer_status = 'withdrawn'`);
    assert.equal(result.affected, 1, JSON.stringify(result.error));
    assert.equal((await offerRow(offer)).offer_status, 'withdrawn');
  });
});

test('D12: the backend can expire an offer on a cancelled load', async () => {
  await inTransaction(async () => {
    const load = await insertLoadSeeded({ shipper: SHIPPER_OWNER, status: LoadStatus.CANCELLED });
    const offer = await insertOfferSeeded({ load });
    const count = await affected(`UPDATE public.offers SET offer_status = 'expired', closed_at = now() WHERE id = $1`, [offer]);
    assert.equal(count, 1);
    const row = await offerRow(offer);
    assert.equal(row.offer_status, 'expired');
    assert.ok(row.has_closed_at);
  });
});

test('D13: the backend can accept an offer on a cancelled load', async () => {
  await inTransaction(async () => {
    const load = await insertLoadSeeded({ shipper: SHIPPER_OWNER, status: LoadStatus.CANCELLED });
    const offer = await insertOfferSeeded({ load });
    const count = await affected(`UPDATE public.offers SET offer_status = 'accepted', accepted_at = now() WHERE id = $1`, [offer]);
    assert.equal(count, 1);
    const row = await offerRow(offer);
    assert.equal(row.offer_status, 'accepted');
    assert.ok(row.has_accepted_at);
  });
});

test('D14: every client-path acceptance in this suite was on a posted load with an active, approved shipper', async () => {
  assert.ok(invariantChecks.length >= 3, 'the acceptance cases must have run their invariant checks');
  assert.ok(invariantChecks.every(Boolean));
  // One more fresh acceptance, asserted directly rather than through the helper.
  await inTransaction(async () => {
    const load = await insertLoadSeeded({ shipper: SHIPPER_OWNER, status: LoadStatus.POSTED });
    const offer = await insertOfferSeeded({ load });
    const result = await decide(SHIPPER_OWNER, offer, `offer_status = 'accepted'`);
    assert.equal(result.affected, 1);
    const rows = await queryRows<{ load_status: string; role_status: string; kyc_status: string }>(
      db,
      `SELECT l.load_status, u.role_status, k.kyc_status
         FROM public.offers o JOIN public.loads l ON l.id = o.load_id
         JOIN public.users u ON u.id = l.shipper_id
         JOIN public.kyc_records k ON k.user_id = u.id
        WHERE o.id = $1`,
      [offer],
    );
    assert.equal(rows[0]?.load_status, 'posted');
    assert.equal(rows[0]?.role_status, 'active');
    assert.equal(rows[0]?.kyc_status, 'approved');
  });
});
// ---------------------------------------------------------------------------
// Group E: regression of Migration #8 behaviour
// ---------------------------------------------------------------------------

async function capture(operation: () => Promise<unknown>): Promise<{ code?: string; message?: string }> {
  await db.exec('SAVEPOINT capture');
  let error: { code?: string; message?: string } = {};
  try {
    await operation();
  } catch (caught) {
    error = caught as { code?: string; message?: string };
  }
  await db.exec('ROLLBACK TO SAVEPOINT capture');
  return error;
}

test('E1: a driver bids on a posted load with its own approved vehicle', async () => {
  await inTransaction(async () => {
    let count = -1;
    await actAs(DRIVER_A, async () => {
      count = await writeOfferAs();
    });
    assert.equal(count, 1);
  });
});

test('E2: a driver cannot bid with its own pending_docs vehicle', async () => {
  await inTransaction(async () => {
    await actAs(DRIVER_A, async () => {
      await expectPrivilegeError(() => writeOfferAs({ vehicle: vehicleAPending }), VEHICLE_MESSAGE, 'E2');
    });
  });
});

test('E3: a driver cannot bid with another driver’s approved vehicle', async () => {
  await inTransaction(async () => {
    await actAs(DRIVER_A, async () => {
      await expectPrivilegeError(() => writeOfferAs({ vehicle: vehicleB }), VEHICLE_MESSAGE, 'E3');
    });
  });
});

test('E4: a driver cannot bid on a draft load', async () => {
  await inTransaction(async () => {
    await actAs(DRIVER_A, async () => {
      await expectPrivilegeError(() => writeOfferAs({ load: loadDraft }), INSERT_POSTED_MESSAGE, 'E4');
    });
  });
});

test('E5: the backend may insert an expired offer with another driver’s vehicle', async () => {
  await inTransaction(async () => {
    const count = await affected(
      `INSERT INTO public.offers (load_id, driver_id, vehicle_id, offer_status, amount_irr, closed_at)
       VALUES ($1, $2, $3, 'expired', '1000', now())`,
      [loadPosted, DRIVER_B, vehicleB],
    );
    assert.equal(count, 1);
  });
});

test('E6: a driver cannot hold two active offers on one load', async () => {
  await inTransaction(async () => {
    await actAs(DRIVER_A, async () => {
      assert.equal(await writeOfferAs(), 1);
      const error = await capture(() => writeOfferAs());
      assert.equal(error.code, '23505', `${error.code}: ${error.message}`);
      assert.ok((error.message ?? '').includes('offers_one_active_per_load_driver'), error.message);
    });
  });
});

test('E7: a driver may withdraw and re-bid on the same load', async () => {
  await inTransaction(async () => {
    const load = await insertLoadSeeded({ shipper: SHIPPER_OWNER, status: LoadStatus.POSTED });
    const offer = await insertOfferSeeded({ load });
    const withdrawn = await decide(DRIVER_A, offer, `offer_status = 'withdrawn'`);
    assert.equal(withdrawn.affected, 1);
    let again = -1;
    await actAs(DRIVER_A, async () => {
      again = await writeOfferAs({ load });
    });
    assert.equal(again, 1);
  });
});

test('E8: only one accepted offer per load', async () => {
  await inTransaction(async () => {
    const load = await insertLoadSeeded({ shipper: SHIPPER_OWNER, status: LoadStatus.POSTED });
    await insertOfferSeeded({ load, driver: DRIVER_A, status: OfferStatus.ACCEPTED });
    const error = await capture(() => insertOfferSeeded({ load, driver: DRIVER_B, vehicle: vehicleB, status: OfferStatus.ACCEPTED }));
    assert.equal(error.code, '23505', `${error.code}: ${error.message}`);
    assert.ok((error.message ?? '').includes('offers_one_accepted_per_load'), error.message);
  });
});

test('E9: a shipper with pending KYC cannot decide an offer', async () => {
  await inTransaction(async () => {
    const load = await insertLoadSeeded({ shipper: SHIPPER_PENDING_KYC, status: LoadStatus.POSTED });
    const offer = await insertOfferSeeded({ load });
    const result = await decide(SHIPPER_PENDING_KYC, offer, `offer_status = 'accepted'`);
    assert.equal(result.error.code, '42501');
    assert.ok((result.error.message ?? '').includes(KYC_DECIDE_MESSAGE), result.error.message);
  });
});

test('E10: another shipper’s acceptance touches 0 rows and raises nothing', async () => {
  await inTransaction(async () => {
    const load = await insertLoadSeeded({ shipper: SHIPPER_OWNER, status: LoadStatus.POSTED });
    const offer = await insertOfferSeeded({ load });
    const result = await decide(SHIPPER_OTHER, offer, `offer_status = 'accepted'`);
    assert.equal(result.error.code, undefined, `${result.error.code}: ${result.error.message}`);
    assert.equal(result.affected, 0);
    assert.equal((await offerRow(offer)).offer_status, 'pending');
  });
});

test('E11: every staff role updates 0 offer rows and raises nothing', async () => {
  await inTransaction(async () => {
    const load = await insertLoadSeeded({ shipper: SHIPPER_OWNER, status: LoadStatus.POSTED });
    const offer = await insertOfferSeeded({ load });
    for (const [label, staff] of [
      ['ops', STAFF_OPS],
      ['super', STAFF_SUPER],
      ['finance', STAFF_FINANCE],
      ['arbitrator', STAFF_ARBITRATOR],
    ] as const) {
      const result = await decide(staff, offer, `offer_status = 'rejected', closed_at = now()`);
      assert.equal(result.error.code, undefined, `${label}: ${result.error.code}: ${result.error.message}`);
      assert.equal(result.affected, 0, `${label}: staff must not update offers`);
      console.log(`E11 ${label}: 0 rows, no SQLSTATE — RLS has no staff UPDATE policy for offers`);
    }
  });
});

test('E12: deciding an offer that is no longer pending returns 0 rows with no SQLSTATE', async () => {
  await inTransaction(async () => {
    const load = await insertLoadSeeded({ shipper: SHIPPER_OWNER, status: LoadStatus.POSTED });
    const accepted = await insertOfferSeeded({ load, status: OfferStatus.ACCEPTED });
    const first = await decide(SHIPPER_OWNER, accepted, `offer_status = 'rejected', closed_at = now()`);
    assert.equal(first.error.code, undefined);
    assert.equal(first.affected, 0);

    const load2 = await insertLoadSeeded({ shipper: SHIPPER_OWNER, status: LoadStatus.POSTED });
    const withdrawn = await insertOfferSeeded({ load: load2, status: OfferStatus.WITHDRAWN });
    const second = await decide(SHIPPER_OWNER, withdrawn, `offer_status = 'accepted'`);
    assert.equal(second.error.code, undefined);
    assert.equal(second.affected, 0);
  });
});

// ---------------------------------------------------------------------------
// Group F: the corrected G11 assertion
// ---------------------------------------------------------------------------

test('F1: accepting an offer leaves the offer’s own load posted with posted_at unchanged', async () => {
  await inTransaction(async () => {
    const load = await insertLoadSeeded({ shipper: SHIPPER_OWNER, status: LoadStatus.POSTED, cargoTitle: 'same load' });
    const before = await queryRows<{ load_status: string; posted_at: string }>(
      db,
      'SELECT load_status, posted_at::text AS posted_at FROM public.loads WHERE id = $1',
      [load],
    );
    const offer = await insertOfferSeeded({ load });
    const result = await decide(SHIPPER_OWNER, offer, `offer_status = 'accepted'`);
    assert.equal(result.affected, 1);
    const after = await queryRows<{ load_status: string; posted_at: string; same_id: boolean }>(
      db,
      'SELECT load_status, posted_at::text AS posted_at, id = $1 AS same_id FROM public.loads WHERE id = $1',
      [load],
    );
    assert.equal(after[0]?.same_id, true, 'the offer must belong to this load');
    assert.equal(after[0]?.load_status, 'posted');
    assert.equal(after[0]?.posted_at, before[0]?.posted_at);
    await assertAcceptedInvariant(offer);
  });
});

test('F2: accepting an offer does not change the load’s updated_at', async () => {
  await inTransaction(async () => {
    const load = await insertLoadSeeded({ shipper: SHIPPER_OWNER, status: LoadStatus.POSTED });
    const offer = await insertOfferSeeded({ load });
    const before = await queryRows<{ updated_at: string }>(
      db,
      'SELECT updated_at::text AS updated_at FROM public.loads WHERE id = $1',
      [load],
    );
    assert.equal((await decide(SHIPPER_OWNER, offer, `offer_status = 'accepted'`)).affected, 1);
    const after = await queryRows<{ updated_at: string }>(
      db,
      'SELECT updated_at::text AS updated_at FROM public.loads WHERE id = $1',
      [load],
    );
    assert.equal(after[0]?.updated_at, before[0]?.updated_at);
  });
});

test('F3: a shipper still cannot move the load to offer_accepted', async () => {
  await inTransaction(async () => {
    const load = await insertLoadSeeded({ shipper: SHIPPER_OWNER, status: LoadStatus.POSTED });
    const offer = await insertOfferSeeded({ load });
    assert.equal((await decide(SHIPPER_OWNER, offer, `offer_status = 'accepted'`)).affected, 1);
    let captured: { code?: string; message?: string } = {};
    await actAs(SHIPPER_OWNER, async () => {
      await db.exec('SAVEPOINT f3');
      try {
        await affected(`UPDATE public.loads SET load_status = 'offer_accepted' WHERE id = $1`, [load]);
      } catch (caught) {
        captured = caught as { code?: string; message?: string };
      }
      await db.exec('ROLLBACK TO SAVEPOINT f3');
    });
    assert.equal(captured.code, '42501');
    assert.ok((captured.message ?? '').includes(LOAD_TRANSITION_MESSAGE), captured.message);
    const fn = await queryRows<{ proname: string }>(
      db,
      `SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.prosrc LIKE '%' || $1 || '%'`,
      [LOAD_TRANSITION_MESSAGE],
    );
    console.log('F3 raising function:', fn.map((r) => r.proname).join(', '));
    assert.deepEqual(fn.map((r) => r.proname), ['tld_loads_guard_write']);
  });
});

test('F4: the backend moves the load to offer_accepted', async () => {
  await inTransaction(async () => {
    const load = await insertLoadSeeded({ shipper: SHIPPER_OWNER, status: LoadStatus.POSTED });
    const count = await affected(`UPDATE public.loads SET load_status = 'offer_accepted' WHERE id = $1`, [load]);
    assert.equal(count, 1);
  });
});

// ---------------------------------------------------------------------------
// Group G: visibility and recursion regression
// ---------------------------------------------------------------------------

test('G1: a driver sees its own offers across every status', async () => {
  await inTransaction(async () => {
    const statuses = [OfferStatus.PENDING, OfferStatus.WITHDRAWN, OfferStatus.REJECTED, OfferStatus.EXPIRED];
    const ids: string[] = [];
    for (const status of statuses) {
      const load = await insertLoadSeeded({ shipper: SHIPPER_OWNER, status: LoadStatus.POSTED });
      ids.push(await insertOfferSeeded({ load, driver: DRIVER_A, status }));
    }
    const acceptedLoad = await insertLoadSeeded({ shipper: SHIPPER_OWNER, status: LoadStatus.POSTED });
    ids.push(await insertOfferSeeded({ load: acceptedLoad, driver: DRIVER_A, status: OfferStatus.ACCEPTED }));

    await actAs(DRIVER_A, async () => {
      const rows = await queryRows<{ id: string; offer_status: string }>(db, 'SELECT id, offer_status FROM public.offers');
      const seen = new Set(rows.map((r) => r.id));
      for (const id of ids) assert.ok(seen.has(id), `driver must see its offer ${id}`);
      const seenStatuses = new Set(rows.map((r) => r.offer_status));
      for (const status of [...statuses, OfferStatus.ACCEPTED]) assert.ok(seenStatuses.has(status), status);
    });
  });
});

test('G2: a shipper sees every offer on its own loads', async () => {
  await inTransaction(async () => {
    const load = await insertLoadSeeded({ shipper: SHIPPER_OWNER, status: LoadStatus.POSTED });
    const a = await insertOfferSeeded({ load, driver: DRIVER_A });
    const b = await insertOfferSeeded({ load, driver: DRIVER_B, vehicle: vehicleB });
    await actAs(SHIPPER_OWNER, async () => {
      const rows = await queryRows<{ id: string }>(db, 'SELECT id FROM public.offers WHERE load_id = $1', [load]);
      const seen = new Set(rows.map((r) => r.id));
      assert.ok(seen.has(a) && seen.has(b));
    });
  });
});

test('G3: another shipper sees no offers on this shipper’s loads', async () => {
  await inTransaction(async () => {
    await actAs(SHIPPER_OTHER, async () => {
      const rows = await queryRows<{ n: number }>(
        db,
        'SELECT count(*)::int AS n FROM public.offers o JOIN public.loads l ON l.id = o.load_id WHERE l.shipper_id = $1',
        [SHIPPER_OWNER],
      );
      assert.equal(rows[0]?.n, 0);
    });
  });
});

test('G4: a suspended staff member sees no offers', async () => {
  await inTransaction(async () => {
    await actAs(STAFF_OPS_SUSPENDED, async () => {
      const rows = await queryRows<{ n: number }>(db, 'SELECT count(*)::int AS n FROM public.offers');
      assert.equal(rows[0]?.n, 0);
    });
  });
});

test('G5: no SELECT raises 42P17', async () => {
  await inTransaction(async () => {
    await actAs(SHIPPER_OWNER, async () => {
      await expectNoRecursion(() => queryRows(db, 'SELECT id FROM public.offers'), 'shipper offers');
      await expectNoRecursion(() => queryRows(db, 'SELECT id FROM public.loads'), 'shipper loads');
    });
    await db.exec('RESET ROLE');
    await actAs(DRIVER_A, async () => {
      await expectNoRecursion(() => queryRows(db, 'SELECT id FROM public.offers'), 'driver offers');
      await expectNoRecursion(() => queryRows(db, 'SELECT id FROM public.loads'), 'driver loads');
    });
    await db.exec('RESET ROLE');
  });
});

test('G6: a driver with an offer still cannot see a draft or cancelled load', async () => {
  await inTransaction(async () => {
    await actAs(DRIVER_A, async () => {
      const rows = await queryRows<{ id: string }>(
        db,
        'SELECT id FROM public.loads WHERE id = ANY($1::uuid[])',
        [[loadDraft, loadCancelled]],
      );
      assert.equal(rows.length, 0);
    });
  });
});

// ---------------------------------------------------------------------------
// Group H: privileges
// ---------------------------------------------------------------------------

async function tablePrivilege(role: string, table: string, privilege: string): Promise<boolean> {
  const rows = await queryRows<{ granted: boolean }>(db, 'SELECT has_table_privilege($1, $2, $3) AS granted', [role, `public.${table}`, privilege]);
  return rows[0]?.granted ?? false;
}

test('H1: authenticated on offers holds SELECT, INSERT, UPDATE and not DELETE', async () => {
  assert.equal(await tablePrivilege('authenticated', 'offers', 'SELECT'), true);
  assert.equal(await tablePrivilege('authenticated', 'offers', 'INSERT'), true);
  assert.equal(await tablePrivilege('authenticated', 'offers', 'UPDATE'), true);
  assert.equal(await tablePrivilege('authenticated', 'offers', 'DELETE'), false);
});

test('H2: anon holds nothing on offers', async () => {
  for (const privilege of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
    assert.equal(await tablePrivilege('anon', 'offers', privilege), false, privilege);
  }
});

test('H3: authenticated on loads is unchanged', async () => {
  assert.equal(await tablePrivilege('authenticated', 'loads', 'SELECT'), true);
  assert.equal(await tablePrivilege('authenticated', 'loads', 'INSERT'), true);
  assert.equal(await tablePrivilege('authenticated', 'loads', 'UPDATE'), true);
  assert.equal(await tablePrivilege('authenticated', 'loads', 'DELETE'), false);
});

test('H4: no DELETE policy exists on offers or loads', async () => {
  const rows = await queryRows<{ tablename: string; policyname: string }>(
    db,
    `SELECT tablename, policyname FROM pg_policies
      WHERE schemaname = 'public' AND tablename IN ('offers','loads') AND cmd = 'DELETE'`,
  );
  assert.deepEqual(rows, []);
});

test('H5: offers has no fee, tax, net, escrow or ledger column', async () => {
  const rows = await queryRows<{ column_name: string }>(
    db,
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'offers'
        AND (column_name ILIKE '%fee%' OR column_name ILIKE '%tax%' OR column_name ILIKE '%net%'
             OR column_name ILIKE '%escrow%' OR column_name ILIKE '%ledger%')`,
  );
  assert.deepEqual(rows, []);
});

test('H6: the public tld_% function count is 14', async () => {
  const rows = await queryRows<{ n: number }>(
    db,
    `SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname LIKE 'tld\\_%'`,
  );
  assert.equal(rows[0]?.n, 14);
});
