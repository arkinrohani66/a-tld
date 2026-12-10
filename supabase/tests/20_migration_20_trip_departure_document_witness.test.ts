import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import type { PGlite } from '@electric-sql/pglite';
import { KycStatus, OfferStatus, UserRole, VehicleStatus } from '@tld/contracts';
import {
  applyMigrations,
  applySqlFixture,
  createDatabase,
  listMigrations,
  queryRows,
} from './helpers/pglite.js';

/**
 * Migration #20: document witness, weigh-ticket ordering, tare-gated departure.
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
 * This suite names its twenty migrations explicitly instead of applying
 * "everything on disk".
 */

const MIGRATION_19 = '20261209120000_offer_amount_positive.sql';
const MIGRATION_20 = '20261209150000_trip_departure_document_witness.sql';

/** Migration #19 must stay byte-identical: #20 is the only new file. */
const FROZEN_19_SHA256 = 'b1d30608863bf66c7d002e0b6ffc094d1b15f97c137403518559782377ff6621';

const TEST_ROLE = 'tld_test_user';
const MIGRATIONS_DIR = new URL('../migrations/', import.meta.url);

const DRIVER = '55555555-5555-4555-8555-555555555551';
const DRIVER_TWO = '55555555-5555-4555-8555-555555555552';
const SHIPPER = '55555555-5555-4555-8555-555555555553';
const OPS = '55555555-5555-4555-8555-555555555554';

const SHIPPED_SHA = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08';
const OTHER_SHA = 'b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9';
const SHA_UPPER = '9F86D081884C7D659A2FEAA0C55AD015A3BF4F1B2B0B822CD15D6C15B0F00A08';
const PDF = 'application/pdf';
const JPEG = 'image/jpeg';

const CONSIGNMENT = {
  consignmentNoteNumber: 'CN-20',
  issuingCompany: 'Test Freight Co',
  issueDate: '2026-12-01',
};

let db: PGlite;
let plateSerial = 0;
let runSavepoints = 0;
let txDepth = 0;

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
  const opened = txDepth === 0;
  if (opened) await db.exec('BEGIN');
  await db.exec(`SAVEPOINT ${savepoint}`);
  try {
    const result = await db.query(sql, params);
    count = result.affectedRows ?? 0;
  } catch (caught) {
    const pgError = caught as { code?: string; message?: string };
    error = { code: pgError.code, message: pgError.message };
    await db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
    await db.exec(`RELEASE SAVEPOINT ${savepoint}`);
    if (opened) await db.exec('ROLLBACK');
    return { affected: count, error };
  }
  await db.exec(`RELEASE SAVEPOINT ${savepoint}`);
  if (opened) await db.exec('COMMIT');
  return { affected: count, error };
}

type DocumentType =
  | 'tare_weighbridge_ticket'
  | 'laden_weighbridge_ticket'
  | 'loading_photo'
  | 'consignment_note'
  | 'delivery_photo'
  | 'receiver_confirmation';

interface DocSeed {
  tripId: string;
  documentType: DocumentType;
  storageKey?: string;
  weightKg?: number | null;
  consignmentNoteNumber?: string | null;
  issuingCompany?: string | null;
  issueDate?: string | null;
  recordedBy?: string;
  contentSha256?: string | null;
  mimeType?: string | null;
  recordedAt?: string | null;
}

function isConsignmentNote(seed: DocSeed): boolean {
  return seed.documentType === 'consignment_note';
}

function docParams(seed: DocSeed): unknown[] {
  return [
    seed.tripId,
    seed.documentType,
    seed.storageKey ?? `docs/${seed.documentType}-${Math.random().toString(36).slice(2)}.pdf`,
    seed.weightKg ?? null,
    seed.consignmentNoteNumber ?? (isConsignmentNote(seed) ? CONSIGNMENT.consignmentNoteNumber : null),
    seed.issuingCompany ?? (isConsignmentNote(seed) ? CONSIGNMENT.issuingCompany : null),
    seed.issueDate ?? (isConsignmentNote(seed) ? CONSIGNMENT.issueDate : null),
    seed.recordedBy ?? DRIVER,
    'contentSha256' in seed ? seed.contentSha256 : SHIPPED_SHA,
    'mimeType' in seed ? seed.mimeType : PDF,
    seed.recordedAt ?? null,
  ];
}

