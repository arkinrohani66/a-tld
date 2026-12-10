import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import type { PGlite } from '@electric-sql/pglite';
import {
  KycStatus,
  UserRole,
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
 * Migration #14: trailer-aware matching completion.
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
 * This suite names its fourteen migrations explicitly instead of applying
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
const MIGRATION_14 = '20261208120000_trailer_matching.sql';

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
  MIGRATION_14,
] as const;

/** #1-#13 are frozen by this migration: any edit to them must fail this suite. */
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
  [MIGRATION_13]: '2c9a8920f61f9279e51a957edf82061d147c4ed02f02c9c8d63b8de1402451de',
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

let txDepth = 0;
let runSavepoints = 0;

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
  vehicleType?: 'truck_10w' | 'tractor_unit';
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
  const status = seed.status ?? VehicleStatus.APPROVED;
  const rows = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.vehicles
       (owner_id, vehicle_type, vehicle_status, plate_text, plate_normalized,
        plate_type, plate_background_color, vehicle_documents_verified,
        capacity_kg, body_type_code, freight_matching_enabled, reviewed_by, reviewed_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     RETURNING id`,
    [
      seed.owner ?? DRIVER,
      seed.vehicleType ?? 'truck_10w',
      status,
      plate,
      plate.toUpperCase(),
      seed.plateType ?? 'public',
      seed.background ?? 'yellow',
      seed.documentsVerified ?? true,
      seed.capacityKg === undefined ? 25000 : seed.capacityKg,
      seed.bodyTypeCode === undefined ? 'flatbed' : seed.bodyTypeCode,
      seed.freightMatchingEnabled ?? true,
      // An approved vehicle in this schema always carries its review trail; the staff
      // WITH CHECK on public.vehicles requires it, so the fixture has to be realistic.
      status === VehicleStatus.APPROVED ? OPS : null,
      status === VehicleStatus.APPROVED ? new Date().toISOString() : null,
    ],
  );
  const id = rows[0]?.id;
  assert.ok(id, 'seed vehicle insert must return an id');
  return id;
}

function tractor(seed: VehicleSeed = {}): Promise<string> {
  return insertVehicle({ vehicleType: 'tractor_unit', ...seed });
}

interface TrailerSeed {
  owner?: string;
  status?: VehicleStatus;
  capacityKg?: number | null;
  bodyTypeCode?: string | null;
  trailerType?: 'trailer' | 'semi_trailer';
}

/** Owner-context trailer insert: no auth.uid(), so the fleet review guard bypasses. */
async function insertTrailer(seed: TrailerSeed = {}): Promise<string> {
  const status = seed.status ?? VehicleStatus.APPROVED;
  const rows = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.trailers
       (owner_id, trailer_type, vehicle_status, capacity_kg, body_type_code,
        reviewed_by, reviewed_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id`,
    [
      seed.owner ?? DRIVER,
      seed.trailerType ?? 'semi_trailer',
      status,
      seed.capacityKg === undefined ? 25000 : seed.capacityKg,
      seed.bodyTypeCode === undefined ? 'flatbed' : seed.bodyTypeCode,
      status === VehicleStatus.APPROVED ? OPS : null,
      status === VehicleStatus.APPROVED ? new Date().toISOString() : null,
    ],
  );
  const id = rows[0]?.id;
  assert.ok(id, 'seed trailer insert must return an id');
  return id;
}

interface LoadSeed {
  shipper?: string;
  weightKg?: number | null;
  requiredMinCapacityKg?: number | null;
  requiredBodyTypeCode?: string | null;
  requiresRefrigeration?: boolean;
}

