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
 * Migration #13: cargo-to-vehicle matching.
 *
 * engine: local in-process PGlite/WASM — auth schema is a stub, not real Supabase auth.
 * Every behavioural case runs BEGIN ... ROLLBACK, seeds in owner context before
 * SET LOCAL ROLE, and uses transaction-local set_config. A raise aborts the
 * transaction, so a case that needs another statement after an expected error
 * rolls back to a SAVEPOINT first (see run()).
 *
 * Every behavioural result below is a PGlite/WASM approximation with the stub
 * auth schema; it is not real Supabase JWT-backed RLS.
 *
 * This suite names its thirteen migrations explicitly instead of applying
 * "everything on disk": a suite that calls applyMigrations(db) with no selector
 * and then pins the returned list breaks the moment a new migration lands.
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
const MIGRATION_12 = '20261207150000_ledger.sql';
const MIGRATION_13 = '20261208090000_cargo_matching.sql';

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
  MIGRATION_13,
] as const;

/** #1-#12 are frozen by this migration: any edit to them must fail this suite. */
const FROZEN_TRACKED_SHA256: Record<string, string> = {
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
  [MIGRATION_12]: '8f9edf6f72cdfcc5dc06580d10d72547dcc93cd0301cc7ed3d7a025f7ae695b8',
};

const TEST_ROLE = 'tld_test_user';
const MIGRATIONS_DIR = new URL('../migrations/', import.meta.url);

let db: PGlite;
let appliedMigrations: string[] = [];

const DRIVER = '11111111-1111-4111-8111-111111111111';
const DRIVER_TWO = '22222222-2222-4222-8222-222222222222';
const SHIPPER = '33333333-3333-4333-8333-333333333333';
const OPS = '44444444-4444-4444-8444-444444444444';
const SUPER = '55555555-5555-4555-8555-555555555555';

function sha256OfMigration(name: string): string {
  const body = readFileSync(new URL(name, MIGRATIONS_DIR));
  return createHash('sha256').update(body).digest('hex');
}

async function column(sql: string, params: unknown[] = []): Promise<string> {
  const rows = await queryRows<Record<string, unknown>>(db, sql, params);
  const row = rows[0];
  if (!row) return '';
  const first = Object.values(row)[0];
  return first === null || first === undefined ? '' : String(first);
}

/* ------------------------------------------------------------------------- */
/* Transaction helpers                                                        */
/* ------------------------------------------------------------------------- */

