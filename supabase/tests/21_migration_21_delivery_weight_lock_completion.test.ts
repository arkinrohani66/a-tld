import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import type { PGlite } from '@electric-sql/pglite';
import { DEFAULT_FEE_CONFIG, TripStatus, UserRole, KycStatus, OfferStatus, VehicleStatus } from '@tld/contracts';
import {
  applyMigrations,
  applySqlFixture,
  createDatabase,
  listMigrations,
  queryRows,
} from './helpers/pglite.js';

/**
 * Migration #21: platform rates, weighbridge weight lock, backend completion.
 *
 * engine: local in-process PGlite/WASM — auth schema is a stub, not real Supabase auth.
 * Every behavioural case runs BEGIN ... ROLLBACK, seeds in owner context before
 * SET LOCAL ROLE, and uses transaction-local set_config. A raise aborts the
 * transaction, so a case that needs another statement after an expected error
 * rolls back to a SAVEPOINT first (see run()).
 *
 * Every behavioural result below is a PGlite/WASM approximation with the stub
 * auth schema; it is not real Supabase JWT-backed RLS.
 */

const MIGRATION_20 = '20261209150000_trip_departure_document_witness.sql';
const MIGRATION_21 = '20261210120000_delivery_weight_lock_completion.sql';

/** Migrations #1-#20 must stay byte-identical; #21 is the only new file. */
const FROZEN_1_TO_20_SHA256 = 'eaf8093e496d1f18bad4fc5030a49ad31f34195337c2b00244ab261efff0c39f';
const FROZEN_20_SHA256 = 'd2f0b20a5eb52c13b87140bf21353fa1f9da98c72edc10fe835dd33b972f35c0';

const TEST_ROLE = 'tld_test_user';
const MIGRATIONS_DIR = new URL('../migrations/', import.meta.url);

const DRIVER = '77777777-7777-4777-8777-777777777771';
const DRIVER_TWO = '77777777-7777-4777-8777-777777777772';
const SHIPPER = '77777777-7777-4777-8777-777777777773';
const OPS = '77777777-7777-4777-8777-777777777774';
const ARBITRATOR = '77777777-7777-4777-8777-777777777775';

const DECLARED_KG = 20000;
const TARE_KG = 15000;
const WITHIN_KG = 35000;
const ABOVE_KG = 37000;

const CONTENT_SHA = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08';
const WEIGHT_MESSAGE = 'weight columns are derived from weighbridge tickets and cannot be written directly';
const DENIED_MESSAGE = 'trip writes are not allowed for this role';

let db: PGlite;
let plateSerial = 0;
let runSavepoints = 0;
let txDepth = 0;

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
  const plate = `33ع${String(plateSerial).padStart(5, '0')}`;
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

async function insertLoad(declaredKg: number | null = DECLARED_KG): Promise<string> {
  const rows = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.loads
       (shipper_id, load_status, cargo_title, pickup_province, pickup_city,
        delivery_province, delivery_city, weight_kg, amount_irr, posted_at)
     VALUES ($1, 'posted', 'seed cargo', 'tehran', 'tehran', 'tabriz', 'tabriz',
             $2, 1000000, now())
     RETURNING id`,
    [SHIPPER, declaredKg],
  );
  const id = rows[0]?.id;
  assert.ok(id, 'seed load insert must return an id');
  return id;
}

async function seedTrip(declaredKg: number | null = DECLARED_KG): Promise<{ trip: string; load: string }> {
  const load = await insertLoad(declaredKg);
  const vehicle = await insertVehicle();
  const offers = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.offers (load_id, driver_id, vehicle_id, offer_status, amount_irr, accepted_at)
     VALUES ($1, $2, $3, $4, '1000', now()) RETURNING id`,
    [load, DRIVER, vehicle, OfferStatus.ACCEPTED],
  );
  const offer = offers[0]?.id;
  assert.ok(offer, 'seed offer insert must return an id');
  const trips = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.trips (offer_id, load_id, driver_id) VALUES ($1, $2, $3) RETURNING id`,
    [offer, load, DRIVER],
  );
  const trip = trips[0]?.id;
  assert.ok(trip, 'seed trip insert must return an id');
  return { trip, load };
}

async function depart(tripId: string): Promise<void> {
  await document(tripId, 'consignment_note');
  await document(tripId, 'tare_weighbridge_ticket', TARE_KG);
  const out = await run(`UPDATE public.trips SET trip_status = 'en_route' WHERE id = $1`, [tripId]);
  assert.equal(out.error.code, undefined, `${out.error.message ?? ''} (departure needs the consignment note of #15)`);
  assert.equal(out.affected, 1, 'the seeded trip must leave the yard');
}

let docSerial = 0;

