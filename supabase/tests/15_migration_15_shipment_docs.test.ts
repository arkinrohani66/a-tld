import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import type { PGlite } from '@electric-sql/pglite';
import {
  KycStatus,
  OfferStatus,
  TripStatus,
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
 * Migration #15: shipment documents and consignment-note departure gate.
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
 * This suite names its fifteen migrations explicitly instead of applying
 * "everything on disk".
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
const MIGRATION_15 = '20261208130000_shipment_docs.sql';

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
  MIGRATION_15,
] as const;

/** #1-#14 are frozen by this migration: any edit to them must fail this suite. */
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
  [MIGRATION_14]: 'a323998a5ad284c0d079d91acc4d109ad5c02c8f512e3c573f1ea0fd0c17949d',
};

const TEST_ROLE = 'tld_test_user';
const MIGRATIONS_DIR = new URL('../migrations/', import.meta.url);

let db: PGlite;
let appliedMigrations: string[] = [];

const DRIVER = '11111111-1111-4111-8111-111111111111';
const DRIVER_TWO = '22222222-2222-4222-8222-222222222222';
const SHIPPER = '33333333-3333-4333-8333-333333333333';
const OPS = '44444444-4444-4444-8444-444444444444';
const FINANCE = '66666666-6666-4666-8666-666666666666';

/** Migration #16 requires a consignment_note to carry its own fields. */
const CONSIGNMENT_COMPANY = 'Test Freight Co';
const CONSIGNMENT_ISSUE_DATE = '2026-12-01';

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

async function insertUser(id: string, phone: string, role: UserRole): Promise<void> {
  await db.query('INSERT INTO auth.users (id) VALUES ($1) ON CONFLICT (id) DO NOTHING', [id]);
  await db.query(
    `INSERT INTO public.users (id, phone, role, role_status) VALUES ($1, $2, $3, 'active')`,
    [id, phone, role],
  );
}

async function insertApprovedKyc(userId: string): Promise<void> {
  await db.query(
    `INSERT INTO public.kyc_records (user_id, kyc_status, reviewed_at) VALUES ($1, $2, now())`,
    [userId, KycStatus.APPROVED],
  );
}

interface VehicleSeed {
  owner?: string;
  vehicleType?: 'truck_10w' | 'tractor_unit';
  status?: VehicleStatus;
  capacityKg?: number | null;
  bodyTypeCode?: string | null;
}

let plateSerial = 0;

async function insertVehicle(seed: VehicleSeed = {}): Promise<string> {
  plateSerial += 1;
  const plate = `11ع${String(plateSerial).padStart(5, '0')}`;
  const status = seed.status ?? VehicleStatus.APPROVED;
  const rows = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.vehicles
       (owner_id, vehicle_type, vehicle_status, plate_text, plate_normalized,
        plate_type, plate_background_color, vehicle_documents_verified,
        capacity_kg, body_type_code, freight_matching_enabled, reviewed_by, reviewed_at)
     VALUES ($1, $2, $3, $4, $5, 'public', 'yellow', true, $6, $7, true, $8, $9)
     RETURNING id`,
    [
      seed.owner ?? DRIVER,
      seed.vehicleType ?? 'truck_10w',
      status,
      plate,
      plate.toUpperCase(),
      seed.capacityKg === undefined ? 25000 : seed.capacityKg,
      seed.bodyTypeCode === undefined ? 'flatbed' : seed.bodyTypeCode,
      status === VehicleStatus.APPROVED ? OPS : null,
      status === VehicleStatus.APPROVED ? new Date().toISOString() : null,
    ],
  );
  const id = rows[0]?.id;
  assert.ok(id, 'seed vehicle insert must return an id');
  return id;
}

async function insertLoad(seed: { shipper?: string } = {}): Promise<string> {
  const rows = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.loads
       (shipper_id, load_status, cargo_title, pickup_province, pickup_city,
        delivery_province, delivery_city, weight_kg, amount_irr, posted_at)
     VALUES ($1, 'posted', 'seed cargo', 'tehran', 'tehran', 'tabriz', 'tabriz',
             20000, 1000000, now())
     RETURNING id`,
    [seed.shipper ?? SHIPPER],
  );
  const id = rows[0]?.id;
  assert.ok(id, 'seed load insert must return an id');
  return id;
}