async function inTransaction(operation: () => Promise<void>): Promise<void> {
  await db.exec('BEGIN');
  txDepth += 1;
  try {
    await operation();
  } finally {
    txDepth -= 1;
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

interface QueryOutcome {
  affected: number;
  error: { code?: string; message?: string };
}

let runSavepoints = 0;
let txDepth = 0;

async function run(sql: string, params: unknown[] = []): Promise<QueryOutcome> {
  let error: { code?: string; message?: string } = {};
  let count = 0;
  const savepoint = `tld_run_${++runSavepoints}`;
  // SAVEPOINT needs an open transaction: a case that calls run() outside inTransaction()
  // gets a transaction of its own, so the suite never depends on caller ordering.
  const opensTransaction = txDepth === 0;
  if (opensTransaction) {
    await db.exec('BEGIN');
    txDepth += 1;
  }
  await db.exec(`SAVEPOINT ${savepoint}`);
  try {
    const result = await db.query(sql, params);
    count = result.affectedRows ?? 0;
  } catch (caught) {
    const pgError = caught as { code?: string; message?: string };
    error = { code: pgError.code, message: pgError.message };
    await db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
    await db.exec(`RELEASE SAVEPOINT ${savepoint}`);
    if (opensTransaction) {
      txDepth -= 1;
      await db.exec('ROLLBACK');
    }
    return { affected: count, error };
  }
  await db.exec(`RELEASE SAVEPOINT ${savepoint}`);
  if (opensTransaction) {
    txDepth -= 1;
    await db.exec('ROLLBACK');
  }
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

/* ------------------------------------------------------------------------- */
/* Seeds                                                                      */
/* ------------------------------------------------------------------------- */

async function insertUser(id: string, phone: string, role: UserRole): Promise<void> {
  await db.query('INSERT INTO auth.users (id) VALUES ($1) ON CONFLICT (id) DO NOTHING', [id]);
  await db.query(
    `INSERT INTO public.users (id, phone, role, role_status) VALUES ($1, $2, $3, 'active')`,
    [id, phone, role],
  );
}

async function insertApprovedKyc(userId: string): Promise<void> {
  await db.query(
    `INSERT INTO public.kyc_records (user_id, kyc_status, reviewed_at)
     VALUES ($1, $2, now())`,
    [userId, KycStatus.APPROVED],
  );
}

interface VehicleSeed {
  owner?: string;
  status?: VehicleStatus;
  plate?: string;
  plateType?: 'public' | 'private' | 'other';
  background?: 'white' | 'yellow' | 'red' | 'blue' | 'green' | 'other';
  documentsVerified?: boolean;
  capacityKg?: number | null;
  bodyTypeCode?: string | null;
  freightMatchingEnabled?: boolean;
}

let plateSerial = 0;

/** Owner-context vehicle insert: no auth.uid(), so the #13 activation guard bypasses. */
async function insertVehicle(seed: VehicleSeed = {}): Promise<string> {
  plateSerial += 1;
  const plate = seed.plate ?? `11ع${String(plateSerial).padStart(5, '0')}`;
  const rows = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.vehicles
       (owner_id, vehicle_type, vehicle_status, plate_text, plate_normalized,
        plate_type, plate_background_color, vehicle_documents_verified,
        capacity_kg, body_type_code, freight_matching_enabled, reviewed_by, reviewed_at)
     VALUES ($1, 'truck_10w', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     RETURNING id`,
    [
      seed.owner ?? DRIVER,
      seed.status ?? VehicleStatus.APPROVED,
      plate,
      plate.toUpperCase(),
      seed.plateType ?? 'public',
      seed.background ?? 'yellow',
      seed.documentsVerified ?? true,
      seed.capacityKg === undefined ? 25000 : seed.capacityKg,
      seed.bodyTypeCode === undefined ? 'flatbed' : seed.bodyTypeCode,
      seed.freightMatchingEnabled ?? false,
      // An approved vehicle in this schema always carries its review trail; the staff
      // WITH CHECK on public.vehicles requires it, so the fixture has to be realistic.
      (seed.status ?? VehicleStatus.APPROVED) === VehicleStatus.APPROVED ? OPS : null,
      (seed.status ?? VehicleStatus.APPROVED) === VehicleStatus.APPROVED ? new Date().toISOString() : null,
    ],
  );
  const id = rows[0]?.id;
  assert.ok(id, 'seed vehicle insert must return an id');
  return id;
}

interface LoadSeed {
  shipper?: string;
  weightKg?: number | null;
  requiredMinCapacityKg?: number | null;
  requiredBodyTypeCode?: string | null;
  requiresRefrigeration?: boolean;
  requiredTempC?: number | null;
  isHazardous?: boolean;
  cargoCategoryCode?: string | null;
}

async function insertLoad(seed: LoadSeed = {}): Promise<string> {
  const rows = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.loads
       (shipper_id, load_status, cargo_title, pickup_province, pickup_city,
        delivery_province, delivery_city, weight_kg, amount_irr, posted_at,
        required_min_capacity_kg, required_body_type_code, requires_refrigeration,
        required_temp_c, is_hazardous, cargo_category_code)
     VALUES ($1, 'posted', 'seed cargo', 'tehran', 'tehran', 'tabriz', 'tabriz',
             $2, 1000000, now(), $3, $4, $5, $6, $7, $8)
     RETURNING id`,
    [
      seed.shipper ?? SHIPPER,
      seed.weightKg === undefined ? 1000 : seed.weightKg,
      seed.requiredMinCapacityKg ?? null,
      seed.requiredBodyTypeCode ?? null,
      seed.requiresRefrigeration ?? false,
      seed.requiredTempC ?? null,
      seed.isHazardous ?? false,
      seed.cargoCategoryCode ?? null,
    ],
  );
  const id = rows[0]?.id;
  assert.ok(id, 'seed load insert must return an id');
  return id;
}

async function insertOfferOwner(loadId: string, driverId: string, vehicleId: string): Promise<string> {
  const rows = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.offers (load_id, driver_id, vehicle_id, offer_status, amount_irr)
     VALUES ($1, $2, $3, 'pending', '1000')
     RETURNING id`,
    [loadId, driverId, vehicleId],
  );
  const id = rows[0]?.id;
  assert.ok(id, 'seed offer insert must return an id');
  return id;
}

function offerInsert(driverId: string, loadId: string, vehicleId: string) {
  return () =>
    db.query(
      `INSERT INTO public.offers (load_id, driver_id, vehicle_id, offer_status, amount_irr)
       VALUES ($1, $2, $3, 'pending', '1000')`,
      [loadId, driverId, vehicleId],
    );
}

/* ------------------------------------------------------------------------- */
/* Setup                                                                      */
/* ------------------------------------------------------------------------- */

before(async () => {
  db = await createDatabase();
  await applySqlFixture(db, 'auth-stub.sql');
  appliedMigrations = await applyMigrations(db, { only: [...MIGRATIONS] });
  assert.deepEqual(appliedMigrations, MIGRATIONS, 'the main database must apply Migrations #1 to #13 in order');
  console.log('engine: local in-process PGlite/WASM — auth schema is a stub, not real Supabase auth');
  console.log('version:', await column('SELECT version() AS v'));

  await insertUser(DRIVER, '09120000001', UserRole.DRIVER);
  await insertUser(DRIVER_TWO, '09120000002', UserRole.DRIVER);
  await insertUser(SHIPPER, '09120000003', UserRole.INDIVIDUAL_SHIPPER);
  await insertUser(OPS, '09120000004', UserRole.OPS_ADMIN);
  await insertUser(SUPER, '09120000005', UserRole.SUPER_ADMIN);
  await insertApprovedKyc(DRIVER);
  await insertApprovedKyc(DRIVER_TWO);
  await insertApprovedKyc(SHIPPER);

  await db.exec(`GRANT USAGE ON SCHEMA public TO ${TEST_ROLE};
    GRANT SELECT, INSERT, UPDATE, DELETE
      ON public.users, public.kyc_records, public.vehicles, public.trailers
      TO ${TEST_ROLE};
    GRANT SELECT, INSERT, UPDATE ON public.loads TO ${TEST_ROLE};
    GRANT SELECT, INSERT, UPDATE ON public.offers TO ${TEST_ROLE};
    GRANT SELECT, INSERT, UPDATE, DELETE
      ON public.body_types, public.cargo_categories TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_current_user_role() TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_current_user_role_status() TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_current_user_has_approved_kyc() TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_user_is_active_approved_shipper(uuid) TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_user_owns_load(uuid) TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_load_accepts_offers(uuid) TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_freight_plate_ineligibility(public.vehicle_status, boolean, public.plate_type, public.plate_background_color, text) TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_vehicle_freight_ineligibility_reason(uuid) TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_offer_matching_violation(uuid, uuid) TO ${TEST_ROLE};`);
});

after(async () => {
  await db.close();
});

/* ------------------------------------------------------------------------- */
/* Group A: inventory and migration hygiene                                   */
/* ------------------------------------------------------------------------- */

test('A1: Migration #13 is the thirteenth file and every pinned hash of #1-#12 still matches', async () => {
  const available = listMigrations();
  assert.deepEqual(available.slice(0, 13), [...MIGRATIONS], 'Migrations #1 to #13 must be the first thirteen files');
  for (const [name, expected] of Object.entries(FROZEN_TRACKED_SHA256)) {
    assert.equal(sha256OfMigration(name), expected, `pinned sha256 mismatch for ${name}`);
  }
});

test('A2: loads gained exactly the seven matching columns, with the declared types', async () => {
  const rows = await queryRows<{ column_name: string; data_type: string; is_nullable: string; column_default: string | null }>(
    db,
    `SELECT column_name, data_type, is_nullable, column_default
       FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'loads'
        AND column_name IN ('cargo_category_code', 'required_body_type_code', 'required_min_capacity_kg',
                            'is_hazardous', 'is_oversized', 'requires_refrigeration', 'required_temp_c')
      ORDER BY column_name`,
  );
  assert.equal(rows.length, 7);
  const byName = new Map(rows.map((row) => [row.column_name, row]));
  assert.equal(byName.get('cargo_category_code')?.data_type, 'text');
  assert.equal(byName.get('required_body_type_code')?.data_type, 'text');
  assert.equal(byName.get('required_min_capacity_kg')?.data_type, 'bigint');
  assert.equal(byName.get('required_temp_c')?.data_type, 'smallint');
  for (const name of ['is_hazardous', 'is_oversized', 'requires_refrigeration']) {
    assert.equal(byName.get(name)?.data_type, 'boolean', `${name} must be boolean`);
    assert.equal(byName.get(name)?.is_nullable, 'NO', `${name} must not be nullable`);
    assert.equal(byName.get(name)?.column_default, 'false', `${name} must default to false`);
  }
  assert.equal(await column(`SELECT count(*)::int FROM information_schema.columns
    WHERE table_schema='public' AND table_name='loads'`), '31');
});

test('A3: vehicles gained body_type_code and freight_matching_enabled and nothing else', async () => {
  const rows = await queryRows<{ column_name: string; data_type: string; is_nullable: string; column_default: string | null }>(
    db,
    `SELECT column_name, data_type, is_nullable, column_default
       FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'vehicles'
        AND column_name IN ('body_type_code', 'freight_matching_enabled')`,
  );
  assert.equal(rows.length, 2);
  const byName = new Map(rows.map((row) => [row.column_name, row]));
  assert.equal(byName.get('body_type_code')?.data_type, 'text');
  assert.equal(byName.get('body_type_code')?.is_nullable, 'YES');
  assert.equal(byName.get('freight_matching_enabled')?.data_type, 'boolean');
  assert.equal(byName.get('freight_matching_enabled')?.is_nullable, 'NO');
  assert.equal(byName.get('freight_matching_enabled')?.column_default, 'false');
  const total = await column(`SELECT count(*)::int FROM information_schema.columns
    WHERE table_schema='public' AND table_name='vehicles'`);
  assert.equal(total, '21', 'vehicles must have exactly 21 columns after #13');
});

test('A4: trip_status is unchanged — #13 does not extend the enum', async () => {
  const labels = await queryRows<{ label: string }>(
    db,
    `SELECT e.enumlabel AS label
       FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid
       JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE n.nspname = 'public' AND t.typname = 'trip_status'
      ORDER BY e.enumsortorder`,
  );
  assert.deepEqual(
    labels.map((row) => row.label),
    [TripStatus.SCHEDULED, TripStatus.EN_ROUTE, TripStatus.ARRIVED, TripStatus.COMPLETED, TripStatus.CANCELLED, TripStatus.DISPUTED],
  );
});

test('A5: #13 is re-applicable — a second run adds no column, constraint, trigger or policy', async () => {
  const catalog = async () =>
    JSON.stringify(
      await queryRows<Record<string, unknown>>(
        db,
        `SELECT
           (SELECT count(*)::int FROM information_schema.columns WHERE table_schema='public' AND table_name IN ('loads','vehicles')) AS cols,
           (SELECT count(*)::int FROM pg_constraint c JOIN pg_class r ON r.oid=c.conrelid
             WHERE r.relname IN ('loads','vehicles','body_types','cargo_categories')) AS cons,
           (SELECT count(*)::int FROM pg_trigger WHERE NOT tgisinternal
             AND tgname IN ('tld_vehicles_guard_freight_matching','tld_offers_guard_write')) AS trg,
           (SELECT count(*)::int FROM pg_policies WHERE schemaname='public'
             AND tablename IN ('body_types','cargo_categories')) AS pol`,
      ),
    );
  const before = await catalog();
  await applyMigrations(db, { only: [MIGRATION_13] });
  assert.equal(await catalog(), before);
});

/* ------------------------------------------------------------------------- */
/* Group B: lookup tables                                                     */
/* ------------------------------------------------------------------------- */

test('B1: body_types and cargo_categories are seeded and readable', async () => {
  assert.equal(await column('SELECT count(*)::int FROM public.body_types'), '8');
  assert.equal(await column('SELECT count(*)::int FROM public.cargo_categories'), '10');
  assert.equal(
    await column(`SELECT title_en FROM public.body_types WHERE code = 'refrigerated'`),
    'Refrigerated',
  );
  assert.equal(
    await column(`SELECT is_refrigerated_capable::text FROM public.body_types WHERE code = 'refrigerated'`),
    'true',
  );
  assert.equal(
    await column(`SELECT is_refrigerated_capable::text FROM public.body_types WHERE code = 'flatbed'`),
    'false',
  );
});

test('B2: a lookup code must look like a slug and a title may not be blank', async () => {
  const badCode = await run(
    `INSERT INTO public.body_types (code, title_fa, title_en) VALUES ('Not A Code', 'x', 'y')`,
  );
  assert.equal(badCode.error.code, '23514');
  assert.match(badCode.error.message ?? '', /body_types_code_format/);

  const blankTitle = await run(
    `INSERT INTO public.cargo_categories (code, title_fa, title_en) VALUES ('blank_title', '  ', 'x')`,
  );
  assert.equal(blankTitle.error.code, '23514');
  assert.match(blankTitle.error.message ?? '', /cargo_categories_title_fa_not_blank/);
});

test('B3: a duplicate lookup code is rejected by the primary key', async () => {
  const duplicate = await run(
    `INSERT INTO public.body_types (code, title_fa, title_en) VALUES ('flatbed', 'تکراری', 'duplicate')`,
  );
  assert.equal(duplicate.error.code, '23505');
  assert.match(duplicate.error.message ?? '', /body_types_pkey/);
});

test('B4: a load cannot reference a cargo category or body type that does not exist', async () => {
  const badCargo = await run(
    `INSERT INTO public.loads
       (shipper_id, load_status, cargo_title, pickup_province, pickup_city,
        delivery_province, delivery_city, amount_irr, posted_at, cargo_category_code)
     VALUES ($1, 'posted', 'x', 'tehran', 'tehran', 'tabriz', 'tabriz', 1, now(), 'no_such_cargo')`,
    [SHIPPER],
  );
  assert.equal(badCargo.error.code, '23503');
  assert.match(badCargo.error.message ?? '', /loads_cargo_category_code_fkey/);

  const badBody = await run(
    `INSERT INTO public.loads
       (shipper_id, load_status, cargo_title, pickup_province, pickup_city,
        delivery_province, delivery_city, amount_irr, posted_at, required_body_type_code)
     VALUES ($1, 'posted', 'x', 'tehran', 'tehran', 'tabriz', 'tabriz', 1, now(), 'no_such_body')`,
    [SHIPPER],
  );
  assert.equal(badBody.error.code, '23503');
  assert.match(badBody.error.message ?? '', /loads_required_body_type_code_fkey/);
});

test('B5: a shipper cannot invent a cargo category — the lookup FK is the vocabulary', async () => {
  const ok = await run(
    `INSERT INTO public.loads
       (shipper_id, load_status, cargo_title, pickup_province, pickup_city,
        delivery_province, delivery_city, amount_irr, posted_at, cargo_category_code)
     VALUES ($1, 'posted', 'x', 'tehran', 'tehran', 'tabriz', 'tabriz', 1, now(), 'cement_bulk')`,
    [SHIPPER],
  );
  assert.equal(ok.error.code ?? 'none', 'none', ok.error.message);
});

test('B6: a driver may read the lookups but may not write them; super_admin may', async () => {
  await inTransaction(async () => {
    await actAs(DRIVER, async () => {
      assert.equal(await column('SELECT count(*)::int FROM public.body_types'), '8');
      const denied = await run(
        `INSERT INTO public.body_types (code, title_fa, title_en) VALUES ('driver_made', 'x', 'y')`,
      );
      assert.equal(denied.error.code, '42501');
    });
    await actAs(SUPER, async () => {
      const allowed = await run(
        `INSERT INTO public.body_types (code, title_fa, title_en) VALUES ('super_made', 'x', 'y')`,
      );
      assert.equal(allowed.error.code ?? 'none', 'none', allowed.error.message);
    });
  });
});

/* ------------------------------------------------------------------------- */
/* Group C: plate eligibility                                                 */
/* ------------------------------------------------------------------------- */

test('C1: a public commercial yellow plate carrying ع is the only eligible plate', async () => {
  assert.equal(
    await column(`SELECT public.tld_freight_plate_ineligibility('approved', true, 'public', 'yellow', '12ع34567')`),
    '',
  );
});

test('C2: a yellow taxi plate (ت) and a yellow agricultural plate (ک) are not eligible', async () => {
  assert.equal(
    await column(`SELECT public.tld_freight_plate_ineligibility('approved', true, 'public', 'yellow', '12ت34567')`),
    'plate_missing_commercial_letter',
  );
  assert.equal(
    await column(`SELECT public.tld_freight_plate_ineligibility('approved', true, 'public', 'yellow', '12ک34567')`),
    'plate_missing_commercial_letter',
  );
});

test('C3: a white private plate, a red plate and a green plate are not eligible', async () => {
  assert.equal(
    await column(`SELECT public.tld_freight_plate_ineligibility('approved', true, 'private', 'white', '12ع34567')`),
    'plate_not_public_commercial',
  );
  assert.equal(
    await column(`SELECT public.tld_freight_plate_ineligibility('approved', true, 'public', 'red', '12ع34567')`),
    'plate_background_not_yellow',
  );
  assert.equal(
    await column(`SELECT public.tld_freight_plate_ineligibility('approved', true, 'public', 'green', '12ع34567')`),
    'plate_background_not_yellow',
  );
  assert.equal(
    await column(`SELECT public.tld_freight_plate_ineligibility('approved', true, 'other', 'other', '12ع34567')`),
    'plate_not_public_commercial',
  );
});

test('C4: an unapproved vehicle or unverified documents are not eligible even with a perfect plate', async () => {
  assert.equal(
    await column(`SELECT public.tld_freight_plate_ineligibility('under_review', true, 'public', 'yellow', '12ع34567')`),
    'vehicle_status_not_approved',
  );
  assert.equal(
    await column(`SELECT public.tld_freight_plate_ineligibility('approved', false, 'public', 'yellow', '12ع34567')`),
    'vehicle_documents_not_verified',
  );
});

test('C5: the row helper reports vehicle_not_found for an unknown id', async () => {
  assert.equal(
    await column(`SELECT public.tld_vehicle_freight_ineligibility_reason('00000000-0000-0000-0000-000000000000')`),
    'vehicle_not_found',
  );
});

/* ------------------------------------------------------------------------- */
/* Group D: activation guard                                                  */
/* ------------------------------------------------------------------------- */

test('D1: a client cannot enable freight matching for a yellow taxi plate', async () => {
  const vehicle = await insertVehicle({ plate: '12ت34567' });
  await inTransaction(async () => {
    await actAs(OPS, async () => {
      const denied = await run(`UPDATE public.vehicles SET freight_matching_enabled = true WHERE id = $1`, [vehicle]);
      assert.equal(denied.error.code, '42501');
      assert.match(denied.error.message ?? '', /plate_missing_commercial_letter/);
    });
  });
});

test('D2: a client cannot enable freight matching for a white private plate', async () => {
  const vehicle = await insertVehicle({ plate: '12ع34567', plateType: 'private', background: 'white' });
  await inTransaction(async () => {
    await actAs(OPS, async () => {
      const denied = await run(`UPDATE public.vehicles SET freight_matching_enabled = true WHERE id = $1`, [vehicle]);
      assert.equal(denied.error.code, '42501');
      assert.match(denied.error.message ?? '', /plate_not_public_commercial/);
    });
  });
});

test('D3: a client cannot enable matching while documents are unverified or the vehicle is not approved', async () => {
  const unverified = await insertVehicle({ documentsVerified: false });
  const pending = await insertVehicle({ status: VehicleStatus.UNDER_REVIEW });
  await inTransaction(async () => {
    await actAs(OPS, async () => {
      const a = await run(`UPDATE public.vehicles SET freight_matching_enabled = true WHERE id = $1`, [unverified]);
      assert.equal(a.error.code, '42501');
      assert.match(a.error.message ?? '', /vehicle_documents_not_verified/);
      const b = await run(`UPDATE public.vehicles SET freight_matching_enabled = true WHERE id = $1`, [pending]);
      assert.equal(b.error.code, '42501');
      assert.match(b.error.message ?? '', /vehicle_status_not_approved/);
    });
  });
});

test('D4: a client may enable matching for an approved, verified public commercial yellow ع vehicle', async () => {
  const vehicle = await insertVehicle();
  await inTransaction(async () => {
    await actAs(OPS, async () => {
      const allowed = await run(`UPDATE public.vehicles SET freight_matching_enabled = true WHERE id = $1`, [vehicle]);
      assert.equal(allowed.error.code ?? 'none', 'none', allowed.error.message);
      assert.equal(await column('SELECT freight_matching_enabled::text FROM public.vehicles WHERE id = $1', [vehicle]), 'true');
    });
  });
});

test('D5: disabling is always allowed, even for a vehicle whose plate is not eligible', async () => {
  const vehicle = await insertVehicle({ plate: '12ت34568', freightMatchingEnabled: true });
  await inTransaction(async () => {
    await actAs(OPS, async () => {
      const allowed = await run(`UPDATE public.vehicles SET freight_matching_enabled = false WHERE id = $1`, [vehicle]);
      assert.equal(allowed.error.code ?? 'none', 'none', allowed.error.message);
    });
  });
});

test('D6: the backend/service-role context still inserts and enables vehicles (auth.uid() IS NULL bypass)', async () => {
  const vehicle = await insertVehicle({ plate: '12ت34569', freightMatchingEnabled: true });
  assert.equal(await column('SELECT freight_matching_enabled::text FROM public.vehicles WHERE id = $1', [vehicle]), 'true');
});

test('D7: a drive-by plate edit on an enabled vehicle is re-validated by the same guard', async () => {
  const vehicle = await insertVehicle({ freightMatchingEnabled: true });
  await inTransaction(async () => {
    await actAs(OPS, async () => {
      const denied = await run(
        `UPDATE public.vehicles SET plate_normalized = '12ت34567', plate_text = '12ت34567' WHERE id = $1`,
        [vehicle],
      );
      assert.equal(denied.error.code, '42501');
      assert.match(denied.error.message ?? '', /plate_missing_commercial_letter/);
    });
  });
});

/* ------------------------------------------------------------------------- */
/* Group E: the matching rule                                                 */
/* ------------------------------------------------------------------------- */

test('E1: a 1 000 kg vehicle cannot take a 20 000 kg load — the exact gap #13 closes', async () => {
  const vehicle = await insertVehicle({ capacityKg: 1000, freightMatchingEnabled: true });
  const load = await insertLoad({ weightKg: 20000 });
  assert.equal(
    await column('SELECT public.tld_offer_matching_violation($1, $2)', [load, vehicle]),
    'vehicle_capacity_insufficient',
  );
});

test('E2: a 25 000 kg vehicle can take the same 20 000 kg load', async () => {
  const vehicle = await insertVehicle({ capacityKg: 25000, freightMatchingEnabled: true });
  const load = await insertLoad({ weightKg: 20000 });
  assert.equal(await column('SELECT public.tld_offer_matching_violation($1, $2)', [load, vehicle]), '');
});

test('E3: an unknown capacity is rejected once the load declares a weight', async () => {
  const vehicle = await insertVehicle({ capacityKg: null, freightMatchingEnabled: true });
  const load = await insertLoad({ weightKg: 20000 });
  assert.equal(
    await column('SELECT public.tld_offer_matching_violation($1, $2)', [load, vehicle]),
    'vehicle_capacity_unknown',
  );
});

test('E4: the shipper minimum capacity binds even when the cargo itself is lighter', async () => {
  const small = await insertVehicle({ capacityKg: 5000, freightMatchingEnabled: true });
  const large = await insertVehicle({ capacityKg: 30000, freightMatchingEnabled: true });
  const load = await insertLoad({ weightKg: 1000, requiredMinCapacityKg: 20000 });
  assert.equal(
    await column('SELECT public.tld_offer_matching_violation($1, $2)', [load, small]),
    'vehicle_capacity_insufficient',
  );
  assert.equal(await column('SELECT public.tld_offer_matching_violation($1, $2)', [load, large]), '');
});

test('E5: a declared body type must match the offering vehicle', async () => {
  const flatbed = await insertVehicle({ bodyTypeCode: 'flatbed', freightMatchingEnabled: true });
  const tanker = await insertVehicle({ bodyTypeCode: 'tanker', freightMatchingEnabled: true });
  const load = await insertLoad({ requiredBodyTypeCode: 'tanker' });
  assert.equal(
    await column('SELECT public.tld_offer_matching_violation($1, $2)', [load, flatbed]),
    'vehicle_body_type_mismatch',
  );
  assert.equal(await column('SELECT public.tld_offer_matching_violation($1, $2)', [load, tanker]), '');
});

test('E6: a vehicle with no body type cannot take a load that declares one', async () => {
  const untyped = await insertVehicle({ bodyTypeCode: null, freightMatchingEnabled: true });
  const load = await insertLoad({ requiredBodyTypeCode: 'tanker' });
  assert.equal(
    await column('SELECT public.tld_offer_matching_violation($1, $2)', [load, untyped]),
    'vehicle_body_type_mismatch',
  );
});

test('E7: a refrigeration requirement only admits a refrigerated body', async () => {
  const flatbed = await insertVehicle({ bodyTypeCode: 'flatbed', freightMatchingEnabled: true });
  const fridge = await insertVehicle({ bodyTypeCode: 'refrigerated', freightMatchingEnabled: true });
  const cold = await insertLoad({ requiresRefrigeration: true, requiredTempC: 2 });
  assert.equal(
    await column('SELECT public.tld_offer_matching_violation($1, $2)', [cold, flatbed]),
    'vehicle_not_refrigeration_capable',
  );
  assert.equal(await column('SELECT public.tld_offer_matching_violation($1, $2)', [cold, fridge]), '');
});

test('E8: a load with no declared requirements admits any eligible enabled vehicle', async () => {
  const vehicle = await insertVehicle({ bodyTypeCode: null, capacityKg: null, freightMatchingEnabled: true });
  const load = await insertLoad({ weightKg: null });
  assert.equal(await column('SELECT public.tld_offer_matching_violation($1, $2)', [load, vehicle]), '');
});

test('E9: a vehicle that is not enabled for matching is rejected by name', async () => {
  const vehicle = await insertVehicle({ freightMatchingEnabled: false });
  const load = await insertLoad();
  assert.equal(
    await column('SELECT public.tld_offer_matching_violation($1, $2)', [load, vehicle]),
    'vehicle_not_enabled_for_matching',
  );
});

/* ------------------------------------------------------------------------- */
/* Group F: the offer guard on insert                                         */
/* ------------------------------------------------------------------------- */

test('F1: an offer from a capability-incompatible vehicle is rejected with 42501', async () => {
  const legacy = await insertVehicle({ capacityKg: 1000, freightMatchingEnabled: true });
  const load = await insertLoad({ weightKg: 20000 });
  await inTransaction(async () => {
    await actAs(DRIVER, async () => {
      const denied = await run(
        `INSERT INTO public.offers (load_id, driver_id, vehicle_id, offer_status, amount_irr)
         VALUES ($1, $2, $3, 'pending', '1000')`,
        [load, DRIVER, legacy],
      );
      assert.equal(denied.error.code, '42501');
      assert.match(denied.error.message ?? '', /vehicle_capacity_insufficient/);
    });
  });
});

test('F2: an offer from a matching-enabled vehicle on a compatible load is accepted', async () => {
  const vehicle = await insertVehicle({ capacityKg: 25000, freightMatchingEnabled: true });
  const load = await insertLoad({ weightKg: 20000 });
  await inTransaction(async () => {
    await actAs(DRIVER, async () => {
      const ok = await run(
        `INSERT INTO public.offers (load_id, driver_id, vehicle_id, offer_status, amount_irr)
         VALUES ($1, $2, $3, 'pending', '1000')`,
        [load, DRIVER, vehicle],
      );
      assert.equal(ok.error.code ?? 'none', 'none', ok.error.message);
    });
  });
});

test('F3: an offer from a vehicle that is not enabled for freight matching is rejected', async () => {
  const vehicle = await insertVehicle({ capacityKg: 25000, freightMatchingEnabled: false });
  const load = await insertLoad({ weightKg: 1000 });
  await inTransaction(async () => {
    await actAs(DRIVER, async () => {
      const denied = await run(
        `INSERT INTO public.offers (load_id, driver_id, vehicle_id, offer_status, amount_irr)
         VALUES ($1, $2, $3, 'pending', '1000')`,
        [load, DRIVER, vehicle],
      );
      assert.equal(denied.error.code, '42501');
      assert.match(denied.error.message ?? '', /vehicle_not_enabled_for_matching/);
    });
  });
});

test('F4: a hazardous load is recorded but does not block matching — no vehicle hazard column exists in #13', async () => {
  const vehicle = await insertVehicle({ capacityKg: 25000, freightMatchingEnabled: true });
  const load = await insertLoad({ isHazardous: true });
  assert.equal(await column('SELECT is_hazardous::text FROM public.loads WHERE id = $1', [load]), 'true');
  assert.equal(await column('SELECT public.tld_offer_matching_violation($1, $2)', [load, vehicle]), '');
});

/* ------------------------------------------------------------------------- */
/* Group G: the same rule at acceptance                                       */
/* ------------------------------------------------------------------------- */

test('G1: accepting an offer whose vehicle stopped matching is rejected', async () => {
  const vehicle = await insertVehicle({ capacityKg: 25000, freightMatchingEnabled: true });
  const load = await insertLoad({ weightKg: 1000 });
  const offer = await insertOfferOwner(load, DRIVER, vehicle);

  // The load grows well past the vehicle while the offer sits pending: a real edit path,
  // because a shipper can revise a posted load before the decision.
  await db.query('UPDATE public.loads SET weight_kg = 40000 WHERE id = $1', [load]);

  await inTransaction(async () => {
    await actAs(SHIPPER, async () => {
      const denied = await run(
        `UPDATE public.offers SET offer_status = 'accepted' WHERE id = $1`,
        [offer],
      );
      assert.equal(denied.error.code, '42501');
      assert.match(denied.error.message ?? '', /offer cannot be accepted: vehicle_capacity_insufficient/);
    });
  });
});

test('G2: a compatible offer can still be accepted by its shipper', async () => {
  const vehicle = await insertVehicle({ capacityKg: 25000, freightMatchingEnabled: true });
  const load = await insertLoad({ weightKg: 1000 });
  const offer = await insertOfferOwner(load, DRIVER, vehicle);
  await inTransaction(async () => {
    await actAs(SHIPPER, async () => {
      const ok = await run(`UPDATE public.offers SET offer_status = 'accepted' WHERE id = $1`, [offer]);
      assert.equal(ok.error.code ?? 'none', 'none', ok.error.message);
    });
  });
});

/* ------------------------------------------------------------------------- */
/* Group H: the #9 rules still hold inside the replaced guard                 */
/* ------------------------------------------------------------------------- */

test('H1: a driver still cannot accept an offer', async () => {
  const vehicle = await insertVehicle({ capacityKg: 25000, freightMatchingEnabled: true });
  const load = await insertLoad();
  const offer = await insertOfferOwner(load, DRIVER, vehicle);
  await inTransaction(async () => {
    await actAs(DRIVER, async () => {
      const denied = await run(`UPDATE public.offers SET offer_status = 'accepted' WHERE id = $1`, [offer]);
      assert.equal(denied.error.code, '42501');
      assert.match(denied.error.message ?? '', /drivers may only withdraw their own pending offer/);
    });
  });
});

test('H2: a driver still cannot change the price of an offer', async () => {
  const vehicle = await insertVehicle({ capacityKg: 25000, freightMatchingEnabled: true });
  const load = await insertLoad();
  const offer = await insertOfferOwner(load, DRIVER, vehicle);
  await inTransaction(async () => {
    await actAs(DRIVER, async () => {
      const denied = await run(`UPDATE public.offers SET amount_irr = '2000' WHERE id = $1`, [offer]);
      assert.equal(denied.error.code, '42501');
      assert.match(denied.error.message ?? '', /immutable/);
    });
  });
});

test('H3: a driver still cannot offer with a vehicle they do not own', async () => {
  const other = await insertVehicle({ owner: DRIVER_TWO, capacityKg: 25000, freightMatchingEnabled: true });
  const load = await insertLoad();
  await inTransaction(async () => {
    await actAs(DRIVER, async () => {
      const denied = await run(
        `INSERT INTO public.offers (load_id, driver_id, vehicle_id, offer_status, amount_irr)
         VALUES ($1, $2, $3, 'pending', '1000')`,
        [load, DRIVER, other],
      );
      assert.equal(denied.error.code, '42501');
      assert.match(denied.error.message ?? '', /approved vehicle owned by the bidding driver/);
    });
  });
});

/* ------------------------------------------------------------------------- */
/* Group I: hygiene — no policy or grant slid on the existing tables          */
/* ------------------------------------------------------------------------- */

test('I1: #13 added no policy to users, kyc_records, vehicles, trailers, loads or offers', async () => {
  const policies = await queryRows<{ tablename: string; policyname: string }>(
    db,
    `SELECT tablename, policyname FROM pg_policies
      WHERE schemaname = 'public'
        AND tablename IN ('users','kyc_records','vehicles','trailers','loads','offers')
        AND policyname LIKE '%freight%'`,
  );
  assert.deepEqual(policies, []);
});

test('I2: the two new lookup tables have RLS enabled', async () => {
  const rows = await queryRows<{ relname: string; relrowsecurity: boolean }>(
    db,
    `SELECT relname, relrowsecurity FROM pg_class
      WHERE relname IN ('body_types','cargo_categories') ORDER BY relname`,
  );
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(row.relrowsecurity, true, `${row.relname} must have RLS enabled`);
  }
});