async function document(
  tripId: string,
  type: 'tare_weighbridge_ticket' | 'laden_weighbridge_ticket' | 'delivery_photo' | 'consignment_note',
  weightKg: number | null = null,
  recordedAt: string | null = null,
): Promise<string> {
  docSerial += 1;
  const rows = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.shipment_documents
       (trip_id, document_type, storage_key, weight_kg, recorded_by, recorded_at,
        content_sha256, mime_type, consignment_note_number, issuing_company, issue_date)
     VALUES ($1, $2, $3, $4, $5, coalesce($6::timestamptz, now()), $7, 'image/jpeg', $8, $9, $10)
     RETURNING id`,
    [
      tripId,
      type,
      `docs/${type}-${docSerial}.jpg`,
      weightKg,
      DRIVER,
      recordedAt,
      CONTENT_SHA,
      type === 'consignment_note' ? `CN-${docSerial}` : null,
      type === 'consignment_note' ? 'seed carrier' : null,
      type === 'consignment_note' ? '2026-12-01' : null,
    ],
  );
  const id = rows[0]?.id;
  assert.ok(id, 'document insert must return an id');
  return id;
}

async function confirmation(
  tripId: string,
  decision: 'accepted' | 'rejected',
  confirmedAt: string | null = null,
): Promise<void> {
  await db.query(
    `INSERT INTO public.electronic_confirmations
       (trip_id, confirmation_type, decision, confirmed_by, challenge_id,
        content_hash, document_hashes, confirmed_at)
     VALUES ($1, 'delivery_confirmation', $2, $3, gen_random_uuid(), $4, '{}',
             coalesce($5::timestamptz, now()))`,
    [tripId, decision, SHIPPER, CONTENT_SHA, confirmedAt],
  );
}

/** Everything the completion gate needs, with the given confirmation decision. */
async function seedDeliverable(
  decision: 'accepted' | 'rejected',
  declaredKg: number | null = DECLARED_KG,
  ladenKg = WITHIN_KG,
): Promise<{ trip: string; load: string }> {
  const seeded = await seedTrip(declaredKg);
  await depart(seeded.trip);
  await document(seeded.trip, 'tare_weighbridge_ticket', TARE_KG);
  await document(seeded.trip, 'laden_weighbridge_ticket', ladenKg);
  await document(seeded.trip, 'delivery_photo');
  await confirmation(seeded.trip, decision);
  return seeded;
}

function complete(tripId: string): Promise<QueryOutcome> {
  return run(`SELECT public.tld_trip_complete($1) AS trip`, [tripId]);
}

/**
 * A trip whose escrow already exists, created the only way a client can create
 * one: public.tld_accept_offer() called by the load's shipper. escrows has SELECT
 * policies only, so a direct INSERT would be refused by RLS; this is the fixture
 * path the brief asks for.
 */
async function seedEscrowed(declaredKg: number | null = DECLARED_KG): Promise<{ trip: string; escrow: string }> {
  await insertApprovedKyc(SHIPPER);
  const load = await insertLoad(declaredKg);
  const vehicle = await insertVehicle();
  const offers = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.offers (load_id, driver_id, vehicle_id, offer_status, amount_irr)
     VALUES ($1, $2, $3, 'pending', 5000000) RETURNING id`,
    [load, DRIVER, vehicle],
  );
  const offer = offers[0]?.id;
  assert.ok(offer, 'seed offer insert must return an id');

  let acceptError = '';
  await actAs(SHIPPER, async () => {
    const out = await run(`SELECT public.tld_accept_offer($1)`, [offer]);
    acceptError = out.error.message ?? '';
  });
  assert.equal(acceptError, '', 'the acceptance must succeed');
  // actAs leaves the user GUC set for the rest of the transaction; the fixture
  // continues in backend context, as the other cases do.
  await db.query(`SELECT set_config('app.current_user_id', '', true)`);
  const trip = await column('SELECT id FROM public.trips WHERE load_id = $1', [load]);
  const escrow = await column('SELECT id FROM public.escrows WHERE load_id = $1', [load]);
  assert.ok(trip !== '' && escrow !== '', 'the acceptance creates the trip and its pending escrow');
  return { trip, escrow };
}

function escrowStatus(tripId: string): Promise<string> {
  return column('SELECT escrow_status FROM public.escrows WHERE trip_id = $1', [tripId]);
}

before(async () => {
  db = await createDatabase();
  await applySqlFixture(db, 'auth-stub.sql');
  const available = listMigrations();
  const applied = await applyMigrations(db, { through: MIGRATION_21 });
  assert.deepEqual(
    applied,
    available.slice(0, available.indexOf(MIGRATION_21) + 1),
    'the suite database must apply Migrations #1 to #21 in order',
  );
  console.log('engine: local in-process PGlite/WASM — auth schema is a stub, not real Supabase auth');

  await insertUser(DRIVER, '09170000001', UserRole.DRIVER);
  await insertUser(DRIVER_TWO, '09170000002', UserRole.DRIVER);
  await insertUser(SHIPPER, '09170000003', UserRole.INDIVIDUAL_SHIPPER);
  await insertUser(OPS, '09170000004', UserRole.OPS_ADMIN);
  await insertUser(ARBITRATOR, '09170000005', UserRole.DISPUTE_ARBITRATOR);
  await insertApprovedKyc(DRIVER);
  await insertApprovedKyc(DRIVER_TWO);

  await db.exec(`GRANT USAGE ON SCHEMA public TO ${TEST_ROLE};
    GRANT SELECT, INSERT, UPDATE ON public.loads TO ${TEST_ROLE};
    GRANT SELECT, INSERT, UPDATE ON public.offers TO ${TEST_ROLE};
    GRANT SELECT, UPDATE ON public.trips TO ${TEST_ROLE};
    GRANT SELECT, INSERT ON public.shipment_documents TO ${TEST_ROLE};
    GRANT SELECT, INSERT ON public.electronic_confirmations TO ${TEST_ROLE};
    GRANT SELECT, INSERT ON public.arbitration_rulings TO ${TEST_ROLE};
    GRANT SELECT, UPDATE ON public.platform_config TO ${TEST_ROLE};
    GRANT SELECT ON public.escrows, public.ledger_entries, public.ledger_transactions TO ${TEST_ROLE};
    GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO ${TEST_ROLE};`);
});

after(async () => {
  await db.close();
});

/* Group A: structure */