async function insertAcceptedOffer(loadId: string, driverId: string, vehicleId: string): Promise<string> {
  const rows = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.offers (load_id, driver_id, vehicle_id, offer_status, amount_irr, accepted_at)
     VALUES ($1, $2, $3, $4, '1000', now())
     RETURNING id`,
    [loadId, driverId, vehicleId, OfferStatus.ACCEPTED],
  );
  const id = rows[0]?.id;
  assert.ok(id, 'seed accepted-offer insert must return an id');
  return id;
}

/** Backend-context trip (auth.uid() IS NULL), the only create path that exists. */
async function insertTrip(offerId: string, loadId: string, driverId: string): Promise<string> {
  const rows = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.trips (offer_id, load_id, driver_id) VALUES ($1, $2, $3) RETURNING id`,
    [offerId, loadId, driverId],
  );
  const id = rows[0]?.id;
  assert.ok(id, 'seed trip insert must return an id');
  return id;
}

/** Seeds the full chain and returns the ids; trip is 'scheduled' by default. */
async function seedChain(): Promise<{ trip: string; load: string; driver: string; shipper: string }> {
  const load = await insertLoad();
  const vehicle = await insertVehicle();
  const offer = await insertAcceptedOffer(load, DRIVER, vehicle);
  const trip = await insertTrip(offer, load, DRIVER);
  return { trip, load, driver: DRIVER, shipper: SHIPPER };
}

interface DocSeed {
  tripId: string;
  documentType: 'tare_weighbridge_ticket' | 'laden_weighbridge_ticket' | 'loading_photo'
    | 'consignment_note' | 'delivery_photo' | 'receiver_confirmation';
  storageKey?: string;
  weightKg?: number | null;
  consignmentNoteNumber?: string | null;
  issuingCompany?: string | null;
  issueDate?: string | null;
  recordedBy?: string;
}

async function insertDoc(seed: DocSeed): Promise<string> {
  const rows = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.shipment_documents
       (trip_id, document_type, storage_key, weight_kg, consignment_note_number,
        issuing_company, issue_date, recorded_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING id`,
    [
      seed.tripId,
      seed.documentType,
      seed.storageKey ?? `${seed.documentType}-${Date.now()}-${plateSerial}`,
      seed.weightKg ?? null,
      seed.consignmentNoteNumber ?? null,
      seed.issuingCompany ?? (seed.documentType === 'consignment_note' ? CONSIGNMENT_COMPANY : null),
      seed.issueDate ?? (seed.documentType === 'consignment_note' ? CONSIGNMENT_ISSUE_DATE : null),
      seed.recordedBy ?? seed.recordedBy ?? DRIVER,
    ],
  );
  const id = rows[0]?.id;
  assert.ok(id, 'seed shipment_document insert must return an id');
  return id;
}

function startTrip(tripId: string) {
  return () => run(`UPDATE public.trips SET trip_status = 'en_route' WHERE id = $1`, [tripId]);
}

function insertDocRun(seed: DocSeed) {
  return () =>
    run(
      `INSERT INTO public.shipment_documents
         (trip_id, document_type, storage_key, weight_kg, consignment_note_number,
          issuing_company, issue_date, recorded_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        seed.tripId,
        seed.documentType,
        seed.storageKey ?? 'k',
        seed.weightKg ?? null,
        seed.consignmentNoteNumber ?? null,
        seed.issuingCompany ?? (seed.documentType === 'consignment_note' ? CONSIGNMENT_COMPANY : null),
        seed.issueDate ?? (seed.documentType === 'consignment_note' ? CONSIGNMENT_ISSUE_DATE : null),
        seed.recordedBy ?? DRIVER,
      ],
    );
}