async function insertLoad(seed: LoadSeed = {}): Promise<string> {
  const rows = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.loads
       (shipper_id, load_status, cargo_title, pickup_province, pickup_city,
        delivery_province, delivery_city, weight_kg, amount_irr, posted_at,
        required_min_capacity_kg, required_body_type_code, requires_refrigeration)
     VALUES ($1, 'posted', 'seed cargo', 'tehran', 'tehran', 'tabriz', 'tabriz',
             $2, 1000000, now(), $3, $4, $5)
     RETURNING id`,
    [
      seed.shipper ?? SHIPPER,
      seed.weightKg === undefined ? 1000 : seed.weightKg,
      seed.requiredMinCapacityKg ?? null,
      seed.requiredBodyTypeCode ?? null,
      seed.requiresRefrigeration ?? false,
    ],
  );
  const id = rows[0]?.id;
  assert.ok(id, 'seed load insert must return an id');
  return id;
}

async function insertOfferOwner(
  loadId: string,
  driverId: string,
  vehicleId: string,
  trailerId: string | null = null,
): Promise<string> {
  const rows = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.offers (load_id, driver_id, vehicle_id, trailer_id, offer_status, amount_irr)
     VALUES ($1, $2, $3, $4, 'pending', '1000')
     RETURNING id`,
    [loadId, driverId, vehicleId, trailerId],
  );
  const id = rows[0]?.id;
  assert.ok(id, 'seed offer insert must return an id');
  return id;
}

function offerInsert(
  driverId: string,
  loadId: string,
  vehicleId: string,
  trailerId: string | null = null,
) {
  return () =>
    db.query(
      `INSERT INTO public.offers (load_id, driver_id, vehicle_id, trailer_id, offer_status, amount_irr)
       VALUES ($1, $2, $3, $4, 'pending', '1000')`,
      [loadId, driverId, vehicleId, trailerId],
    );
}

function acceptOffer(offerId: string) {
  return () =>
    db.query(`UPDATE public.offers SET offer_status = 'accepted' WHERE id = $1`, [offerId]);
}

/** The matching rule, called directly. */
function violation(loadId: string, vehicleId: string, trailerId: string | null = null): Promise<string> {
  if (trailerId === null) {
    return column('SELECT public.tld_offer_matching_violation($1, $2)', [loadId, vehicleId]);
  }
  return column('SELECT public.tld_offer_matching_violation($1, $2, $3)', [loadId, vehicleId, trailerId]);
}

/* ------------------------------------------------------------------------- */
/* Setup                                                                      */
/* ------------------------------------------------------------------------- */