test('A1: #21 is the twenty-first file and #1-#20 are byte-identical', async () => {
  const available = listMigrations();
  assert.ok(available.length >= 21, 'at least twenty-one migrations exist');
  assert.equal(available[20], MIGRATION_21, 'Migration #21 sits at index 20');
  assert.equal(available[19], MIGRATION_20, 'Migration #20 stays at index 19');
  assert.equal(sha256OfMigration(MIGRATION_20), FROZEN_20_SHA256, 'Migration #20 is byte-identical');

  const frozen = createHash('sha256');
  for (const name of available.slice(0, 20)) frozen.update(readFileSync(new URL(name, MIGRATIONS_DIR)));
  assert.equal(frozen.digest('hex'), FROZEN_1_TO_20_SHA256, 'Migrations #1-#20 are byte-identical');
});

test('A2: platform_config exists with the documented columns and bounds', async () => {
  assert.equal(
    await column(`SELECT string_agg(column_name, ',' ORDER BY ordinal_position)
                    FROM information_schema.columns
                   WHERE table_schema = 'public' AND table_name = 'platform_config'`),
    'id,weight_discrepancy_threshold_bps,platform_fee_bps,tax_bps,carrier_share_bps,updated_at',
    'the table has exactly the six documented columns in order',
  );
  assert.equal(
    await column(`SELECT count(*) FROM pg_constraint
                   WHERE conrelid = 'public.platform_config'::regclass AND contype = 'c'
                     AND pg_get_constraintdef(oid) LIKE '%<= 10000%'`),
    '4',
    'each rate column is bounded to 0..10000',
  );
});

test('A3: the new objects exist and are wired to the right tables', async () => {
  assert.equal(
    await column(`SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                   WHERE n.nspname = 'public' AND p.proname = 'tld_trip_complete'`),
    '1',
    'tld_trip_complete exists',
  );
  assert.equal(
    await column(`SELECT count(*) FROM pg_trigger
                   WHERE tgrelid = 'public.trips'::regclass AND tgname = 'tld_trip_lock_weights'`),
    '1',
    'the weight lock is attached to trips',
  );
  assert.equal(
    await column(`SELECT count(*) FROM pg_trigger
                   WHERE tgrelid = 'public.shipment_documents'::regclass
                     AND tgname = 'tld_shipment_docs_sync_trip_weight'`),
    '1',
    'the ticket sync is attached to shipment_documents',
  );
  assert.equal(
    await column(`SELECT count(*) FROM pg_tables
                   WHERE schemaname = 'tld_internal' AND tablename = 'trip_complete_leases'`),
    '1',
    'the completion lease table exists in tld_internal',
  );
  assert.equal(
    await column(`SELECT count(*) FROM pg_constraint
                   WHERE conrelid = 'public.shipment_documents'::regclass
                     AND conname = 'shipment_documents_storage_key_path'`),
    '1',
    'the storage_key path constraint exists',
  );
});

test('A4: tld_trip_complete is the only new SECURITY DEFINER function', async () => {
  assert.equal(
    await column(`SELECT string_agg(p.proname, ',' ORDER BY p.proname) FROM pg_proc p
                    JOIN pg_namespace n ON n.oid = p.pronamespace
                   WHERE n.nspname = 'public' AND p.prosecdef
                     AND p.proname IN ('tld_trip_complete', 'tld_trip_lock_weights',
                                       'tld_shipment_docs_sync_trip_weight')`),
    'tld_trip_complete',
    'the lock and the sync run as the caller',
  );
});

test('A5: re-applying Migration #21 leaves exactly one config row', async () => {
  const body = readFileSync(new URL(MIGRATION_21, MIGRATIONS_DIR), 'utf8');
  await inTransaction(async () => {
    await db.exec(body);
    assert.equal(await column('SELECT count(*) FROM public.platform_config'), '1', 'the initialiser is idempotent');
    assert.equal(
      await column(`SELECT count(*) FROM pg_proc WHERE proname = 'tld_trip_complete'`),
      '1',
      'the function is replaced, not duplicated',
    );
  });
});

/* Group B: platform_config */

test('B1: platform_config holds exactly one row and a second insert is rejected', async () => {
  await inTransaction(async () => {
    assert.equal(await column('SELECT count(*) FROM public.platform_config'), '1', 'exactly one row exists');
    const duplicate = await run('INSERT INTO public.platform_config DEFAULT VALUES');
    assert.equal(duplicate.error.code, '23505', 'a second row violates the primary key');
    const badId = await run('INSERT INTO public.platform_config (id) VALUES (false)');
    assert.equal(badId.error.code, '23514', 'a non-true id violates the singleton check');
  });
});

test('B2: fee and tax defaults equal DEFAULT_FEE_CONFIG from contracts', async () => {
  await inTransaction(async () => {
    const defaultOf = (columnName: string): Promise<string> =>
      column(
        `SELECT (pg_get_expr(adbin, adrelid))::int FROM pg_attrdef
          WHERE adrelid = 'public.platform_config'::regclass
            AND adnum = (SELECT attnum FROM pg_attribute
                          WHERE attrelid = 'public.platform_config'::regclass
                            AND attname = $1)`,
        [columnName],
      );

    assert.equal(await defaultOf('platform_fee_bps'), String(DEFAULT_FEE_CONFIG.platformFeeBps), 'catalog fee');
    assert.equal(await defaultOf('tax_bps'), String(DEFAULT_FEE_CONFIG.taxBps), 'catalog tax');
    assert.equal(
      await column('SELECT platform_fee_bps FROM public.platform_config'),
      String(DEFAULT_FEE_CONFIG.platformFeeBps),
      'live fee',
    );
    assert.equal(await column('SELECT tax_bps FROM public.platform_config'), String(DEFAULT_FEE_CONFIG.taxBps), 'live tax');
  });
});

