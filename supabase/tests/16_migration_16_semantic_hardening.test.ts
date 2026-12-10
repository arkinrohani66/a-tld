/**
 * Migration #16 — shipment-document semantic hardening.
 *
 * Suite #15 proved the behaviours Migration #15 added. Suite #16 covers what
 * #15 left open, and pins the rules #16 must not let drift:
 *   A  the file, its hash, and re-appliability;
 *   B  a consignment_note must carry number, issuing company, issue date and a
 *      storage key (audit C2, C3, C4, C5);
 *   C  weighbridge tickets must carry a weight, and the rules #15 already owns
 *      stay in force under their own constraint names (C7, C8, C9, C10, C11);
 *   D  recorded_by must be the acting user for every role (audit D-j);
 *   E  a complete note still lets the driver depart.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import {
  createDatabase,
  applyMigrations,
  applySqlFixture,
  queryRows,
} from './helpers/pglite.js';

import type { PGlite } from '@electric-sql/pglite';

const TEST_ROLE = 'tld_test_user';
const MIGRATIONS_DIR = new URL('../migrations/', import.meta.url);
const MIGRATION_16 = '20261208140000_shipment_docs_semantic_hardening.sql';

const DRIVER = '11111111-1111-4111-8111-111111111111';
const DRIVER_TWO = '22222222-2222-4222-8222-222222222222';
const SHIPPER = '33333333-3333-4333-8333-333333333333';
const OPS = '44444444-4444-4444-8444-444444444444';
const FINANCE = '66666666-6666-4666-8666-666666666666';

const COMPANY = 'Test Freight Co';
const ISSUE_DATE = '2026-12-01';

/** Every migration #16 must leave byte-identical. */
const FROZEN_SHA256: Record<string, string> = {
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
};

let db: PGlite;
let applied: string[] = [];

function sha256OfMigration(name: string): string {
  return createHash('sha256').update(readFileSync(new URL(name, MIGRATIONS_DIR))).digest('hex');
}

async function column(sql: string, params: unknown[] = []): Promise<string> {
  const rows = await queryRows<Record<string, unknown>>(db, sql, params);
  const row = rows[0];
  if (!row) return '';
  const first = Object.values(row)[0];
  return first === null || first === undefined ? '' : String(first);
}

interface DocSeed {
  tripId: string;
  documentType: string;
  storageKey?: string | null;
  weightKg?: number | null;
  consignmentNoteNumber?: string | null;
  issuingCompany?: string | null;
  issueDate?: string | null;
  recordedBy?: string;
}

const DOC_SQL = `INSERT INTO public.shipment_documents
  (trip_id, document_type, storage_key, weight_kg, consignment_note_number,
   issuing_company, issue_date, recorded_by)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
  RETURNING id`;

function docParams(seed: DocSeed): unknown[] {
  const isNote = seed.documentType === 'consignment_note';
  return [
    seed.tripId,
    seed.documentType,
    seed.storageKey === undefined ? 'storage/key.pdf' : seed.storageKey,
    seed.weightKg === undefined ? null : seed.weightKg,
    seed.consignmentNoteNumber === undefined ? (isNote ? 'CN-1' : null) : seed.consignmentNoteNumber,
    seed.issuingCompany === undefined ? (isNote ? COMPANY : null) : seed.issuingCompany,
    seed.issueDate === undefined ? (isNote ? ISSUE_DATE : null) : seed.issueDate,
    seed.recordedBy ?? OPS,
  ];
}

interface Outcome {
  code?: string;
  message: string;
  detail?: string;
  id?: string;
}

/** The insert itself; the caller owns the transaction. */
async function insertDocInTx(seed: DocSeed): Promise<Outcome> {
  try {
    const rows = await queryRows<{ id: string }>(db, DOC_SQL, docParams(seed));
    return { message: '', id: rows[0]?.id };
  } catch (e) {
    const err = e as { code?: string; message?: string; detail?: string };
    return { code: err.code, message: err.message ?? '', detail: err.detail };
  }
}

/** One document insert in its own rolled-back transaction, optionally as an actor. */
async function insertDoc(actor: string | null, seed: DocSeed): Promise<Outcome> {
  await db.exec('BEGIN');
  try {
    if (actor) {
      await db.query(`SELECT set_config('app.current_user_id', $1, true)`, [actor]);
      await db.exec(`SET LOCAL ROLE ${TEST_ROLE}`);
    }
    return await insertDocInTx(seed);
  } finally {
    await db.exec('ROLLBACK');
    await db.exec('RESET ROLE');
  }
}