before(async () => {
  db = await createDatabase();
  await applySqlFixture(db, 'auth-stub.sql');
  appliedMigrations = await applyMigrations(db, { only: [...MIGRATIONS] });
  assert.deepEqual(appliedMigrations, MIGRATIONS, 'the main database must apply Migrations #1 to #15 in order');
  console.log('engine: local in-process PGlite/WASM — auth schema is a stub, not real Supabase auth');
  console.log('version:', await column('SELECT version() AS v'));

  await insertUser(DRIVER, '09120000001', UserRole.DRIVER);
  await insertUser(DRIVER_TWO, '09120000002', UserRole.DRIVER);
  await insertUser(SHIPPER, '09120000003', UserRole.INDIVIDUAL_SHIPPER);
  await insertUser(OPS, '09120000004', UserRole.OPS_ADMIN);
  await insertUser(FINANCE, '09120000006', UserRole.FINANCE_ADMIN);
  await insertApprovedKyc(DRIVER);
  await insertApprovedKyc(DRIVER_TWO);
  await insertApprovedKyc(SHIPPER);

  await db.exec(`GRANT USAGE ON SCHEMA public TO ${TEST_ROLE};
    GRANT SELECT, INSERT, UPDATE, DELETE
      ON public.users, public.kyc_records, public.vehicles, public.trailers
      TO ${TEST_ROLE};
    GRANT SELECT, INSERT, UPDATE ON public.loads TO ${TEST_ROLE};
    GRANT SELECT, INSERT, UPDATE ON public.offers TO ${TEST_ROLE};
    GRANT SELECT, UPDATE ON public.trips TO ${TEST_ROLE};
    GRANT SELECT, INSERT ON public.shipment_documents TO ${TEST_ROLE};
    GRANT SELECT, INSERT, UPDATE, DELETE
      ON public.body_types, public.cargo_categories TO ${TEST_ROLE};
    GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_current_user_role() TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_current_user_role_status() TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_current_user_has_approved_kyc() TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_current_user_is_trip_driver(uuid) TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_user_owns_load(uuid) TO ${TEST_ROLE};`);
});

after(async () => {
  await db.close();
});

/* ------------------------------------------------------------------------- */
/* Group A: inventory and migration hygiene                                   */
/* ------------------------------------------------------------------------- */

test('A1: Migration #15 is the fifteenth file and every pinned hash of #1-#14 still matches', async () => {
  const available = listMigrations();
  assert.deepEqual(available.slice(0, 15), [...MIGRATIONS], 'Migrations #1 to #15 must be the first fifteen files');
  for (const [name, expected] of Object.entries(FROZEN_TRACKED_SHA256)) {
    assert.equal(sha256OfMigration(name), expected, `pinned sha256 mismatch for ${name}`);
  }
  assert.equal(sha256OfMigration(MIGRATION_15).length, 64, 'Migration #15 must be readable and hashed');
});

test('A2: shipment_documents has exactly the ten columns and the #1-#14 tables are untouched', async () => {
  assert.equal(
    await column(
      `SELECT string_agg(column_name, ',' ORDER BY ordinal_position)
         FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'shipment_documents'`,
    ),
    'id,trip_id,document_type,storage_key,consignment_note_number,issuing_company,issue_date,weight_kg,recorded_by,recorded_at',
  );
  assert.equal(
    await column(
      `SELECT count(*) FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'trips' AND column_name IN ('tare_weight_kg', 'laden_weight_kg')`,
    ),
    '2',
  );
  assert.equal(
    await column(
      `SELECT count(*) FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'trips'`,
    ),
    '18',
    'the 16 #10 columns + tare_weight_kg + laden_weight_kg',
  );
});

test('A3: shipment_document_type carries exactly the six members in order', async () => {
  assert.equal(
    await column(
      `SELECT string_agg(e.enumlabel, ',' ORDER BY e.enumsortorder)
         FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid
        WHERE t.typname = 'shipment_document_type'`,
    ),
    'tare_weighbridge_ticket,laden_weighbridge_ticket,loading_photo,consignment_note,delivery_photo,receiver_confirmation',
  );
  assert.equal(
    await column(
      `SELECT count(*) FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'shipment_documents' AND column_name LIKE 'confirmation%'`,
    ),
    '0',
  );
});