test('B3: carrier_share_bps is zero in the catalog and in the row', async () => {
  assert.equal(
    await column(`SELECT (pg_get_expr(adbin, adrelid))::int FROM pg_attrdef
                   WHERE adrelid = 'public.platform_config'::regclass
                     AND adnum = (SELECT attnum FROM pg_attribute
                                   WHERE attrelid = 'public.platform_config'::regclass
                                     AND attname = 'carrier_share_bps')`),
    '0',
    'the reserved carrier share defaults to zero',
  );
  assert.equal(await column('SELECT carrier_share_bps FROM public.platform_config'), '0', 'the row keeps it zero');
});

test('B4: a rate outside 0..10000 is rejected', async () => {
  await inTransaction(async () => {
    assert.equal((await run('UPDATE public.platform_config SET platform_fee_bps = 10001')).error.code, '23514', '10001 bps');
    assert.equal(
      (await run('UPDATE public.platform_config SET weight_discrepancy_threshold_bps = -1')).error.code,
      '23514',
      'negative bps',
    );
  });
});

test('B5: no escrow, ledger, fee or tax computation reads platform_config', async () => {
  const body = readFileSync(new URL(MIGRATION_21, MIGRATIONS_DIR), 'utf8');
  const configSection = body.indexOf('-- 1A. platform_config');
  const nextSection = body.indexOf('-- 1B. storage_key');
  const completionStart = body.indexOf('CREATE OR REPLACE FUNCTION public.tld_trip_complete');
  const completionEnd = body.indexOf('-- The lease table mirrors');
  assert.ok(
    configSection >= 0 && nextSection > configSection && completionStart > nextSection && completionEnd > completionStart,
    'the sections this case excises are present',
  );

  const outside = (body.slice(0, configSection) + body.slice(nextSection, completionStart) + body.slice(completionEnd))
    .split('\n')
    .filter((line) => line.includes('platform_config') && !line.trimStart().startsWith('--'));
  assert.deepEqual(outside, [], 'nothing outside 1A and the completion lookup reads it');

  assert.equal(
    await column(`SELECT string_agg(p.proname, ',' ORDER BY p.proname) FROM pg_proc p
                    JOIN pg_namespace n ON n.oid = p.pronamespace
                   WHERE n.nspname = 'public' AND p.prosrc LIKE '%platform_config%'`),
    'tld_trip_complete',
    'only the completion path reads the table',
  );
});

test('B6: platform_config has RLS with a read policy and no write policy', async () => {
  assert.equal(
    await column(`SELECT relrowsecurity FROM pg_class WHERE oid = 'public.platform_config'::regclass`),
    'true',
    'RLS is enabled',
  );
  assert.equal(
    await column(`SELECT string_agg(policyname || ':' || cmd, ',' ORDER BY policyname)
                    FROM pg_policies WHERE schemaname = 'public' AND tablename = 'platform_config'`),
    'platform_config_read:SELECT',
    'exactly one read policy exists and no write policy',
  );
});

test('B7: the three required comments are stored verbatim', async () => {
  assert.equal(
    await column(`SELECT obj_description('public.platform_config'::regclass, 'pg_class')`),
    'rates are data, not code; they may change over time',
    'the table comment is stored',
  );
  assert.equal(
    await column(`SELECT col_description('public.platform_config'::regclass,
                    (SELECT attnum FROM pg_attribute
                      WHERE attrelid = 'public.platform_config'::regclass
                        AND attname = 'carrier_share_bps'))`),
    'carrier_share_bps is reserved and MUST stay 0 in the MVP; no ledger account exists for a carrier split',
    'the carrier reservation is documented',
  );
  assert.equal(
    await column(`SELECT col_description('public.platform_config'::regclass,
                    (SELECT attnum FROM pg_attribute
                      WHERE attrelid = 'public.platform_config'::regclass
                        AND attname = 'platform_fee_bps'))`),
    'these are current rates only; every escrow snapshots its own fee_bps and tax_bps at lock time (Migration #22)',
    'the snapshot rule is documented',
  );
});

test('B8: the weight threshold defaults to 500 bps', async () => {
  assert.equal(
    await column('SELECT weight_discrepancy_threshold_bps FROM public.platform_config'),
    '500',
    'the default threshold is five percent in basis points',
  );
});

/* Group C: storage_key path */

test('C1: a plain relative object path is accepted', async () => {
  await inTransaction(async () => {
    const { trip } = await seedTrip();
    const ok = await run(
      `INSERT INTO public.shipment_documents (trip_id, document_type, storage_key, weight_kg, recorded_by, content_sha256, mime_type)
       VALUES ($1, 'tare_weighbridge_ticket', 'docs/2026/tare-1.jpg', 15000, $2, '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08', 'image/jpeg')`,
      [trip, DRIVER],
    );
    assert.equal(ok.error.code, undefined, ok.error.message);
    assert.equal(ok.affected, 1, 'the row is stored');
  });
});

test('C2: a traversal segment is rejected', async () => {
  await inTransaction(async () => {
    const { trip } = await seedTrip();
    const bad = await run(
      `INSERT INTO public.shipment_documents (trip_id, document_type, storage_key, weight_kg, recorded_by, content_sha256, mime_type)
       VALUES ($1, 'tare_weighbridge_ticket', 'docs/../secret.jpg', 15000, $2, '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08', 'image/jpeg')`,
      [trip, DRIVER],
    );
    assert.equal(bad.error.code, '23514', 'a parent-directory segment violates the path check');
  });
});