function assertRejected(out: Outcome, constraintOrCode: string): void {
  assert.equal(out.code, '23514', `expected 23514, got ${out.code}: ${out.message}`);
  assert.match(
    out.message,
    new RegExp(constraintOrCode),
    `expected the ${constraintOrCode} constraint to be named, got: ${out.message}`,
  );
}

/** Runs one statement in its own rolled-back transaction as an actor. */
async function statementAs(actor: string | null, sql: string, params: unknown[] = []): Promise<Outcome> {
  await db.exec('BEGIN');
  try {
    if (actor) {
      await db.query(`SELECT set_config('app.current_user_id', $1, true)`, [actor]);
      await db.exec(`SET LOCAL ROLE ${TEST_ROLE}`);
    }
    await db.query(sql, params);
    return { message: '' };
  } catch (e) {
    const err = e as { code?: string; message?: string; detail?: string };
    return { code: err.code, message: err.message ?? '', detail: err.detail };
  } finally {
    await db.exec('ROLLBACK');
    await db.exec('RESET ROLE');
  }
}

let plateSerial = 0;

async function seedChain(driverId: string = DRIVER): Promise<string> {
  plateSerial += 1;
  const plate = `66ع${90000 + plateSerial}`;
  const load = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.loads (shipper_id, load_status, cargo_title, pickup_province, pickup_city,
       delivery_province, delivery_city, weight_kg, amount_irr, posted_at)
     VALUES ($1, 'posted', 'seed cargo', 'tehran', 'tehran', 'tabriz', 'tabriz', 20000, 1000000, now())
     RETURNING id`,
    [SHIPPER],
  );
  const loadId = load[0]!.id;
  const vehicle = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.vehicles (owner_id, vehicle_type, vehicle_status, plate_text, plate_normalized,
       plate_type, plate_background_color, vehicle_documents_verified, capacity_kg, body_type_code,
       freight_matching_enabled, reviewed_by, reviewed_at)
     VALUES ($1, 'truck_10w', 'approved', $2, $3, 'public', 'yellow', true, 25000, 'flatbed', true, $4, now())
     RETURNING id`,
    [driverId, plate, plate.toUpperCase(), OPS],
  );
  const vehicleId = vehicle[0]!.id;
  const offer = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.offers (load_id, driver_id, vehicle_id, offer_status, amount_irr, accepted_at)
     VALUES ($1, $2, $3, 'accepted', '1000', now())
     RETURNING id`,
    [loadId, driverId, vehicleId],
  );
  const trip = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.trips (offer_id, load_id, driver_id) VALUES ($1, $2, $3) RETURNING id`,
    [offer[0]!.id, loadId, driverId],
  );
  return trip[0]!.id;
}