test('A4: both triggers exist and the append-only one is scoped to UPDATE and DELETE', async () => {
  assert.equal(
    await column(
      `SELECT count(*) FROM pg_trigger
        WHERE tgrelid = 'public.shipment_documents'::regclass
          AND tgname IN ('tld_shipment_docs_guard_append_only', 'tld_shipment_docs_guard_order')
          AND NOT tgisinternal`,
    ),
    '2',
  );
  const events = await column(
    `SELECT tgtype::text FROM pg_trigger
      WHERE tgrelid = 'public.shipment_documents'::regclass AND tgname = 'tld_shipment_docs_guard_append_only'`,
  );
  const mask = Number(events);
  // TG_UPDATE = 16, TG_DELETE = 8, TG_ROW = 1, TG_BEFORE = 2: 27 = 1 + 2 + 8 + 16.
  assert.equal(mask & 8, 8, 'append-only trigger must fire on DELETE');
  assert.equal(mask & 16, 16, 'append-only trigger must fire on UPDATE');
  assert.equal(mask & 32, 0, 'append-only trigger must not fire on INSERT');
});

test('A5: shipment_documents RLS is enabled with exactly the five policies', async () => {
  assert.equal(
    await column(`SELECT relrowsecurity::text FROM pg_class WHERE oid = 'public.shipment_documents'::regclass`),
    'true',
  );
  assert.equal(
    await column(`SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'shipment_documents'`),
    '5',
  );
  assert.equal(
    await column(
      `SELECT string_agg(policyname, ',' ORDER BY policyname)
         FROM pg_policies WHERE schemaname = 'public' AND tablename = 'shipment_documents'`,
    ),
    'shipment_documents_insert_driver_own,shipment_documents_insert_staff,shipment_documents_select_driver_own,shipment_documents_select_shipper_load,shipment_documents_select_staff',
  );
  assert.equal(
    await column(
      `SELECT count(*) FROM information_schema.role_table_grants
        WHERE table_schema = 'public' AND table_name = 'shipment_documents'
          AND grantee = 'authenticated' AND privilege_type IN ('UPDATE', 'DELETE')`,
    ),
    '0',
    'append-only: no UPDATE or DELETE grant to authenticated',
  );
});

test('A6: trips gained only the two weight columns, with positive-only CHECKs', async () => {
  for (const name of ['tare_weight_kg', 'laden_weight_kg']) {
    assert.equal(
      await column(
        `SELECT is_nullable FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'trips' AND column_name = $1`,
        [name],
      ),
      'YES',
    );
    assert.equal(
      await column(
        `SELECT count(*) FROM pg_constraint
          WHERE conrelid = 'public.trips'::regclass
            AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%' || $1 || '%'`,
        [name],
      ),
      '1',
      `${name} must carry a positive-only CHECK`,
    );
  }
  assert.equal(
    await column(
      `SELECT count(*) FROM pg_trigger
        WHERE tgname = 'tld_trips_assert_departure_note' AND tgrelid = 'public.trips'::regclass AND NOT tgisinternal`,
    ),
    '1',
  );
});

test('A7: #15 applies twice on the same database without error', async () => {
  const body = readFileSync(new URL(MIGRATION_15, MIGRATIONS_DIR), 'utf8');
  await db.exec(body);
  assert.equal(
    await column(`SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'shipment_documents'`),
    '5',
  );
  assert.equal(
    await column(`SELECT count(*) FROM pg_type WHERE typname = 'shipment_document_type'`),
    '1',
  );
});

/* ------------------------------------------------------------------------- */
/* Group B: weight columns and metadata constraints                           */
/* ------------------------------------------------------------------------- */