test('C3: an absolute path or a space is rejected', async () => {
  await inTransaction(async () => {
    const { trip } = await seedTrip();
    assert.equal(
      (
        await run(
          `INSERT INTO public.shipment_documents (trip_id, document_type, storage_key, weight_kg, recorded_by, content_sha256, mime_type)
           VALUES ($1, 'tare_weighbridge_ticket', '/etc/passwd', 15000, $2, '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08', 'image/jpeg')`,
          [trip, DRIVER],
        )
      ).error.code,
      '23514',
      'an absolute path is refused',
    );
    assert.equal(
      (
        await run(
          `INSERT INTO public.shipment_documents (trip_id, document_type, storage_key, weight_kg, recorded_by, content_sha256, mime_type)
           VALUES ($1, 'tare_weighbridge_ticket', 'docs/a b.jpg', 15000, $2, '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08', 'image/jpeg')`,
          [trip, DRIVER],
        )
      ).error.code,
      '23514',
      'a space is not part of an object key',
    );
  });
});

test('C4: the constraint is validated, so every stored row already complies', async () => {
  assert.equal(
    await column(`SELECT convalidated FROM pg_constraint
                   WHERE conname = 'shipment_documents_storage_key_path'`),
    'true',
    'the constraint was validated against existing rows',
  );
});

/* Group D: weighbridge weight lock */

test('D1: a tare ticket fills trips.tare_weight_kg', async () => {
  await inTransaction(async () => {
    const { trip } = await seedTrip();
    await document(trip, 'tare_weighbridge_ticket', TARE_KG);
    assert.equal(
      await column('SELECT tare_weight_kg FROM public.trips WHERE id = $1', [trip]),
      String(TARE_KG),
      'the ticket weight is copied onto the trip',
    );
    assert.equal(
      await column('SELECT laden_weight_kg FROM public.trips WHERE id = $1', [trip]),
      '',
      'the laden column stays empty',
    );
  });
});

test('D2: a laden ticket fills trips.laden_weight_kg', async () => {
  await inTransaction(async () => {
    const { trip } = await seedTrip();
    await document(trip, 'tare_weighbridge_ticket', TARE_KG);
    await document(trip, 'laden_weighbridge_ticket', WITHIN_KG);
    assert.equal(
      await column('SELECT laden_weight_kg FROM public.trips WHERE id = $1', [trip]),
      String(WITHIN_KG),
      'the laden weight is copied onto the trip',
    );
  });
});

test('D3: the newest reading wins', async () => {
  await inTransaction(async () => {
    const { trip } = await seedTrip();
    await document(trip, 'tare_weighbridge_ticket', TARE_KG, '2026-12-01T08:00:00Z');
    await document(trip, 'tare_weighbridge_ticket', TARE_KG + 500, '2026-12-01T09:00:00Z');
    assert.equal(
      await column('SELECT tare_weight_kg FROM public.trips WHERE id = $1', [trip]),
      String(TARE_KG + 500),
      'the later reading is authoritative',
    );
  });
});

test('D4: a non-weighbridge document never touches the weight columns', async () => {
  await inTransaction(async () => {
    const { trip } = await seedTrip();
    await document(trip, 'delivery_photo');
    assert.equal(
      await column(`SELECT (coalesce(tare_weight_kg::text, '') || coalesce(laden_weight_kg::text, ''))
                      FROM public.trips WHERE id = $1`, [trip]),
      '',
      'a photo leaves both columns NULL',
    );
  });
});

test('D5: a client cannot write a weight column directly', async () => {
  await inTransaction(async () => {
    const { trip } = await seedTrip();
    await depart(trip);
    await db.query(`SELECT set_config('app.current_user_id', $1, true)`, [DRIVER]);
    const out = await run('UPDATE public.trips SET tare_weight_kg = 12000 WHERE id = $1', [trip]);
    assert.equal(out.error.code, '23514', 'the weight lock refuses the statement');
    assert.equal(out.error.message, WEIGHT_MESSAGE, 'the refusal message is stable');
  });
});

test('D6: the backend/owner context may still write, which the fixtures rely on', async () => {
  await inTransaction(async () => {
    const { trip } = await seedTrip();
    const out = await run('UPDATE public.trips SET tare_weight_kg = 12000, laden_weight_kg = 32000 WHERE id = $1', [trip]);
    assert.equal(out.error.code, undefined, out.error.message);
    assert.equal(
      await column('SELECT tare_weight_kg FROM public.trips WHERE id = $1', [trip]),
      '12000',
      'the privileged context is not locked out',
    );
  });
});

/* Group E: the completion path */

test('E1: completion without a delivery photo is refused', async () => {
  await inTransaction(async () => {
    const { trip } = await seedTrip();
    await depart(trip);
    await document(trip, 'tare_weighbridge_ticket', TARE_KG);
    await document(trip, 'laden_weighbridge_ticket', WITHIN_KG);
    await confirmation(trip, 'accepted');
    await actAs(DRIVER, async () => {
      const out = await complete(trip);
      assert.equal(out.error.code, '23514', 'the gate refuses');
      assert.equal(out.error.message, 'delivery_photo_required_before_completion', 'the photo gate is named');
    });
    assert.equal(await column('SELECT trip_status FROM public.trips WHERE id = $1', [trip]), 'en_route', 'trip untouched');
  });
});

test('E2: completion without a confirmation is refused', async () => {
  await inTransaction(async () => {
    const { trip } = await seedTrip();
    await depart(trip);
    await document(trip, 'tare_weighbridge_ticket', TARE_KG);
    await document(trip, 'laden_weighbridge_ticket', WITHIN_KG);
    await document(trip, 'delivery_photo');
    await actAs(DRIVER, async () => {
      const out = await complete(trip);
      assert.equal(out.error.code, '23514', 'the gate refuses');
      assert.equal(out.error.message, 'delivery_confirmation_required_before_completion', 'confirmation gate named');
    });
  });
});