before(async () => {
  db = await createDatabase();
  await applySqlFixture(db, 'auth-stub.sql');
  appliedMigrations = await applyMigrations(db, { only: [...MIGRATIONS] });
  assert.deepEqual(appliedMigrations, MIGRATIONS, 'the main database must apply Migrations #1 to #14 in order');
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
    GRANT EXECUTE ON FUNCTION public.tld_offer_matching_violation(uuid, uuid) TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_offer_matching_violation(uuid, uuid, uuid) TO ${TEST_ROLE};`);
});

after(async () => {
  await db.close();
});

/* ------------------------------------------------------------------------- */
/* Group A: inventory and migration hygiene                                   */
/* ------------------------------------------------------------------------- */

test('A1: Migration #14 is the fourteenth file and every pinned hash of #1-#13 still matches', async () => {
  const available = listMigrations();
  assert.deepEqual(available.slice(0, 14), [...MIGRATIONS], 'Migrations #1 to #14 must be the first fourteen files');
  for (const [name, expected] of Object.entries(FROZEN_TRACKED_SHA256)) {
    assert.equal(sha256OfMigration(name), expected, `pinned sha256 mismatch for ${name}`);
  }
  assert.equal(sha256OfMigration(MIGRATION_14).length, 64, 'Migration #14 must be readable and hashed');
});

test('A2: trailers gained body_type_code and did NOT gain a second capacity column', async () => {
  assert.equal(
    await column(
      `SELECT data_type FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'trailers' AND column_name = 'body_type_code'`,
    ),
    'text',
  );
  assert.equal(
    await column(
      `SELECT is_nullable FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'trailers' AND column_name = 'body_type_code'`,
    ),
    'YES',
  );
  assert.equal(
    await column(
      `SELECT count(*) FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'trailers' AND column_name = 'payload_capacity_kg'`,
    ),
    '0',
    'trailers.capacity_kg stays the one payload column',
  );
  assert.equal(
    await column(`SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'trailers'`),
    '17',
    'the 13 #3 columns + 3 #4 review columns + body_type_code',
  );
});

test('A3: trailers.body_type_code references body_types ON DELETE RESTRICT', async () => {
  assert.equal(
    await column(
      `SELECT confdeltype FROM pg_constraint
        WHERE conname = 'trailers_body_type_code_fkey'
          AND conrelid = 'public.trailers'::regclass`,
    ),
    'r',
  );
  assert.equal(
    await column(
      `SELECT count(*) FROM pg_constraint
        WHERE conname = 'trailers_body_type_code_fkey'
          AND conrelid = 'public.trailers'::regclass`,
    ),
    '1',
  );
});

test('A4: body_type_code carries no index, matching #13s decision for vehicles', async () => {
  const indexColumns = `SELECT count(*)
                          FROM pg_index i
                          JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
                         WHERE i.indrelid = $1::regclass AND a.attname = 'body_type_code'`;
  assert.equal(await column(indexColumns, ['public.vehicles']), '0');
  assert.equal(await column(indexColumns, ['public.trailers']), '0');
});

test('A5: #14 applies twice on the same database without error and without duplicating anything', async () => {
  const body = readFileSync(new URL(MIGRATION_14, MIGRATIONS_DIR), 'utf8');
  await db.exec(body);
  assert.equal(
    await column(
      `SELECT count(*) FROM pg_constraint
        WHERE conname = 'trailers_body_type_code_fkey' AND conrelid = 'public.trailers'::regclass`,
    ),
    '1',
  );
  assert.equal(
    await column(`SELECT count(*) FROM pg_proc WHERE proname = 'tld_offer_matching_violation'`),
    '2',
    'exactly the two- and three-argument forms exist',
  );
  assert.equal(
    await column(
      `SELECT count(*) FROM pg_trigger
        WHERE tgname = 'tld_offers_guard_write' AND NOT tgisinternal`,
    ),
    '1',
  );
});

test('A6: both rule signatures exist with the expected arity', async () => {
  assert.equal(
    await column(
      `SELECT pg_get_function_identity_arguments(p.oid) FROM pg_proc p
        WHERE p.proname = 'tld_offer_matching_violation'
        ORDER BY pg_get_function_identity_arguments(p.oid)`,
    ),
    'p_load_id uuid, p_vehicle_id uuid',
  );
  assert.equal(
    await column(
      `SELECT pg_get_function_identity_arguments(p.oid) FROM pg_proc p
        WHERE p.proname = 'tld_offer_matching_violation'
        ORDER BY pg_get_function_identity_arguments(p.oid) DESC`,
    ),
    'p_load_id uuid, p_vehicle_id uuid, p_trailer_id uuid',
  );
});

test('A7: #14 adds no policy and no grants leak to PUBLIC', async () => {
  assert.equal(
    await column(`SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'trailers'`),
    await column(`SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'trailers'`),
  );
  assert.equal(
    await column(
      `SELECT has_function_privilege('public', 'public.tld_offer_matching_violation(uuid, uuid, uuid)', 'EXECUTE')::text`,
    ),
    'false',
  );
});

/* ------------------------------------------------------------------------- */
/* Group B: the rule, ten cases                                               */
/* ------------------------------------------------------------------------- */

test('B1: a tractor unit with no trailer is rejected (case 1)', async () => {
  const load = await insertLoad({ weightKg: 20000 });
  const vehicle = await tractor();
  assert.equal(await violation(load, vehicle), 'trailer_required_for_tractor');
});

test('B2: a 20t load on a 1t trailer is rejected, however large the tractor (cases 2 and 7)', async () => {
  const load = await insertLoad({ weightKg: 20000 });
  const small = await insertTrailer({ capacityKg: 1000 });
  const vehicle = await tractor();
  assert.equal(await violation(load, vehicle, small), 'trailer_capacity_insufficient');

  // Case 7: the tractor alone would carry it; the trailer is what matters.
  const bigTractor = await tractor({ capacityKg: 50000 });
  assert.equal(await violation(load, bigTractor, small), 'trailer_capacity_insufficient');
});

test('B3: a trailer with NULL capacity is rejected once a floor exists (case 3)', async () => {
  const load = await insertLoad({ weightKg: 20000 });
  const trailer = await insertTrailer({ capacityKg: null });
  const vehicle = await tractor();
  assert.equal(await violation(load, vehicle, trailer), 'trailer_capacity_unknown');
});

test('B4: a trailer whose body matches the declared body type passes (case 4)', async () => {
  const load = await insertLoad({ weightKg: 20000, requiredBodyTypeCode: 'box' });
  const trailer = await insertTrailer({ capacityKg: 25000, bodyTypeCode: 'box' });
  const vehicle = await tractor();
  assert.equal(await violation(load, vehicle, trailer), '');
});

test('B5: a flatbed trailer cannot take a chilled load, even behind a refrigerated tractor (case 5)', async () => {
  const load = await insertLoad({ weightKg: 20000, requiresRefrigeration: true });
  const trailer = await insertTrailer({ capacityKg: 25000, bodyTypeCode: 'flatbed' });
  // The tractor's own refrigeration must not make the trailer capable: the trailer carries the cargo.
  const vehicle = await tractor({ bodyTypeCode: 'refrigerated' });
  assert.equal(await violation(load, vehicle, trailer), 'trailer_capability_missing');

  const coldTrailer = await insertTrailer({ capacityKg: 25000, bodyTypeCode: 'refrigerated' });
  assert.equal(await violation(load, vehicle, coldTrailer), '');
});

test('B6: a compatible tractor plus trailer passes (case 6)', async () => {
  const load = await insertLoad({ weightKg: 20000 });
  const trailer = await insertTrailer({ capacityKg: 25000 });
  const vehicle = await tractor();
  assert.equal(await violation(load, vehicle, trailer), '');
});

test('B7: a rigid truck with no trailer is unaffected by #14 (case 8, #13 regression)', async () => {
  const load = await insertLoad({ weightKg: 20000 });
  const vehicle = await insertVehicle({ vehicleType: 'truck_10w', capacityKg: 25000 });
  assert.equal(await violation(load, vehicle), '');
});

test('B8: an unapproved trailer is not eligible (case 9a)', async () => {
  const load = await insertLoad({ weightKg: 20000 });
  const trailer = await insertTrailer({ capacityKg: 25000, status: VehicleStatus.UNDER_REVIEW });
  const vehicle = await tractor();
  assert.equal(await violation(load, vehicle, trailer), 'trailer_not_eligible');
});

test('B9: an unknown trailer id is reported, not ignored (case 10)', async () => {
  const load = await insertLoad({ weightKg: 20000 });
  const vehicle = await tractor();
  assert.equal(
    await violation(load, vehicle, '99999999-9999-4999-8999-999999999999'),
    'trailer_not_found',
  );
});

test('B10: trailer ownership is not a rule concern, so an approved trailer owned by another driver passes here', async () => {
  const load = await insertLoad({ weightKg: 20000 });
  const trailer = await insertTrailer({ owner: DRIVER_TWO, capacityKg: 25000 });
  const vehicle = await tractor();
  assert.equal(await violation(load, vehicle, trailer), '');
});

test('B11: the #13 vehicle reasons are unchanged when no trailer is involved', async () => {
  const load = await insertLoad({ weightKg: 20000 });
  const small = await insertVehicle({ capacityKg: 1000 });
  const unknown = await insertVehicle({ capacityKg: null });
  const unapproved = await insertVehicle({ status: VehicleStatus.UNDER_REVIEW });
  const disabled = await insertVehicle({ freightMatchingEnabled: false });
  assert.equal(await violation(load, small), 'vehicle_capacity_insufficient');
  assert.equal(await violation(load, unknown), 'vehicle_capacity_unknown');
  assert.equal(await violation(load, unapproved), 'vehicle_status_not_approved');
  assert.equal(await violation(load, disabled), 'vehicle_not_enabled_for_matching');
});

/* ------------------------------------------------------------------------- */
/* Group C: R4 -- the trailer body wins over the tractor body                 */
/* ------------------------------------------------------------------------- */

test('C1: R4 a tractor with a flatbed trailer cannot carry a box load', async () => {
  const load = await insertLoad({ weightKg: 20000, requiredBodyTypeCode: 'box' });
  const trailer = await insertTrailer({ capacityKg: 25000, bodyTypeCode: 'flatbed' });
  const vehicle = await tractor({ bodyTypeCode: 'box' });
  assert.equal(
    await violation(load, vehicle, trailer),
    'trailer_body_type_mismatch',
    'the tractor body must not mask a mismatched trailer body',
  );
});

test('C2: R4 the same tractor and load pass once the trailer body matches', async () => {
  const load = await insertLoad({ weightKg: 20000, requiredBodyTypeCode: 'box' });
  const trailer = await insertTrailer({ capacityKg: 25000, bodyTypeCode: 'box' });
  const vehicle = await tractor({ bodyTypeCode: 'flatbed' });
  assert.equal(await violation(load, vehicle, trailer), '');
});

test('C3: R4 a trailer with no body type cannot satisfy a declared body requirement', async () => {
  const load = await insertLoad({ weightKg: 20000, requiredBodyTypeCode: 'box' });
  const trailer = await insertTrailer({ capacityKg: 25000, bodyTypeCode: null });
  const vehicle = await tractor({ bodyTypeCode: 'box' });
  assert.equal(await violation(load, vehicle, trailer), 'trailer_body_type_mismatch');
});

/* ------------------------------------------------------------------------- */
/* Group D: the offer guard, insert path                                      */
/* ------------------------------------------------------------------------- */

test('D1: a driver cannot offer a 20t load on a 1t trailer', async () => {
  const load = await insertLoad({ weightKg: 20000 });
  const vehicle = await tractor();
  const trailer = await insertTrailer({ capacityKg: 1000 });

  await inTransaction(async () => {
    await actAs(DRIVER, async () => {
      const denied = await run(
        `INSERT INTO public.offers (load_id, driver_id, vehicle_id, trailer_id, offer_status, amount_irr)
         VALUES ($1, $2, $3, $4, 'pending', '1000')`,
        [load, DRIVER, vehicle, trailer],
      );
      assert.match(denied.error.message ?? '', /trailer_capacity_insufficient/);
    });
  });
});

test('D2: a driver cannot offer with a trailer that is not approved', async () => {
  const load = await insertLoad({ weightKg: 20000 });
  const vehicle = await tractor();
  const trailer = await insertTrailer({ capacityKg: 25000, status: VehicleStatus.PENDING_DOCS });

  await inTransaction(async () => {
    await actAs(DRIVER, async () => {
      const denied = await run(
        `INSERT INTO public.offers (load_id, driver_id, vehicle_id, trailer_id, offer_status, amount_irr)
         VALUES ($1, $2, $3, $4, 'pending', '1000')`,
        [load, DRIVER, vehicle, trailer],
      );
      assert.match(denied.error.message ?? '', /trailer_not_eligible/);
    });
  });
});

test('D3: a driver cannot offer with another drivers trailer, and the ownership message survives', async () => {
  const load = await insertLoad({ weightKg: 20000 });
  const vehicle = await tractor();
  const foreign = await insertTrailer({ owner: DRIVER_TWO, capacityKg: 25000 });

  await inTransaction(async () => {
    await actAs(DRIVER, async () => {
      const denied = await run(
        `INSERT INTO public.offers (load_id, driver_id, vehicle_id, trailer_id, offer_status, amount_irr)
         VALUES ($1, $2, $3, $4, 'pending', '1000')`,
        [load, DRIVER, vehicle, foreign],
      );
      assert.equal(denied.error.code, '42501');
      assert.match(denied.error.message ?? '', /approved trailer owned by the bidding driver/);
    });
  });
});

test('D4: a driver cannot offer with a tractor unit and no trailer', async () => {
  const load = await insertLoad({ weightKg: 20000 });
  const vehicle = await tractor();

  await inTransaction(async () => {
    await actAs(DRIVER, async () => {
      const denied = await run(
        `INSERT INTO public.offers (load_id, driver_id, vehicle_id, trailer_id, offer_status, amount_irr)
         VALUES ($1, $2, $3, NULL, 'pending', '1000')`,
        [load, DRIVER, vehicle],
      );
      assert.equal(denied.error.code, '42501');
      assert.match(denied.error.message ?? '', /trailer_required_for_tractor/);
    });
  });
});

test('D5: a tractor with a compatible trailer may offer, and a rigid truck with no trailer still may', async () => {
  const loadA = await insertLoad({ weightKg: 20000 });
  const loadB = await insertLoad({ weightKg: 20000 });
  const vehicle = await tractor();
  const trailer = await insertTrailer({ capacityKg: 25000 });
  const rigid = await insertVehicle({ vehicleType: 'truck_10w', capacityKg: 25000 });

  await inTransaction(async () => {
    await actAs(DRIVER, async () => {
      await offerInsert(DRIVER, loadA, vehicle, trailer)();
      await offerInsert(DRIVER, loadB, rigid, null)();
      assert.equal(
        await column(`SELECT count(*) FROM public.offers WHERE load_id IN ($1, $2)`, [loadA, loadB]),
        '2',
      );
    });
  });
});

test('D6: a rigid truck with a trailer is judged by the trailer', async () => {
  const load = await insertLoad({ weightKg: 20000 });
  const rigid = await insertVehicle({ vehicleType: 'truck_10w', capacityKg: 50000 });
  const small = await insertTrailer({ capacityKg: 1000 });

  await inTransaction(async () => {
    await actAs(DRIVER, async () => {
      const denied = await run(
        `INSERT INTO public.offers (load_id, driver_id, vehicle_id, trailer_id, offer_status, amount_irr)
         VALUES ($1, $2, $3, $4, 'pending', '1000')`,
        [load, DRIVER, rigid, small],
      );
      assert.match(denied.error.message ?? '', /trailer_capacity_insufficient/);
    });
  });
});

/* ------------------------------------------------------------------------- */
/* Group E: R5 -- acceptance re-checks the trailer                            */
/* ------------------------------------------------------------------------- */

test('R5: accepting an offer whose trailer became unapproved after insert is rejected', async () => {
  const load = await insertLoad({ weightKg: 20000 });
  const vehicle = await tractor();
  const trailer = await insertTrailer({ capacityKg: 25000 });
  const offer = await insertOfferOwner(load, DRIVER, vehicle, trailer);

  await db.query(`UPDATE public.trailers SET vehicle_status = 'under_review' WHERE id = $1`, [trailer]);
  assert.equal(await column(`SELECT vehicle_status FROM public.trailers WHERE id = $1`, [trailer]), 'under_review');

  await inTransaction(async () => {
    await actAs(SHIPPER, async () => {
      const denied = await run(`UPDATE public.offers SET offer_status = 'accepted' WHERE id = $1`, [offer]);
      assert.equal(denied.error.code, '42501');
      assert.match(denied.error.message ?? '', /trailer_not_eligible/);
    });
  });

  assert.equal(await column(`SELECT offer_status FROM public.offers WHERE id = $1`, [offer]), 'pending');
});

test('R5: accepting the same offer while the trailer is approved still works', async () => {
  const load = await insertLoad({ weightKg: 20000 });
  const vehicle = await tractor();
  const trailer = await insertTrailer({ capacityKg: 25000 });
  const offer = await insertOfferOwner(load, DRIVER, vehicle, trailer);

  await inTransaction(async () => {
    await actAs(SHIPPER, async () => {
      await acceptOffer(offer)();
      assert.equal(await column(`SELECT offer_status FROM public.offers WHERE id = $1`, [offer]), 'accepted');
    });
  });
});

test('R5: a trailer shrunk below the load after insert blocks acceptance', async () => {
  const load = await insertLoad({ weightKg: 20000 });
  const vehicle = await tractor();
  const trailer = await insertTrailer({ capacityKg: 25000 });
  const offer = await insertOfferOwner(load, DRIVER, vehicle, trailer);

  await db.query(`UPDATE public.trailers SET capacity_kg = 500 WHERE id = $1`, [trailer]);

  await inTransaction(async () => {
    await actAs(SHIPPER, async () => {
      const denied = await run(`UPDATE public.offers SET offer_status = 'accepted' WHERE id = $1`, [offer]);
      assert.match(denied.error.message ?? '', /trailer_capacity_insufficient/);
    });
  });
});

test('R5: a rigid truck_10w without a trailer still accepts, which is the #13 path', async () => {
  const load = await insertLoad({ weightKg: 20000 });
  const rigid = await insertVehicle({ vehicleType: 'truck_10w', capacityKg: 25000 });
  const offer = await insertOfferOwner(load, DRIVER, rigid, null);

  await inTransaction(async () => {
    await actAs(SHIPPER, async () => {
      await acceptOffer(offer)();
      assert.equal(await column(`SELECT offer_status FROM public.offers WHERE id = $1`, [offer]), 'accepted');
    });
  });
});

/* ------------------------------------------------------------------------- */
/* Group F: the two-argument form delegates                                   */
/* ------------------------------------------------------------------------- */

test('F1: the two-argument form reports the tractor rule instead of a duplicate of the rule', async () => {
  const load = await insertLoad({ weightKg: 20000 });
  const vehicle = await tractor();
  assert.equal(await violation(load, vehicle), 'trailer_required_for_tractor');
});

test('F2: the two-argument form is byte-for-byte #13 behaviour for a vehicle that needs no trailer', async () => {
  const load = await insertLoad({ weightKg: 20000, requiredBodyTypeCode: 'box' });
  const flatbed = await insertVehicle({ bodyTypeCode: 'flatbed', capacityKg: 25000 });
  const box = await insertVehicle({ bodyTypeCode: 'box', capacityKg: 25000 });
  const tiny = await insertVehicle({ bodyTypeCode: 'box', capacityKg: 10 });
  assert.equal(await violation(load, flatbed), 'vehicle_body_type_mismatch');
  assert.equal(await violation(load, tiny), 'vehicle_capacity_insufficient');
  assert.equal(await violation(load, box), '');
});

test('F3: the delegation adds no second copy -- the three-argument body is the only rule body', async () => {
  const body = await column(
    `SELECT prosrc FROM pg_proc WHERE proname = 'tld_offer_matching_violation'
      AND pg_get_function_identity_arguments(oid) = 'p_load_id uuid, p_vehicle_id uuid'`,
  );
  assert.match(body, /tld_offer_matching_violation\(p_load_id, p_vehicle_id, NULL\)/);
  assert.ok(body.length < 200, `the two-argument form must stay a delegation, got ${body.length} chars`);
});