before(async () => {
  db = await createDatabase();
  await applySqlFixture(db, 'auth-stub.sql');
  // Pinned to #1-#16: a suite that applies "everything on disk" breaks the day
  // a later migration lands, and its own subject is #16.
  applied = await applyMigrations(db, { through: MIGRATION_16 });
  assert.equal(applied.length, 16, 'there must be exactly sixteen migrations');
  assert.equal(applied[15], MIGRATION_16, 'Migration #16 must be the sixteenth file');

  for (const [id, phone, role] of [
    [DRIVER, '09120000001', 'driver'],
    [DRIVER_TWO, '09120000002', 'driver'],
    [SHIPPER, '09120000003', 'individual_shipper'],
    [OPS, '09120000004', 'ops_admin'],
    [FINANCE, '09120000006', 'finance_admin'],
  ] as const) {
    await db.query('INSERT INTO auth.users (id) VALUES ($1) ON CONFLICT (id) DO NOTHING', [id]);
    await db.query(
      `INSERT INTO public.users (id, phone, role, role_status) VALUES ($1, $2, $3, 'active')`,
      [id, phone, role],
    );
  }
  for (const user of [DRIVER, DRIVER_TWO, SHIPPER]) {
    await db.query(
      `INSERT INTO public.kyc_records (user_id, kyc_status, reviewed_at) VALUES ($1, 'approved', now())`,
      [user],
    );
  }

  await db.exec(`GRANT USAGE ON SCHEMA public TO ${TEST_ROLE};
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.users, public.kyc_records, public.vehicles, public.trailers TO ${TEST_ROLE};
    GRANT SELECT, INSERT, UPDATE ON public.loads, public.offers TO ${TEST_ROLE};
    GRANT SELECT, UPDATE ON public.trips TO ${TEST_ROLE};
    GRANT SELECT, INSERT ON public.shipment_documents TO ${TEST_ROLE};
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
/* A — the file, its hashes, and re-appliability                              */
/* ------------------------------------------------------------------------- */

test('A1: Migrations #1 to #15 are byte-identical to their frozen hashes', () => {
  for (const [name, expected] of Object.entries(FROZEN_SHA256)) {
    assert.equal(sha256OfMigration(name), expected, `pinned sha256 mismatch for ${name}`);
  }
  assert.equal(sha256OfMigration(MIGRATION_16).length, 64, 'Migration #16 must be readable and hashed');
});

test('A2: #16 applies a second time without error and leaves one constraint per rule', async () => {
  await applyMigrations(db, { only: [MIGRATION_16] });
  for (const name of [
    'shipment_documents_required_consignment_fields',
    'shipment_documents_storage_key_nonblank',
    'shipment_documents_weighbridge_weight',
  ]) {
    assert.equal(
      await column(
        `SELECT count(*) FROM pg_constraint WHERE conrelid = 'public.shipment_documents'::regclass AND conname = $1`,
        [name],
      ),
      '1',
      `${name} must exist exactly once after a second apply`,
    );
  }
});

test('A3: the #16 constraints carry the rules the audit asked for', async () => {
  const required = await column(
    `SELECT pg_get_constraintdef(oid) FROM pg_constraint
      WHERE conrelid = 'public.shipment_documents'::regclass
        AND conname = 'shipment_documents_required_consignment_fields'`,
  );
  assert.match(required, /consignment_note_number IS NOT NULL/);
  assert.match(required, /btrim\(consignment_note_number\)/);
  assert.match(required, /issuing_company IS NOT NULL/);
  assert.match(required, /issue_date IS NOT NULL/);
  assert.match(required, /btrim\(storage_key\)/);

  const weigh = await column(
    `SELECT pg_get_constraintdef(oid) FROM pg_constraint
      WHERE conrelid = 'public.shipment_documents'::regclass
        AND conname = 'shipment_documents_weighbridge_weight'`,
  );
  assert.match(weigh, /tare_weighbridge_ticket/);
  assert.match(weigh, /laden_weighbridge_ticket/);
  assert.match(weigh, /weight_kg IS NOT NULL/);

  const nonblank = await column(
    `SELECT pg_get_constraintdef(oid) FROM pg_constraint
      WHERE conrelid = 'public.shipment_documents'::regclass
        AND conname = 'shipment_documents_storage_key_nonblank'`,
  );
  assert.match(nonblank, /btrim\(storage_key\)/);
});

test('A4: the recorded_by guard is a BEFORE INSERT row trigger', async () => {
  assert.equal(
    await column(
      `SELECT count(*) FROM pg_trigger
        WHERE tgrelid = 'public.shipment_documents'::regclass
          AND tgname = 'tld_shipment_docs_guard_recorded_by'
          AND NOT tgisinternal`,
    ),
    '1',
  );
  const def = await column(
    `SELECT pg_get_triggerdef(oid) FROM pg_trigger
      WHERE tgrelid = 'public.shipment_documents'::regclass
        AND tgname = 'tld_shipment_docs_guard_recorded_by'`,
  );
  assert.match(def, /BEFORE INSERT ON public\.shipment_documents/);
  assert.match(def, /FOR EACH ROW/);
  assert.equal(
    await column(
      `SELECT count(*) FROM pg_proc WHERE proname = 'tld_shipment_docs_guard_recorded_by'`,
    ),
    '1',
  );
});

/* ------------------------------------------------------------------------- */
/* B — a consignment note must carry its own fields                           */
/* ------------------------------------------------------------------------- */

test('B1: a complete consignment note is accepted', async () => {
  const trip = await seedChain();
  const out = await insertDoc(null, { tripId: trip, documentType: 'consignment_note' });
  assert.equal(out.code, undefined, out.message);
  assert.ok(out.id, 'a complete note must be stored');
});

test('B2: a consignment note with a NULL number is refused by 23514 (audit C2)', async () => {
  const trip = await seedChain();
  const out = await insertDoc(null, { tripId: trip, documentType: 'consignment_note', consignmentNoteNumber: null });
  assertRejected(out, 'required_consignment_fields');
});

test('B3: a consignment note with a NULL issuing_company is refused (audit C3)', async () => {
  const trip = await seedChain();
  const out = await insertDoc(null, { tripId: trip, documentType: 'consignment_note', issuingCompany: null });
  assertRejected(out, 'required_consignment_fields');
});

test('B4: a consignment note with a NULL issue_date is refused (audit C4)', async () => {
  const trip = await seedChain();
  const out = await insertDoc(null, { tripId: trip, documentType: 'consignment_note', issueDate: null });
  assertRejected(out, 'required_consignment_fields');
});

test('B5: a consignment note with a blank storage key is refused (audit C5)', async () => {
  const trip = await seedChain();
  const out = await insertDoc(null, { tripId: trip, documentType: 'consignment_note', storageKey: '   ' });
  assertRejected(out, 'required_consignment_fields|storage_key_nonblank');
});

test('B6: a whitespace-only consignment number is refused, not stored', async () => {
  const trip = await seedChain();
  const out = await insertDoc(null, { tripId: trip, documentType: 'consignment_note', consignmentNoteNumber: '   ' });
  assertRejected(out, 'required_consignment_fields|consignment_number_not_empty');
});

test('B7: a blank issuing_company is refused, not only a NULL one', async () => {
  const trip = await seedChain();
  const out = await insertDoc(null, { tripId: trip, documentType: 'consignment_note', issuingCompany: '  ' });
  assertRejected(out, 'required_consignment_fields');
});

/* ------------------------------------------------------------------------- */
/* C — weighbridge weights, and the rules #15 already owns                    */
/* ------------------------------------------------------------------------- */

test('C1: a tare ticket with a NULL weight is refused (audit C7)', async () => {
  const trip = await seedChain();
  const out = await insertDoc(null, { tripId: trip, documentType: 'tare_weighbridge_ticket', weightKg: null });
  assertRejected(out, 'weighbridge_weight');
});

test('C2: a laden ticket with a NULL weight is refused (audit C8)', async () => {
  const trip = await seedChain();
  const out = await insertDoc(null, { tripId: trip, documentType: 'laden_weighbridge_ticket', weightKg: null });
  assertRejected(out, 'weighbridge_weight');
});

test('C3: a tare ticket with a positive weight is accepted', async () => {
  const trip = await seedChain();
  const out = await insertDoc(null, { tripId: trip, documentType: 'tare_weighbridge_ticket', weightKg: 8000 });
  assert.equal(out.code, undefined, out.message);
});

test('C4: a whitespace storage key is refused on a ticket too (audit C5)', async () => {
  const trip = await seedChain();
  const out = await insertDoc(null, {
    tripId: trip,
    documentType: 'tare_weighbridge_ticket',
    storageKey: '   ',
    weightKg: 9000,
  });
  assertRejected(out, 'storage_key_nonblank');
});

test('C5: weight 0 is still refused by the rule #15 owns (audit C9)', async () => {
  const trip = await seedChain();
  const out = await insertDoc(null, { tripId: trip, documentType: 'tare_weighbridge_ticket', weightKg: 0 });
  assertRejected(out, 'weight_positive');
});

test('C6: a non-weighbridge document carrying weight is still refused (audit C10)', async () => {
  const trip = await seedChain();
  const out = await insertDoc(null, { tripId: trip, documentType: 'consignment_note', weightKg: 500 });
  assertRejected(out, 'weight_on_tickets_only');
});

test('C7: a weighbridge ticket carrying consignment metadata is still refused (audit C11)', async () => {
  const trip = await seedChain();
  const out = await insertDoc(null, {
    tripId: trip,
    documentType: 'tare_weighbridge_ticket',
    weightKg: 9000,
    consignmentNoteNumber: 'CN-9',
    issuingCompany: COMPANY,
    issueDate: ISSUE_DATE,
  });
  assertRejected(out, 'consignment_metadata_only');
});

/* ------------------------------------------------------------------------- */
/* D — recorded_by must be the acting user                                    */
/* ------------------------------------------------------------------------- */

test('D1: a driver filing under another user id is refused with 42501 (audit D-j)', async () => {
  const trip = await seedChain(DRIVER);
  const out = await insertDoc(DRIVER, { tripId: trip, documentType: 'consignment_note', recordedBy: DRIVER_TWO });
  assert.equal(out.code, '42501', `expected 42501, got ${out.code}: ${out.message}`);
});

test('D2: an ops_admin filing under another user id is refused with 42501 (audit D-j)', async () => {
  const trip = await seedChain(DRIVER_TWO);
  const out = await insertDoc(OPS, { tripId: trip, documentType: 'tare_weighbridge_ticket', weightKg: 7000, recordedBy: DRIVER_TWO });
  assert.equal(out.code, '42501', `expected 42501, got ${out.code}: ${out.message}`);
  assert.match(out.message, /recorded_by must be the acting user/);
  assert.equal(out.detail, 'recorded_by_must_be_self');
});

test('D3: an ops_admin filing under its own id is accepted', async () => {
  const trip = await seedChain(DRIVER_TWO);
  const out = await insertDoc(OPS, { tripId: trip, documentType: 'tare_weighbridge_ticket', weightKg: 7000, recordedBy: OPS });
  assert.equal(out.code, undefined, out.message);
});

test('D4: a driver filing on its own trip under its own id is accepted', async () => {
  const trip = await seedChain(DRIVER);
  const out = await insertDoc(DRIVER, { tripId: trip, documentType: 'tare_weighbridge_ticket', weightKg: 7000, recordedBy: DRIVER });
  assert.equal(out.code, undefined, out.message);
});

test('D5: a finance_admin filing under another user id is refused with 42501', async () => {
  const trip = await seedChain(DRIVER_TWO);
  const out = await insertDoc(FINANCE, { tripId: trip, documentType: 'tare_weighbridge_ticket', weightKg: 7000, recordedBy: DRIVER_TWO });
  assert.equal(out.code, '42501', `expected 42501, got ${out.code}: ${out.message}`);
});

test('D6: backend context (auth.uid() IS NULL) still writes the recorder it is given', async () => {
  const trip = await seedChain(DRIVER);
  await db.exec('BEGIN');
  try {
    const out = await insertDocInTx({ tripId: trip, documentType: 'tare_weighbridge_ticket', weightKg: 7000, recordedBy: OPS });
    assert.equal(out.code, undefined, out.message);
    assert.equal(
      await column(`SELECT recorded_by::text FROM public.shipment_documents WHERE id = $1`, [out.id]),
      OPS,
    );
  } finally {
    await db.exec('ROLLBACK');
  }
});

test("D7: a driver cannot insert a shipment document for another driver's trip", async () => {
  const otherTrip = await seedChain(DRIVER_TWO);
  const out = await statementAs(
    DRIVER,
    `INSERT INTO public.shipment_documents
       (trip_id, document_type, storage_key, weight_kg, recorded_by)
     VALUES ($1, 'tare_weighbridge_ticket', 'tare/d7.pdf', 7000, $2)`,
    [otherTrip, DRIVER],
  );
  assert.equal(out.code, '42501', `expected 42501, got ${out.code}: ${out.message}`);
  assert.match(out.message, /row-level security/);
});

/* ------------------------------------------------------------------------- */
/* E — the departure gate still works with a complete note                    */
/* ------------------------------------------------------------------------- */

test('E1: a complete note still lets the driver move the trip to en_route', async () => {
  const trip = await seedChain(DRIVER);
  await db.exec('BEGIN');
  try {
    const note = await insertDocInTx({ tripId: trip, documentType: 'consignment_note' });
    assert.equal(note.code, undefined, note.message);
    await db.query(`SELECT set_config('app.current_user_id', $1, true)`, [DRIVER]);
    await db.exec(`SET LOCAL ROLE ${TEST_ROLE}`);
    await db.query(`UPDATE public.trips SET trip_status = 'en_route' WHERE id = $1`, [trip]);
    assert.equal(
      await column(`SELECT trip_status::text FROM public.trips WHERE id = $1`, [trip]),
      'en_route',
    );
    assert.notEqual(
      await column(`SELECT en_route_at::text FROM public.trips WHERE id = $1`, [trip]),
      '',
    );
  } finally {
    await db.exec('ROLLBACK');
    await db.exec('RESET ROLE');
  }
});

test('E2: without a note the departure is still refused with 23514', async () => {
  const trip = await seedChain(DRIVER);
  const moved = await statementAs(
    DRIVER,
    `UPDATE public.trips SET trip_status = 'en_route' WHERE id = $1`,
    [trip],
  );
  assert.equal(moved.code, '23514', `expected 23514, got ${moved.code}: ${moved.message}`);
  assert.match(moved.message, /consignment_note_required_before_departure/);
});