test('E3: a confirmation recorded before the photo is stale', async () => {
  await inTransaction(async () => {
    const { trip } = await seedTrip();
    await depart(trip);
    await document(trip, 'tare_weighbridge_ticket', TARE_KG);
    await document(trip, 'laden_weighbridge_ticket', WITHIN_KG);
    await confirmation(trip, 'accepted', '2026-12-01T08:00:00Z');
    await document(trip, 'delivery_photo', null, '2026-12-01T09:00:00Z');
    await actAs(DRIVER, async () => {
      assert.equal(
        (await complete(trip)).error.message,
        'delivery_confirmation_required_before_completion',
        'an earlier confirmation does not satisfy the gate',
      );
    });
  });
});

test('E4: completion without a laden ticket is refused with its own code', async () => {
  await inTransaction(async () => {
    const { trip } = await seedTrip();
    await depart(trip);
    await document(trip, 'tare_weighbridge_ticket', TARE_KG);
    await document(trip, 'delivery_photo');
    await confirmation(trip, 'accepted');
    await actAs(DRIVER, async () => {
      const out = await complete(trip);
      assert.equal(out.error.code, '23514', 'the gate refuses');
      assert.equal(out.error.message, 'laden_ticket_required_before_completion', 'a distinct code');
    });
  });
});

test('E5: completion is refused outside en_route', async () => {
  await inTransaction(async () => {
    const { trip } = await seedTrip();
    await document(trip, 'tare_weighbridge_ticket', TARE_KG);
    await document(trip, 'laden_weighbridge_ticket', WITHIN_KG);
    await document(trip, 'delivery_photo');
    await confirmation(trip, 'accepted');
    await actAs(DRIVER, async () => {
      const out = await complete(trip);
      assert.equal(out.error.code, '23514', 'a scheduled trip cannot complete');
      assert.equal(out.error.message, 'invalid transition', 'the transition message is stable');
    });
  });
});

test('E6: an arrived trip must not complete either', async () => {
  await inTransaction(async () => {
    const { trip } = await seedDeliverable('accepted');
    const arrived = await run(`UPDATE public.trips SET trip_status = 'arrived' WHERE id = $1`, [trip]);
    assert.equal(arrived.error.code, undefined, arrived.error.message);
    await actAs(DRIVER, async () => {
      assert.equal((await complete(trip)).error.message, 'invalid transition', 'en_route is the only source');
    });
  });
});

test('E7: a different driver cannot complete the trip', async () => {
  await inTransaction(async () => {
    const { trip } = await seedDeliverable('accepted');
    await actAs(DRIVER_TWO, async () => {
      const out = await complete(trip);
      assert.equal(out.error.code, '42501', 'the guard refuses the caller');
      assert.equal(out.error.message, DENIED_MESSAGE, 'the message is stable');
    });
  });
});

test('E8: the shipper cannot complete the trip', async () => {
  await inTransaction(async () => {
    const { trip } = await seedDeliverable('accepted');
    await actAs(SHIPPER, async () => {
      assert.equal((await complete(trip)).error.code, '42501', 'only the driver completes');
    });
  });
});

test('E9: a within-tolerance delivery completes the trip', async () => {
  await inTransaction(async () => {
    const { trip } = await seedDeliverable('accepted');
    const review = await column('SELECT public.tld_trip_weight_review($1)', [trip]);
    await actAs(DRIVER, async () => {
      assert.equal((await complete(trip)).error.code, undefined, 'the trip completes');
    });
    const row = (
      await queryRows<Record<string, unknown>>(
        db,
        `SELECT trip_status, completed_at, disputed_at, dispute_reason, arrived_at,
                en_route_at, weight_discrepancy_status
           FROM public.trips WHERE id = $1`,
        [trip],
      )
    )[0];
    assert.equal(row?.trip_status, 'completed', 'the trip is completed');
    assert.ok(row?.completed_at, 'completed_at is stamped');
    assert.equal(row?.disputed_at, null, 'no dispute timestamp');
    assert.equal(row?.dispute_reason, null, 'no dispute reason');
    assert.ok(row?.arrived_at, 'arrival is stamped so the timeline holds');
    assert.ok(row?.en_route_at, 'the departure stamp is kept');
    assert.equal(row?.weight_discrepancy_status, review, 'the review column is written');
  });
});

test('E10: a discrepancy above the threshold disputes the trip', async () => {
  await inTransaction(async () => {
    const { trip } = await seedDeliverable('accepted', DECLARED_KG, ABOVE_KG);
    await actAs(DRIVER, async () => {
      assert.equal((await complete(trip)).error.code, undefined, 'the call succeeds');
    });
    const row = (
      await queryRows<Record<string, unknown>>(
        db,
        `SELECT trip_status, disputed_at, dispute_reason, completed_at FROM public.trips WHERE id = $1`,
        [trip],
      )
    )[0];
    assert.equal(row?.trip_status, 'disputed', 'the trip is disputed');
    assert.ok(row?.disputed_at, 'disputed_at is stamped');
    assert.equal(row?.completed_at, null, 'a disputed trip is not completed');
    assert.equal(row?.dispute_reason, 'weight_discrepancy_above_threshold', 'the reason names the rule');
  });
});

test('E11: the threshold comes from platform_config, not from code', async () => {
  await inTransaction(async () => {
    await db.query('UPDATE public.platform_config SET weight_discrepancy_threshold_bps = 10000');
    const { trip } = await seedDeliverable('accepted', DECLARED_KG, ABOVE_KG);
    await actAs(DRIVER, async () => {
      assert.equal((await complete(trip)).error.code, undefined, 'the call succeeds');
    });
    assert.equal(
      await column('SELECT trip_status FROM public.trips WHERE id = $1', [trip]),
      'completed',
      'raising the configured threshold accepts the same weights',
    );
  });
});