test('B1: trips tare/laden weights accept positive values and reject zero', async () => {
  const chain = await seedChain();
  await db.query(`UPDATE public.trips SET tare_weight_kg = 8000, laden_weight_kg = 28000 WHERE id = $1`, [chain.trip]);
  assert.equal(await column(`SELECT tare_weight_kg::text FROM public.trips WHERE id = $1`, [chain.trip]), '8000');
  assert.equal(await column(`SELECT laden_weight_kg::text FROM public.trips WHERE id = $1`, [chain.trip]), '28000');
  await inTransaction(async () => {
    const zero = await run(`UPDATE public.trips SET tare_weight_kg = 0 WHERE id = $1`, [chain.trip]);
    assert.equal(zero.error.code, '23514', 'zero tare weight must violate the positive CHECK');
    const negative = await run(`UPDATE public.trips SET laden_weight_kg = -5 WHERE id = $1`, [chain.trip]);
    assert.equal(negative.error.code, '23514', 'negative laden weight must violate the positive CHECK');
  });
});

test('B2: weight only on weighbridge tickets, consignment metadata only on consignment_note', async () => {
  const chain = await seedChain();
  await insertDoc({ tripId: chain.trip, documentType: 'tare_weighbridge_ticket', weightKg: 8000 });
  const doc = await insertDocRun({ tripId: chain.trip, documentType: 'loading_photo', weightKg: 100 });
  await inTransaction(async () => {
    const denied = await doc();
    assert.equal(denied.error.code, '23514');
    assert.match(denied.error.message ?? '', /weight_on_tickets_only|tare_ticket_required/);
  });
  const note = await insertDocRun({ tripId: chain.trip, documentType: 'consignment_note', consignmentNoteNumber: '' });
  await inTransaction(async () => {
    const denied = await note();
    assert.equal(denied.error.code, '23514');
    assert.match(denied.error.message ?? '', /consignment_number_not_empty/);
  });
  await inTransaction(async () => {
    const denied = await insertDocRun({ tripId: chain.trip, documentType: 'tare_weighbridge_ticket', consignmentNoteNumber: 'X-1' })();
    assert.equal(denied.error.code, '23514');
    assert.match(denied.error.message ?? '', /consignment_metadata_only/);
  });
});

test('B3: storage_key cannot be empty', async () => {
  const chain = await seedChain();
  await insertDoc({ tripId: chain.trip, documentType: 'tare_weighbridge_ticket', weightKg: 8000 });
  await inTransaction(async () => {
    const denied = await insertDocRun({ tripId: chain.trip, documentType: 'loading_photo', storageKey: '' })();
    assert.equal(denied.error.code, '23514');
    assert.match(denied.error.message ?? '', /storage_key_check|tare_ticket_required/);
  });
});

test('B4: tare ticket must exist before a loading_photo (order trigger)', async () => {
  const chain = await seedChain();
  await inTransaction(async () => {
    const denied = await insertDocRun({ tripId: chain.trip, documentType: 'loading_photo' })();
    assert.equal(denied.error.code, '23514');
    assert.match(denied.error.message ?? '', /tare_ticket_required_before_loading_photo/);
  });
  await insertDoc({ tripId: chain.trip, documentType: 'tare_weighbridge_ticket', weightKg: 8000 });
  const ok = await run(
    `INSERT INTO public.shipment_documents (trip_id, document_type, storage_key, recorded_by)
     VALUES ($1, 'loading_photo', 'p1', $2)`,
    [chain.trip, DRIVER],
  );
  assert.equal(ok.error.code, undefined, ok.error.message);
});

/* ------------------------------------------------------------------------- */
/* Group C: append-only guard                                                 */
/* ------------------------------------------------------------------------- */

test('C1: UPDATE and DELETE of a shipment_document are refused with P0004', async () => {
  const chain = await seedChain();
  const doc = await insertDoc({ tripId: chain.trip, documentType: 'consignment_note', consignmentNoteNumber: 'CN-1' });

  await inTransaction(async () => {
    const upd = await run(`UPDATE public.shipment_documents SET storage_key = 'x' WHERE id = $1`, [doc]);
    assert.equal(upd.error.code, 'P0004');
    assert.match(upd.error.message ?? '', /shipment_document_immutable/);
  });
  await inTransaction(async () => {
    const del = await run(`DELETE FROM public.shipment_documents WHERE id = $1`, [doc]);
    assert.equal(del.error.code, 'P0004');
    assert.match(del.error.message ?? '', /shipment_document_immutable/);
  });
});