/** Records a document in backend context and fails loudly if the rule refuses it. */
async function insertDoc(seed: DocSeed): Promise<string> {
  const outcome = await run(
    `INSERT INTO public.shipment_documents
       (trip_id, document_type, storage_key, weight_kg, consignment_note_number,
        issuing_company, issue_date, recorded_by, content_sha256, mime_type, recorded_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, COALESCE($11::timestamptz, now()))
     RETURNING id`,
    docParams(seed),
  );
  assert.equal(outcome.error.code, undefined, outcome.error.message);
  const rows = await queryRows<{ id: string }>(
    db,
    `SELECT id FROM public.shipment_documents WHERE trip_id = $1 ORDER BY recorded_at DESC LIMIT 1`,
    [seed.tripId],
  );
  return rows[0]?.id ?? '';
}

/** Attempts a document insert and returns the outcome instead of throwing. */
function tryDoc(seed: DocSeed): Promise<QueryOutcome> {
  return run(
    `INSERT INTO public.shipment_documents
       (trip_id, document_type, storage_key, weight_kg, consignment_note_number,
        issuing_company, issue_date, recorded_by, content_sha256, mime_type, recorded_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, COALESCE($11::timestamptz, now()))`,
    docParams(seed),
  );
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

async function insertVehicle(owner: string = DRIVER): Promise<string> {
  plateSerial += 1;
  const plate = `22ع${String(plateSerial).padStart(5, '0')}`;
  const rows = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.vehicles
       (owner_id, vehicle_type, vehicle_status, plate_text, plate_normalized,
        plate_type, plate_background_color, vehicle_documents_verified,
        capacity_kg, body_type_code, freight_matching_enabled, reviewed_by, reviewed_at)
     VALUES ($1, 'truck_10w', $2, $3, $4, 'public', 'yellow', true, 25000, 'flatbed', true, $5, now())
     RETURNING id`,
    [owner, VehicleStatus.APPROVED, plate, plate.toUpperCase(), OPS],
  );
  const id = rows[0]?.id;
  assert.ok(id, 'seed vehicle insert must return an id');
  return id;
}

async function insertLoad(): Promise<string> {
  const rows = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.loads
       (shipper_id, load_status, cargo_title, pickup_province, pickup_city,
        delivery_province, delivery_city, weight_kg, amount_irr, posted_at)
     VALUES ($1, 'posted', 'seed cargo', 'tehran', 'tehran', 'tabriz', 'tabriz',
             20000, 1000000, now())
     RETURNING id`,
    [SHIPPER],
  );
  const id = rows[0]?.id;
  assert.ok(id, 'seed load insert must return an id');
  return id;
}