test('E12: a rejected confirmation disputes the trip whatever the weights say', async () => {
  await inTransaction(async () => {
    const { trip } = await seedDeliverable('rejected');
    await actAs(DRIVER, async () => {
      assert.equal((await complete(trip)).error.code, undefined, 'the call succeeds');
    });
    assert.equal(
      await column('SELECT dispute_reason FROM public.trips WHERE id = $1', [trip]),
      'delivery_confirmation_rejected',
      'the rejection decides, not the weight',
    );
  });
});

test('E13: a missing declared weight completes without a discrepancy check', async () => {
  await inTransaction(async () => {
    const { trip, load } = await seedDeliverable('accepted');
    await db.query('UPDATE public.loads SET weight_kg = NULL WHERE id = $1', [load]);
    await actAs(DRIVER, async () => {
      assert.equal((await complete(trip)).error.code, undefined, 'the call succeeds');
    });
    assert.equal(
      await column('SELECT trip_status FROM public.trips WHERE id = $1', [trip]),
      'completed',
      'without a declared weight there is nothing to compare',
    );
  });
});

test('E14: a completed trip cannot be completed twice', async () => {
  await inTransaction(async () => {
    const { trip } = await seedDeliverable('accepted');
    await actAs(DRIVER, async () => {
      assert.equal((await complete(trip)).error.code, undefined, 'the first call succeeds');
      assert.equal((await complete(trip)).error.message, 'invalid transition', 'the second is refused');
    });
  });
});

test('E15: a direct client write to completed is still refused with the #15 message', async () => {
  await inTransaction(async () => {
    const { trip } = await seedDeliverable('accepted');
    await actAs(DRIVER, async () => {
      const out = await run(
        `UPDATE public.trips SET trip_status = 'completed', completed_at = now() WHERE id = $1`,
        [trip],
      );
      assert.equal(out.error.code, '42501', 'the client path stays closed');
      assert.equal(
        out.error.message,
        'trip completion is backend-controlled until proof-of-delivery exists',
        'the Migration #15 message is unchanged',
      );
    });
  });
});

test('E16: completion writes no escrow and no ledger row', async () => {
  await inTransaction(async () => {
    const money = (): Promise<string> =>
      column(
        `SELECT (SELECT count(*) FROM public.escrows) || ',' ||
                (SELECT count(*) FROM public.ledger_entries) || ',' ||
                (SELECT count(*) FROM public.ledger_transactions)`,
      );
    const before = await money();
    const { trip } = await seedDeliverable('accepted');
    await actAs(DRIVER, async () => {
      assert.equal((await complete(trip)).error.code, undefined, 'the trip completes');
    });
    assert.equal(await money(), before, 'no escrow, ledger entry or ledger transaction is created by completion');
  });
});

test('E17: the completion lease is removed before the function returns', async () => {
  await inTransaction(async () => {
    const { trip } = await seedDeliverable('accepted');
    await actAs(DRIVER, async () => {
      assert.equal((await complete(trip)).error.code, undefined, 'the trip completes');
    });
    assert.equal(
      await column('SELECT count(*) FROM tld_internal.trip_complete_leases'),
      '0',
      'the lease does not outlive the call',
    );
  });
});

test('E18: the pre-existing client dispute path is untouched by this migration', async () => {
  await inTransaction(async () => {
    const { trip } = await seedTrip();
    await depart(trip);
    const out = await run(
      `UPDATE public.trips SET trip_status = 'disputed', disputed_at = now(),
              dispute_reason = 'manual' WHERE id = $1`,
      [trip],
    );
    assert.equal(out.error.code, undefined, out.error.message);
    assert.equal(
      await column('SELECT trip_status FROM public.trips WHERE id = $1', [trip]),
      'disputed',
      'suite #10 pins this path, so Migration #21 does not close it',
    );
  });
});

/* Group F: arbitration */

test('F1: dispute_arbitrator exists and no system role was invented', async () => {
  assert.equal(
    await column(`SELECT count(*) FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
                   WHERE t.typname = 'user_role' AND e.enumlabel = 'dispute_arbitrator'`),
    '1',
    'the arbitrator role is real',
  );
  assert.equal(
    await column(`SELECT count(*) FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
                   WHERE t.typname = 'user_role' AND e.enumlabel = 'system'`),
    '0',
    'no system role was added',
  );
});

test('F2: an arbitrator records a ruling with a catalog label', async () => {
  await inTransaction(async () => {
    const { trip } = await seedDeliverable('rejected');
    await actAs(DRIVER, async () => {
      assert.equal((await complete(trip)).error.code, undefined, 'the rejected delivery disputes the trip');
    });
    await actAs(ARBITRATOR, async () => {
      const out = await run(
        `INSERT INTO public.arbitration_rulings (trip_id, ruling, ruled_by, mfa_verified, reason)
         VALUES ($1, 'kept_in_dispute', $2, false, 'evidence incomplete')`,
        [trip, ARBITRATOR],
      );
      assert.equal(out.error.code, undefined, out.error.message);
    });
    assert.equal(
      await column('SELECT ruling FROM public.arbitration_rulings WHERE trip_id = $1', [trip]),
      'kept_in_dispute',
      'the ruling is stored',
    );
  });
});