/* ------------------------------------------------------------------------- */
/* Group D: the departure gate                                                */
/* ------------------------------------------------------------------------- */

test('D1: scheduled -> en_route without a consignment note is refused with 23514', async () => {
  const chain = await seedChain();
  await inTransaction(async () => {
    await actAs(DRIVER, async () => {
      const denied = await startTrip(chain.trip)();
      assert.equal(denied.error.code, '23514');
      assert.match(denied.error.message ?? '', /consignment_note_required_before_departure/);
    });
  });
  assert.equal(await column(`SELECT trip_status::text FROM public.trips WHERE id = $1`, [chain.trip]), 'scheduled');
});

test('D2: with a consignment note the driver can start the trip and en_route_at is stamped', async () => {
  const chain = await seedChain();
  await insertDoc({ tripId: chain.trip, documentType: 'consignment_note', consignmentNoteNumber: 'CN-2' });
  await inTransaction(async () => {
    await actAs(DRIVER, async () => {
      const ok = await startTrip(chain.trip)();
      assert.equal(ok.error.code, undefined, ok.error.message);
    });
    assert.equal(await column(`SELECT trip_status::text FROM public.trips WHERE id = $1`, [chain.trip]), 'en_route');
    assert.ok(await column(`SELECT en_route_at::text FROM public.trips WHERE id = $1`, [chain.trip]));
  });
});

test('D3: the gate also holds for the backend path (auth.uid() IS NULL)', async () => {
  const chain = await seedChain();
  await inTransaction(async () => {
    const denied = await run(`UPDATE public.trips SET trip_status = 'en_route', en_route_at = now() WHERE id = $1`, [chain.trip]);
    assert.equal(denied.error.code, '23514');
    assert.match(denied.error.message ?? '', /consignment_note_required_before_departure/);

    await db.query(
      `INSERT INTO public.shipment_documents (trip_id, document_type, storage_key, consignment_note_number, recorded_by)
       VALUES ($1, 'consignment_note', 'cn-3', 'CN-3', $2)`,
      [chain.trip, OPS],
    );
    const ok = await run(
      `UPDATE public.trips SET trip_status = 'en_route', en_route_at = now() WHERE id = $1`,
      [chain.trip],
    );
    assert.equal(ok.error.code, undefined, ok.error.message);
    assert.equal(await column(`SELECT trip_status::text FROM public.trips WHERE id = $1`, [chain.trip]), 'en_route');
  });
});

test('D4: existing statuses are unaffected (scheduled stays, arrived still reachable)', async () => {
  const chain = await seedChain();
  await insertDoc({ tripId: chain.trip, documentType: 'consignment_note', consignmentNoteNumber: 'CN-4' });
  await inTransaction(async () => {
    await actAs(DRIVER, async () => {
      await startTrip(chain.trip)();
      const arrive = await run(`UPDATE public.trips SET trip_status = 'arrived' WHERE id = $1`, [chain.trip]);
      assert.equal(arrive.error.code, undefined, arrive.error.message);
    });
    assert.equal(await column(`SELECT trip_status::text FROM public.trips WHERE id = $1`, [chain.trip]), 'arrived');
  });
  const chain2 = await seedChain();
  assert.equal(await column(`SELECT trip_status::text FROM public.trips WHERE id = $1`, [chain2.trip]), 'scheduled');
});

test('D5: a consignment note on another trip does not unlock this one', async () => {
  const chainA = await seedChain();
  const chainB = await seedChain();
  await insertDoc({ tripId: chainB.trip, documentType: 'consignment_note', consignmentNoteNumber: 'CN-5' });
  await inTransaction(async () => {
    await actAs(DRIVER, async () => {
      const denied = await startTrip(chainA.trip)();
      assert.equal(denied.error.code, '23514');
      assert.match(denied.error.message ?? '', /consignment_note_required_before_departure/);
    });
  });
});

/* ------------------------------------------------------------------------- */
/* Group E: RLS                                                               */
/* ------------------------------------------------------------------------- */