async function insertAcceptedOffer(loadId: string, vehicleId: string, driverId: string): Promise<string> {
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

async function seedTrip(): Promise<string> {
  const load = await insertLoad();
  const vehicle = await insertVehicle();
  const offer = await insertAcceptedOffer(load, vehicle, DRIVER);
  return insertTrip(offer, load, DRIVER);
}

function depart(tripId: string): Promise<QueryOutcome> {
  return run(`UPDATE public.trips SET trip_status = 'en_route' WHERE id = $1`, [tripId]);
}

before(async () => {
  db = await createDatabase();
  await applySqlFixture(db, 'auth-stub.sql');
  const available = listMigrations();
  const expected = available.slice(0, available.indexOf(MIGRATION_20) + 1);
  const applied = await applyMigrations(db, { through: MIGRATION_20 });
  assert.deepEqual(applied, expected, 'the suite database must apply Migrations #1 to #20 in order');
  console.log('engine: local in-process PGlite/WASM — auth schema is a stub, not real Supabase auth');
  console.log('version:', await column('SELECT version() AS v'));

  await insertUser(DRIVER, '09130000001', UserRole.DRIVER);
  await insertUser(DRIVER_TWO, '09130000002', UserRole.DRIVER);
  await insertUser(SHIPPER, '09130000003', UserRole.INDIVIDUAL_SHIPPER);
  await insertUser(OPS, '09130000004', UserRole.OPS_ADMIN);
  await insertApprovedKyc(DRIVER);
  await insertApprovedKyc(DRIVER_TWO);

  await db.exec(`GRANT USAGE ON SCHEMA public TO ${TEST_ROLE};
    GRANT SELECT, INSERT, UPDATE ON public.loads TO ${TEST_ROLE};
    GRANT SELECT, INSERT, UPDATE ON public.offers TO ${TEST_ROLE};
    GRANT SELECT, UPDATE ON public.trips TO ${TEST_ROLE};
    GRANT SELECT, INSERT ON public.shipment_documents TO ${TEST_ROLE};
    GRANT SELECT ON public.escrows, public.ledger_entries, public.ledger_transactions TO ${TEST_ROLE};
    GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO ${TEST_ROLE};`);
});

after(async () => {
  await db.close();
});

/* ------------------------------------------------------------------------- */
/* Group A: structure and the untouched surfaces of Migrations #1-#19         */
/* ------------------------------------------------------------------------- */

test('A1: #20 is the twentieth file, #1-#19 are untouched and #19 still hashes to its pinned digest', async () => {
  const available = listMigrations();
  assert.ok(available.length >= 20, 'at least the twenty migrations of this phase exist');
  assert.equal(available[19], MIGRATION_20, 'Migration #20 stays at index 19');
  assert.equal(available[18], MIGRATION_19, 'Migration #19 stays at index 18');
  assert.equal(sha256OfMigration(MIGRATION_19), FROZEN_19_SHA256, 'Migration #19 is byte-identical');
  assert.equal(sha256OfMigration(MIGRATION_20).length, 64, 'Migration #20 is readable');
});

test('A2: shipment_documents gained exactly the two witness columns at the end', async () => {
  const columns = await column(
    `SELECT string_agg(column_name, ',' ORDER BY ordinal_position)
       FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'shipment_documents'`,
  );
  assert.equal(
    columns,
    'id,trip_id,document_type,storage_key,consignment_note_number,issuing_company,issue_date,weight_kg,recorded_by,recorded_at,content_sha256,mime_type',
    'the ten #15 columns keep their order and the witness columns follow them',
  );
  assert.equal(
    await column(
      `SELECT is_nullable FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'shipment_documents' AND column_name = 'content_sha256'`,
    ),
    'YES',
    'the column is nullable so historical rows and re-application stay valid',
  );
});

test('A3: the two format constraints exist by name with the documented rules', async () => {
  const sha = await column(
    `SELECT pg_get_constraintdef(oid) FROM pg_constraint
      WHERE conrelid = 'public.shipment_documents'::regclass
        AND conname = 'shipment_documents_content_sha256_format'`,
  );
  assert.match(sha, /\^\[0-9a-f\]\{64\}\$/, 'the digest must be 64 lower-case hex characters');
  const mime = await column(
    `SELECT pg_get_constraintdef(oid) FROM pg_constraint
      WHERE conrelid = 'public.shipment_documents'::regclass
        AND conname = 'shipment_documents_mime_type_format'`,
  );
  assert.match(mime, /btrim/, 'surrounding whitespace is refused rather than trimmed silently');
  assert.doesNotMatch(
    mime,
    /~/,
    'membership, not a pattern: a shape-only regex admitted image/heic and friends',
  );
  for (const allowed of ['image/jpeg', 'image/png', 'image/webp', 'application/pdf']) {
    assert.ok(mime.includes(`'${allowed}'`), `${allowed} is one of the four allowed members`);
  }
});

test('A4: the witness guard runs before every insert without definer rights', async () => {
  const trigger = await queryRows<Record<string, unknown>>(
    db,
    `SELECT pg_get_triggerdef(t.oid) AS def
       FROM pg_trigger t
      WHERE t.tgrelid = 'public.shipment_documents'::regclass
        AND t.tgname = 'tld_shipment_docs_guard_content'`,
  );
  assert.equal(trigger.length, 1, 'exactly one witness trigger');
  assert.match(String(trigger[0]?.['def']), /BEFORE INSERT ON public\.shipment_documents/);
  const fn = await queryRows<Record<string, unknown>>(
    db,
    `SELECT p.prosecdef AS secdef, array_to_string(p.proconfig, ',') AS config
       FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
        AND p.proname = 'tld_shipment_docs_guard_content'`,
  );
  assert.equal(fn[0]?.['secdef'], false, 'invoker rights: no new SECURITY DEFINER function, and the witness guard reads no other row');
  assert.match(String(fn[0]?.['config']), /search_path=public/);
});

test('A5: the trip policies and table grants are exactly what #15-#18 shipped', async () => {
  assert.equal(
    await column(`SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'trips'`),
    '6',
    'no policy was added or removed',
  );
  assert.equal(
    await column(
      `SELECT count(*) FROM pg_policies
        WHERE schemaname = 'public' AND tablename = 'trips'
          AND policyname IN ('trips_update_shipper_load', 'trips_update_staff')`,
    ),
    '2',
    'the founder ruling keeps both update policies in place',
  );
  assert.equal(
    await column(`SELECT has_table_privilege('authenticated', 'public.trips', 'UPDATE')`),
    'true',
    'trips UPDATE grant survives',
  );
  assert.equal(
    await column(`SELECT has_table_privilege('authenticated', 'public.shipment_documents', 'INSERT')`),
    'true',
    'direct document INSERT is still granted; presence is enforced by the trigger, not by a revoke',
  );
});

/* ------------------------------------------------------------------------- */
/* Group B: witness                                                           */
/* ------------------------------------------------------------------------- */

test('B1: a new document without content_sha256 is refused with a named reason', async () => {
  const trip = await seedTrip();
  const outcome = await tryDoc({ tripId: trip, documentType: 'loading_photo', contentSha256: null });
  assert.equal(outcome.error.code, '23514');
  assert.match(outcome.error.message ?? '', /document_witness_content_sha256_required/);
});

test('B2: a new document without mime_type is refused with a named reason', async () => {
  const trip = await seedTrip();
  const outcome = await tryDoc({ tripId: trip, documentType: 'loading_photo', mimeType: null });
  assert.equal(outcome.error.code, '23514');
  assert.match(outcome.error.message ?? '', /document_witness_mime_type_required/);
});

test('B3: a digest that is not 64 lower-case hex characters is refused', async () => {
  const trip = await seedTrip();
  for (const bad of [SHA_UPPER, 'a'.repeat(63), 'g'.repeat(64), '']) {
    const outcome = await tryDoc({ tripId: trip, documentType: 'consignment_note', contentSha256: bad });
    assert.equal(outcome.error.code, '23514', `digest ${JSON.stringify(bad)} must be refused`);
    assert.match(outcome.error.message ?? '', /shipment_documents_content_sha256_format/);
  }
});

test('B4: a media type that is not type/subtype is refused', async () => {
  const trip = await seedTrip();
  for (const bad of ['PDF', 'application/', '/pdf', 'application/pdf; q=1']) {
    const outcome = await tryDoc({ tripId: trip, documentType: 'consignment_note', mimeType: bad });
    assert.equal(outcome.error.code, '23514', `mime ${JSON.stringify(bad)} must be refused`);
  }
});

test('B5: a valid witness is stored exactly as supplied', async () => {
  const trip = await seedTrip();
  const outcome = await tryDoc({
    tripId: trip,
    documentType: 'receiver_confirmation',
    contentSha256: OTHER_SHA,
    mimeType: JPEG,
    storageKey: 'docs/loading-1.jpg',
  });
  assert.equal(outcome.error.code, undefined, outcome.error.message);
  const stored = await queryRows<Record<string, unknown>>(
    db,
    `SELECT content_sha256, mime_type, storage_key FROM public.shipment_documents
      WHERE trip_id = $1 AND document_type = 'receiver_confirmation'`,
    [trip],
  );
  assert.equal(stored[0]?.['content_sha256'], OTHER_SHA);
  assert.equal(stored[0]?.['mime_type'], JPEG);
  assert.equal(stored[0]?.['storage_key'], 'docs/loading-1.jpg');
});

test('B6: the rule holds on the client path too, not only in backend context', async () => {
  const trip = await seedTrip();
  await inTransaction(async () => {
    await actAs(DRIVER, async () => {
      const without = await run(
        `INSERT INTO public.shipment_documents (trip_id, document_type, storage_key, recorded_by)
         VALUES ($1, 'consignment_note', 'docs/x.pdf', $2)`,
        [trip, DRIVER],
      );
      assert.equal(without.error.code, '23514');
      assert.match(without.error.message ?? '', /document_witness_content_sha256_required/);

      const withWitness = await run(
        `INSERT INTO public.shipment_documents
           (trip_id, document_type, storage_key, consignment_note_number, issuing_company, issue_date,
            recorded_by, content_sha256, mime_type)
         VALUES ($1, 'consignment_note', 'docs/x.pdf', 'CN-B6', $2, '2026-12-01', $3, $4, $5)`,
        [trip, 'Test Freight Co', DRIVER, SHIPPED_SHA, PDF],
      );
      assert.equal(withWitness.error.code, undefined, withWitness.error.message);
    });
  });
});

test('B7: image/heic and every other unlisted media type are refused by exact membership', async () => {
  const bad = [
    'image/heic',
    'image/gif',
    'image/svg+xml',
    'application/octet-stream',
    'image/jpg',
    'IMAGE/JPEG',
    'image/png; charset=binary',
    'application/pdf2',
  ];
  for (const mime of bad) {
    const trip = await seedTrip();
    const outcome = await tryDoc({ tripId: trip, documentType: 'receiver_confirmation', mimeType: mime });
    assert.equal(outcome.error.code, '23514', `mime ${JSON.stringify(mime)} must be refused`);
    assert.match(
      outcome.error.message ?? '',
      /shipment_documents_mime_type_format/,
      `mime ${JSON.stringify(mime)} must fail the named constraint, not a trigger`,
    );
  }
});

test('B8: the four listed media types are accepted and stored verbatim', async () => {
  for (const mime of ['image/jpeg', 'image/png', 'image/webp', 'application/pdf']) {
    const trip = await seedTrip();
    const outcome = await tryDoc({ tripId: trip, documentType: 'receiver_confirmation', mimeType: mime });
    assert.equal(outcome.error.code, undefined, `mime ${mime}: ${outcome.error.message}`);
    const stored = await queryRows<Record<string, unknown>>(
      db,
      `SELECT mime_type FROM public.shipment_documents
        WHERE trip_id = $1 AND document_type = 'receiver_confirmation'`,
      [trip],
    );
    assert.equal(stored[0]?.['mime_type'], mime, `${mime} is stored exactly as supplied`);
  }
});

/* ------------------------------------------------------------------------- */
/* Group C: weigh-ticket order and the laden > tare relation                  */
/* ------------------------------------------------------------------------- */

test('C1: a laden ticket without any tare ticket is refused', async () => {
  const trip = await seedTrip();
  const outcome = await tryDoc({ tripId: trip, documentType: 'laden_weighbridge_ticket', weightKg: 20000 });
  assert.equal(outcome.error.code, '23514');
  assert.match(outcome.error.message ?? '', /tare_ticket_required_before_laden_ticket/);
});

test('C2: a laden ticket lighter than the tare is refused', async () => {
  const trip = await seedTrip();
  await insertDoc({ tripId: trip, documentType: 'tare_weighbridge_ticket', weightKg: 12000 });
  const outcome = await tryDoc({ tripId: trip, documentType: 'laden_weighbridge_ticket', weightKg: 8000 });
  assert.equal(outcome.error.code, '23514');
  assert.match(outcome.error.message ?? '', /laden_weight_must_exceed_tare_weight/);
});

test('C3: a laden weight equal to the tare is refused, not accepted', async () => {
  const trip = await seedTrip();
  await insertDoc({ tripId: trip, documentType: 'tare_weighbridge_ticket', weightKg: 12000 });
  const outcome = await tryDoc({ tripId: trip, documentType: 'laden_weighbridge_ticket', weightKg: 12000 });
  assert.equal(outcome.error.code, '23514');
  assert.match(outcome.error.message ?? '', /laden_weight_must_exceed_tare_weight/);
});

test('C4: a laden ticket heavier than the tare is accepted', async () => {
  const trip = await seedTrip();
  await insertDoc({ tripId: trip, documentType: 'tare_weighbridge_ticket', weightKg: 12000 });
  const outcome = await tryDoc({ tripId: trip, documentType: 'laden_weighbridge_ticket', weightKg: 12500 });
  assert.equal(outcome.error.code, undefined, outcome.error.message);
});

test('C5: the newest tare ticket is the operative one', async () => {
  const trip = await seedTrip();
  await insertDoc({
    tripId: trip,
    documentType: 'tare_weighbridge_ticket',
    weightKg: 8000,
    recordedAt: '2026-12-01T00:00:00Z',
  });
  await insertDoc({
    tripId: trip,
    documentType: 'tare_weighbridge_ticket',
    weightKg: 12000,
    recordedAt: '2026-12-02T00:00:00Z',
  });

  const under = await tryDoc({
    tripId: trip,
    documentType: 'laden_weighbridge_ticket',
    weightKg: 10000,
    recordedAt: '2026-12-03T00:00:00Z',
  });
  assert.equal(under.error.code, '23514', 'the corrected 12000 tare governs');
  assert.match(under.error.message ?? '', /laden_weight_must_exceed_tare_weight/);

  const over = await tryDoc({
    tripId: trip,
    documentType: 'laden_weighbridge_ticket',
    weightKg: 13000,
    recordedAt: '2026-12-04T00:00:00Z',
  });
  assert.equal(over.error.code, undefined, over.error.message);
});

test('C6: the #15 rule that a loading photo needs a tare ticket still holds', async () => {
  const trip = await seedTrip();
  const outcome = await tryDoc({ tripId: trip, documentType: 'loading_photo' });
  assert.equal(outcome.error.code, '23514');
  assert.match(outcome.error.message ?? '', /tare_ticket_required_before_loading_photo/);
});

/* ------------------------------------------------------------------------- */
/* Group D: departure requires the tare ticket as well as the note            */
/* ------------------------------------------------------------------------- */

test('D1: a driver with the consignment note but no tare ticket cannot depart', async () => {
  const trip = await seedTrip();
  await insertDoc({ tripId: trip, documentType: 'consignment_note' });
  await inTransaction(async () => {
    await actAs(DRIVER, async () => {
      const denied = await depart(trip);
      assert.equal(denied.error.code, '23514');
      assert.match(denied.error.message ?? '', /tare_ticket_required_before_departure/);
    });
  });
});

test('D2: with neither document the consignment message keeps its precedence', async () => {
  const trip = await seedTrip();
  const denied = await depart(trip);
  assert.equal(denied.error.code, '23514');
  assert.match(denied.error.message ?? '', /consignment_note_required_before_departure/);
});

test('D3: note and tare together let the trip depart, and the server stamps the time', async () => {
  const trip = await seedTrip();
  await insertDoc({ tripId: trip, documentType: 'consignment_note' });
  await insertDoc({ tripId: trip, documentType: 'tare_weighbridge_ticket', weightKg: 9000 });
  await inTransaction(async () => {
    await actAs(DRIVER, async () => {
      const ok = await depart(trip);
      assert.equal(ok.error.code, undefined, ok.error.message);
      assert.equal(
        await column(`SELECT trip_status::text FROM public.trips WHERE id = $1`, [trip]),
        'en_route',
      );
      assert.equal(
        await column(`SELECT en_route_at IS NOT NULL FROM public.trips WHERE id = $1`, [trip]),
        'true',
      );
    });
  });
});

test('D4: the backend path (auth.uid() IS NULL) is gated as well', async () => {
  const trip = await seedTrip();
  await insertDoc({ tripId: trip, documentType: 'consignment_note' });
  const denied = await depart(trip);
  assert.equal(denied.error.code, '23514');
  assert.match(denied.error.message ?? '', /tare_ticket_required_before_departure/);
  assert.equal(
    await column(`SELECT trip_status::text FROM public.trips WHERE id = $1`, [trip]),
    'scheduled',
  );
});

/* ------------------------------------------------------------------------- */
/* Group E: the append-only and no-money guarantees of the earlier migrations */
/* ------------------------------------------------------------------------- */

test('E1: a document is still immutable once recorded', async () => {
  const trip = await seedTrip();
  await insertDoc({ tripId: trip, documentType: 'consignment_note' });
  const upd = await run(
    `UPDATE public.shipment_documents SET content_sha256 = $1 WHERE trip_id = $2`,
    [OTHER_SHA, trip],
  );
  assert.equal(upd.error.code, 'P0004');
  assert.match(upd.error.message ?? '', /shipment_document_immutable/);
});

test('E2: recording documents moves no money and does not fill the trip weight columns', async () => {
  const trip = await seedTrip();
  await insertDoc({ tripId: trip, documentType: 'tare_weighbridge_ticket', weightKg: 9000 });
  await insertDoc({ tripId: trip, documentType: 'laden_weighbridge_ticket', weightKg: 18000 });
  assert.equal(
    await column(
      `SELECT count(*) FROM public.ledger_entries e
         JOIN public.ledger_transactions t ON t.id = e.transaction_id`,
    ),
    '0',
    'no ledger row exists',
  );
  assert.equal(await column(`SELECT count(*) FROM public.escrows`), '0', 'no escrow row exists');
  assert.equal(
    await column(`SELECT tare_weight_kg IS NULL AND laden_weight_kg IS NULL FROM public.trips WHERE id = $1`, [trip]),
    'true',
    'the denormalised trip columns stay NULL: documents are the source of truth',
  );
});