test('F3: an ops_admin cannot record a ruling', async () => {
  await inTransaction(async () => {
    const { trip } = await seedDeliverable('rejected');
    await actAs(OPS, async () => {
      const out = await run(
        `INSERT INTO public.arbitration_rulings (trip_id, ruling, ruled_by, mfa_verified, reason)
         VALUES ($1, 'kept_in_dispute', $2, false, 'not my call')`,
        [trip, OPS],
      );
      assert.ok(out.error.code, 'the insert is refused');
    });
  });
});

test('F4: release_approved still requires MFA, which no API caller can assert', async () => {
  await inTransaction(async () => {
    const { trip } = await seedDeliverable('rejected');
    await actAs(ARBITRATOR, async () => {
      const out = await run(
        `INSERT INTO public.arbitration_rulings (trip_id, ruling, ruled_by, mfa_verified, reason)
         VALUES ($1, 'release_approved', $2, false, 'looks fine')`,
        [trip, ARBITRATOR],
      );
      assert.equal(out.error.code, '23514', 'the check refuses an unverified release');
    });
  });
});

test('F5: arbitration rulings are append-only', async () => {
  await inTransaction(async () => {
    const { trip } = await seedDeliverable('rejected');
    await actAs(ARBITRATOR, async () => {
      const inserted = await run(
        `INSERT INTO public.arbitration_rulings (trip_id, ruling, ruled_by, mfa_verified, reason)
         VALUES ($1, 'kept_in_dispute', $2, false, 'evidence incomplete')`,
        [trip, ARBITRATOR],
      );
      assert.equal(inserted.error.code, undefined, inserted.error.message);
      assert.ok(
        (await run('UPDATE public.arbitration_rulings SET reason = $2 WHERE trip_id = $1', [trip, 'rewritten'])).error.code,
        'a ruling cannot be rewritten',
      );
      assert.ok(
        (await run('DELETE FROM public.arbitration_rulings WHERE trip_id = $1', [trip])).error.code,
        'a ruling cannot be deleted',
      );
    });
  });
});

/* Group G: contracts parity */

test('G1: trip_status matches @tld/contracts and has no delivered label', async () => {
  const labels = await column(
    `SELECT string_agg(e.enumlabel, ',' ORDER BY e.enumsortorder) FROM pg_enum e
       JOIN pg_type t ON t.oid = e.enumtypid WHERE t.typname = 'trip_status'`,
  );
  assert.equal(labels, Object.values(TripStatus).join(','), 'the enum matches @tld/contracts exactly');
  assert.ok(!labels.includes('delivered'), 'no delivered label was invented');
});

test('G2: the earlier suites keep an index pin instead of an exact count', async () => {
  const available = listMigrations();
  assert.ok(available.length >= 21, 'the chain grows without rewriting earlier suites');
  assert.equal(available[19], MIGRATION_20, 'index 19 is still #20');
});
/* Group H: the escrow boundary across completion and arbitration */

test('H1: the completed branch leaves the escrow pending', async () => {
  await inTransaction(async () => {
    const { trip } = await seedEscrowed();
    assert.equal(await escrowStatus(trip), 'pending', 'the acceptance leaves it pending');
    await depart(trip);
    await document(trip, 'tare_weighbridge_ticket', TARE_KG);
    await document(trip, 'laden_weighbridge_ticket', WITHIN_KG);
    await document(trip, 'delivery_photo');
    await confirmation(trip, 'accepted');
    await actAs(DRIVER, async () => {
      assert.equal((await complete(trip)).error.code, undefined, 'the trip completes');
    });
    assert.equal(
      await column('SELECT trip_status FROM public.trips WHERE id = $1', [trip]),
      'completed',
      'the completed branch ran',
    );
    assert.equal(await escrowStatus(trip), 'pending', 'completion does not settle or release the escrow');
  });
});

test('H2: the disputed branch leaves the escrow pending', async () => {
  await inTransaction(async () => {
    const { trip } = await seedEscrowed();
    await depart(trip);
    await document(trip, 'tare_weighbridge_ticket', TARE_KG);
    await document(trip, 'laden_weighbridge_ticket', ABOVE_KG);
    await document(trip, 'delivery_photo');
    await confirmation(trip, 'accepted');
    await actAs(DRIVER, async () => {
      assert.equal((await complete(trip)).error.code, undefined, 'the weight gap disputes the trip');
    });
    assert.equal(
      await column('SELECT trip_status FROM public.trips WHERE id = $1', [trip]),
      'disputed',
      'the disputed branch ran',
    );
    assert.equal(await escrowStatus(trip), 'pending', 'a dispute does not settle or release the escrow');
  });
});

test('H3: a recorded ruling leaves the escrow pending', async () => {
  await inTransaction(async () => {
    const { trip } = await seedEscrowed();
    await depart(trip);
    await document(trip, 'tare_weighbridge_ticket', TARE_KG);
    await document(trip, 'laden_weighbridge_ticket', WITHIN_KG);
    await document(trip, 'delivery_photo');
    await confirmation(trip, 'rejected');
    await actAs(DRIVER, async () => {
      assert.equal((await complete(trip)).error.code, undefined, 'the rejected delivery disputes the trip');
    });
    await actAs(ARBITRATOR, async () => {
      const out = await run(
        `INSERT INTO public.arbitration_rulings (trip_id, ruling, ruled_by, mfa_verified, reason)
         VALUES ($1, 'kept_in_dispute', $2, false, 'evidence incomplete')`,
        [trip, ARBITRATOR],
      );
      assert.equal(out.error.code, undefined, out.error.message);
    });
    assert.equal(
      await column('SELECT count(*) FROM public.arbitration_rulings WHERE trip_id = $1', [trip]),
      '1',
      'the ruling is stored',
    );
    assert.equal(await escrowStatus(trip), 'pending', 'a ruling does not settle or release the escrow');
  });
});