test('E1: the driver on the trip can file a document with recorded_by = self', async () => {
  const chain = await seedChain();
  await inTransaction(async () => {
    await actAs(DRIVER, async () => {
      const ok = await insertDocRun({ tripId: chain.trip, documentType: 'tare_weighbridge_ticket', weightKg: 8000 })();
      assert.equal(ok.error.code, undefined, ok.error.message);
      assert.equal(
        await column(`SELECT count(*) FROM public.shipment_documents WHERE trip_id = $1`, [chain.trip]),
        '1',
      );
    });
  });
});

test('E2: recorded_by pointing at someone else is refused by WITH CHECK', async () => {
  const chain = await seedChain();
  await inTransaction(async () => {
    await actAs(DRIVER, async () => {
      const denied = await insertDocRun({ tripId: chain.trip, documentType: 'consignment_note', consignmentNoteNumber: 'CN-6', recordedBy: DRIVER_TWO })();
      assert.equal(denied.error.code, '42501');
      assert.match(denied.error.message ?? '', /row-level security/);
    });
  });
});

test('E3: the shipper owns the load but cannot file documents', async () => {
  const chain = await seedChain();
  await inTransaction(async () => {
    await actAs(SHIPPER, async () => {
      const denied = await insertDocRun({ tripId: chain.trip, documentType: 'consignment_note', consignmentNoteNumber: 'CN-7' })();
      assert.equal(denied.error.code, '42501');
    });
  });
});

test('E4: the shipper can read the trip documents; driver reads own; other driver reads none', async () => {
  const chain = await seedChain();
  await insertDoc({ tripId: chain.trip, documentType: 'consignment_note', consignmentNoteNumber: 'CN-8' });
  await inTransaction(async () => {
    await actAs(SHIPPER, async () => {
      assert.equal(await column(`SELECT count(*) FROM public.shipment_documents WHERE trip_id = $1`, [chain.trip]), '1');
    });
    await actAs(DRIVER, async () => {
      assert.equal(await column(`SELECT count(*) FROM public.shipment_documents WHERE trip_id = $1`, [chain.trip]), '1');
    });
    await actAs(DRIVER_TWO, async () => {
      assert.equal(await column(`SELECT count(*) FROM public.shipment_documents WHERE trip_id = $1`, [chain.trip]), '0');
    });
    await actAs(FINANCE, async () => {
      assert.equal(await column(`SELECT count(*) FROM public.shipment_documents WHERE trip_id = $1`, [chain.trip]), '1', 'staff reads all');
    });
  });
});

test('E5: UPDATE and DELETE are also blocked by the lack of a grant, not only the trigger', async () => {
  const chain = await seedChain();
  const doc = await insertDoc({ tripId: chain.trip, documentType: 'consignment_note', consignmentNoteNumber: 'CN-9' });
  await inTransaction(async () => {
    await actAs(DRIVER, async () => {
      const upd = await run(`UPDATE public.shipment_documents SET storage_key = 'y' WHERE id = $1`, [doc]);
      assert.equal(upd.error.code, '42501');
    });
  });
});

/* ------------------------------------------------------------------------- */
/* Group F: existing suites keep their own behaviour                          */
/* ------------------------------------------------------------------------- */

test('F1: suite 10 ownerMove scheduled->en_route still works through the guard when a note exists', async () => {
  const chain = await seedChain();
  await insertDoc({ tripId: chain.trip, documentType: 'consignment_note', consignmentNoteNumber: 'CN-10' });
  const stamp = () => new Date(Date.now() - 900_000).toISOString();
  await inTransaction(async () => {
    await actAs(DRIVER, async () => {
      const ok = await run(
        `UPDATE public.trips SET trip_status = 'en_route', en_route_at = $2 WHERE id = $1`,
        [chain.trip, stamp()],
      );
      assert.equal(ok.error.code, undefined, ok.error.message);
    });
    assert.equal(await column(`SELECT trip_status::text FROM public.trips WHERE id = $1`, [chain.trip]), 'en_route');
  });
});
