/**
 * Migration #17 — OTP-backed electronic confirmation, weight-discrepancy review
 * and the escrow release gate.
 *
 *   A  the file, its hashes, re-appliability and the additive columns;
 *   B  electronic_confirmations: schema, checks, append-only, RLS;
 *   C  the confirmer guard: only the load owner, never on someone else's behalf;
 *   D  arbitration_rulings: schema, the MFA rule, append-only, RLS;
 *   E  the release gate: delivery photo, electronic confirmation, the required
 *      laden ticket and the 5% weight-review branches;
 *   F  regressions: the #11 transition table and money columns do not move.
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

const DRIVER = '11111111-1111-4111-8111-111111111111';
const DRIVER_TWO = '22222222-2222-4222-8222-222222222222';
const SHIPPER = '33333333-3333-4333-8333-333333333333';
const OPS = '44444444-4444-4444-8444-444444444444';
const SHIPPER_TWO = '55555555-5555-4555-8555-555555555555';
const FINANCE = '66666666-6666-4666-8666-666666666666';
const ARBITRATOR = '77777777-7777-4777-8777-777777777777';

const MIGRATION_17 = '20261208150000_electronic_confirmation_release_gate.sql';

const MIGRATION_FILES = [
  '20261205172551_core_extensions_enums_and_helpers.sql',
  '20261206080455_identity_roles_kyc.sql',
  '20261206094818_fleet_vehicles_trailers.sql',
  '20261206102126_fleet_review_columns_and_guard_trigger.sql',
  '20261206122345_fleet_write_hardening.sql',
  '20261206162001_loads.sql',
  '20261206191503_loads_hardening.sql',
  '20261207002835_offers.sql',
  '20261207022705_offers_decision_hardening.sql',
  '20261207090503_trips.sql',
  '20261207120000_escrow.sql',
  '20261207150000_ledger.sql',
  '20261208090000_cargo_matching.sql',
  '20261208120000_trailer_matching.sql',
  '20261208130000_shipment_docs.sql',
  '20261208140000_shipment_docs_semantic_hardening.sql',
  MIGRATION_17,
];

/** #1-#16 must stay byte-identical; #17 is the only new file. */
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
  '20261208140000_shipment_docs_semantic_hardening.sql': '591ac606c74d2fba0accd60cd1418d2c1bd0097d441c09ec3d5ddf6837f785cf',
};

let db: PGlite;

interface Outcome {
  code?: string;
  message: string;
  id?: string;
}

async function run(sql: string, params: unknown[] = []): Promise<Outcome> {
  try {
    const res = await db.query<{ id?: string }>(sql, params);
    return { message: '', id: res.rows[0]?.id };
  } catch (e) {
    const err = e as { code?: string; message?: string };
    return { code: err.code, message: err.message ?? '' };
  }
}

/** One statement in its own rolled-back transaction, optionally as an actor. */
async function runAs(actor: string | null, sql: string, params: unknown[] = []): Promise<Outcome> {
  await db.exec('BEGIN');
  try {
    if (actor) {
      await db.query(`SELECT set_config('app.current_user_id', $1, true)`, [actor]);
      await db.exec(`SET LOCAL ROLE ${TEST_ROLE}`);
    }
    const res = await db.query<{ id?: string }>(sql, params);
    return { message: '', id: res.rows[0]?.id };
  } catch (e) {
    const err = e as { code?: string; message?: string };
    return { code: err.code, message: err.message ?? '' };
  } finally {
    await db.exec('ROLLBACK');
    await db.exec('RESET ROLE');
  }
}

function assertOk(out: Outcome, label: string): string {
  assert.equal(out.code, undefined, `${label} must succeed: ${out.message}`);
  assert.ok(out.id, `${label} must return an id`);
  return out.id!;
}

function assertRejected(out: Outcome, code: string, pattern: string): void {
  assert.equal(out.code, code, `expected ${code}, got ${out.code}: ${out.message}`);
  assert.match(out.message, new RegExp(pattern), `expected ${pattern}, got: ${out.message}`);
}

const DECLARED_KG = 20000;

interface Chain {
  loadId: string;
  tripId: string;
  escrowId: string;
}

let plateSerial = 0;

/** load -> vehicle -> accepted offer -> trip -> escrow, driven to locked_for_trip. */
async function preparedRelease(opts: {
  requiresLaden?: boolean;
  driver?: string;
  shipper?: string;
} = {}): Promise<Chain> {
  const driver = opts.driver ?? DRIVER;
  const shipper = opts.shipper ?? SHIPPER;
  plateSerial += 1;
  const plate = `66ع${90000 + plateSerial}`;

  const loadId = assertOk(
    await run(
      `INSERT INTO public.loads (shipper_id, load_status, cargo_title, pickup_province, pickup_city,
         delivery_province, delivery_city, weight_kg, amount_irr, posted_at, requires_laden_weighbridge)
       VALUES ($1, 'posted', 'seed cargo', 'tehran', 'tehran', 'tabriz', 'tabriz', $2, 1000000, now(), $3)
       RETURNING id`,
      [shipper, DECLARED_KG, opts.requiresLaden ?? false],
    ),
    'load insert',
  );

  const vehicleId = assertOk(
    await run(
      `INSERT INTO public.vehicles (owner_id, vehicle_type, vehicle_status, plate_text, plate_normalized,
         plate_type, plate_background_color, vehicle_documents_verified, capacity_kg, body_type_code,
         freight_matching_enabled, reviewed_by, reviewed_at)
       VALUES ($1, 'truck_10w', 'approved', $2, $3, 'public', 'yellow', true, 25000, 'flatbed', true, $4, now())
       RETURNING id`,
      [driver, plate, plate.toUpperCase(), OPS],
    ),
    'vehicle insert',
  );

  const offerId = assertOk(
    await run(
      `INSERT INTO public.offers (load_id, driver_id, vehicle_id, offer_status, amount_irr, accepted_at)
       VALUES ($1, $2, $3, 'accepted', '1000', now()) RETURNING id`,
      [loadId, driver, vehicleId],
    ),
    'offer insert',
  );

  const tripId = assertOk(
    await run(`INSERT INTO public.trips (offer_id, load_id, driver_id) VALUES ($1, $2, $3) RETURNING id`, [
      offerId,
      loadId,
      driver,
    ]),
    'trip insert',
  );

  // The departure gate from #15: en_route requires a consignment note.
  assertOk(
    await run(
      `INSERT INTO public.shipment_documents (trip_id, document_type, storage_key, consignment_note_number,
         issuing_company, issue_date, recorded_by)
       VALUES ($1, 'consignment_note', 'notes/seed.pdf', 'CN-SEED', 'Test Freight Co', '2026-12-01', $2)
       RETURNING id`,
      [tripId, driver],
    ),
    'consignment note insert',
  );

  const escrowId = assertOk(
    await run(
      `INSERT INTO public.escrows
         (trip_id, load_id, driver_id, shipper_id, escrow_status, currency, gross_amount_irr,
          platform_fee_bps, tax_bps, platform_fee_irr, tax_on_fee_irr, net_driver_amount_irr, metadata)
       VALUES ($1, $2, $3, $4, 'pending', 'irr', '9999', 500, 0, '499', '0', '9500', '{}')
       RETURNING id`,
      [tripId, loadId, driver, shipper],
    ),
    'escrow insert',
  );

  assertOk(
    await run(`UPDATE public.escrows SET escrow_status = 'funded' WHERE id = $1 RETURNING id`, [escrowId]),
    'fund',
  );
  assertOk(
    await run(
      `UPDATE public.trips SET trip_status = 'en_route', en_route_at = now() WHERE id = $1 RETURNING id`,
      [tripId],
    ),
    'en_route',
  );
  assertOk(
    await run(`UPDATE public.escrows SET escrow_status = 'locked_for_trip' WHERE id = $1 RETURNING id`, [
      escrowId,
    ]),
    'lock',
  );
  assertOk(
    await run(
      `UPDATE public.trips SET trip_status = 'completed', arrived_at = now(), completed_at = now()
        WHERE id = $1 RETURNING id`,
      [tripId],
    ),
    'complete',
  );

  return { loadId, tripId, escrowId };
}

async function addDoc(tripId: string, type: string, weightKg: number | null = null): Promise<string> {
  return assertOk(
    await run(
      `INSERT INTO public.shipment_documents (trip_id, document_type, storage_key, weight_kg, recorded_by)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [tripId, type, `docs/${type}-${Math.random().toString(36).slice(2)}.pdf`, weightKg, DRIVER],
    ),
    `${type} insert`,
  );
}

async function addConfirmation(
  tripId: string,
  type: 'delivery_confirmation' | 'weight_discrepancy_confirmation',
  decision: 'accepted' | 'rejected',
  confirmedBy: string = SHIPPER,
): Promise<string> {
  return assertOk(
    await run(
      `INSERT INTO public.electronic_confirmations
         (trip_id, confirmation_type, decision, confirmed_by, challenge_id, content_hash, document_hashes)
       VALUES ($1, $2, $3, $4, gen_random_uuid(), $5, ARRAY['hash-a']) RETURNING id`,
      [tripId, type, decision, confirmedBy, `content-${type}-${decision}`],
    ),
    `${type} insert`,
  );
}

async function addRuling(
  tripId: string,
  ruling: 'release_approved' | 'release_denied' | 'kept_in_dispute',
  mfa = true,
): Promise<Outcome> {
  return run(
    `INSERT INTO public.arbitration_rulings (trip_id, ruling, ruled_by, mfa_verified, reason)
     VALUES ($1, $2, $3, $4, 'weighbridge disagreement reviewed') RETURNING id`,
    [tripId, ruling, ARBITRATOR, mfa],
  );
}

function release(escrowId: string): Promise<Outcome> {
  return run(`UPDATE public.escrows SET escrow_status = 'released' WHERE id = $1 RETURNING id`, [escrowId]);
}

async function tripWeightStatus(tripId: string): Promise<string> {
  const rows = await queryRows<{ weight_discrepancy_status: string }>(
    db,
    `SELECT weight_discrepancy_status FROM public.trips WHERE id = $1`,
    [tripId],
  );
  return rows[0]!.weight_discrepancy_status;
}

async function reviewStatus(tripId: string): Promise<string> {
  const rows = await queryRows<{ status: string }>(
    db,
    `SELECT public.tld_trip_weight_review($1) AS status`,
    [tripId],
  );
  return rows[0]!.status;
}

before(async () => {
  db = await createDatabase();
  await applySqlFixture(db, 'auth-stub.sql');
  const applied = await applyMigrations(db, { only: MIGRATION_FILES });
  assert.deepEqual(applied, MIGRATION_FILES, 'Migrations #1 to #17 must apply in order');

  for (const [id, phone, role] of [
    [DRIVER, '09120000001', 'driver'],
    [DRIVER_TWO, '09120000002', 'driver'],
    [SHIPPER, '09120000003', 'individual_shipper'],
    [OPS, '09120000004', 'ops_admin'],
    [SHIPPER_TWO, '09120000005', 'company_shipper'],
    [FINANCE, '09120000006', 'finance_admin'],
    [ARBITRATOR, '09120000007', 'dispute_arbitrator'],
  ] as const) {
    await db.query('INSERT INTO auth.users (id) VALUES ($1) ON CONFLICT (id) DO NOTHING', [id]);
    await db.query(`INSERT INTO public.users (id, phone, role, role_status) VALUES ($1, $2, $3, 'active')`, [
      id,
      phone,
      role,
    ]);
  }
  for (const user of [DRIVER, DRIVER_TWO, SHIPPER, SHIPPER_TWO]) {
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
    GRANT SELECT, INSERT ON public.electronic_confirmations, public.arbitration_rulings TO ${TEST_ROLE};
    GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO ${TEST_ROLE};`);
});

after(async () => {
  await db.close();
});

/* ------------------------------------------------------------------------- */
/* A — the file, its hashes, re-appliability, the additive columns            */
/* ------------------------------------------------------------------------- */

test('A1: Migrations #1 to #16 are byte-identical to their frozen hashes', () => {
  for (const [file, expected] of Object.entries(FROZEN_SHA256)) {
    const actual = createHash('sha256')
      .update(readFileSync(new URL(file, MIGRATIONS_DIR)))
      .digest('hex');
    assert.equal(actual, expected, `${file} must be unchanged`);
  }
});

test('A2: #17 applies a second time without error and leaves one constraint per rule', async () => {
  await applyMigrations(db, { only: [MIGRATION_17] });

  const constraints = await queryRows<{ conname: string; n: number }>(
    db,
    `SELECT conname, count(*)::int AS n FROM pg_constraint
      WHERE conrelid IN ('public.electronic_confirmations'::regclass, 'public.arbitration_rulings'::regclass,
                         'public.trips'::regclass, 'public.loads'::regclass)
        AND conname IN ('trips_weight_discrepancy_status_valid', 'arbitration_rulings_release_requires_mfa',
                        'electronic_confirmations_challenge_opaque')
      GROUP BY conname ORDER BY conname`,
  );
  assert.deepEqual(
    constraints.map((r) => `${r.conname}=${r.n}`),
    [
      'arbitration_rulings_release_requires_mfa=1',
      'electronic_confirmations_challenge_opaque=1',
      'trips_weight_discrepancy_status_valid=1',
    ],
  );

  const triggers = await queryRows<{ tgname: string }>(
    db,
    `SELECT tgname FROM pg_trigger
      WHERE NOT tgisinternal
        AND tgrelid IN ('public.electronic_confirmations'::regclass, 'public.arbitration_rulings'::regclass)
      ORDER BY 1`,
  );
  assert.deepEqual(triggers.map((r) => r.tgname).sort(), [
    'tld_arbitration_ruling_guard_append_only',
    'tld_electronic_confirmation_guard_append_only',
    'tld_electronic_confirmation_guard_confirmer',
  ]);
});

test('A3: the new columns are additive with the right defaults', async () => {
  const cols = await queryRows<{ table_name: string; column_name: string; data_type: string; is_nullable: string; column_default: string | null }>(
    db,
    `SELECT table_name, column_name, data_type, is_nullable, column_default
       FROM information_schema.columns
      WHERE table_schema = 'public'
        AND ((table_name = 'loads' AND column_name = 'requires_laden_weighbridge')
          OR (table_name = 'trips' AND column_name = 'weight_discrepancy_status'))
      ORDER BY table_name`,
  );
  assert.deepEqual(cols, [
    {
      table_name: 'loads',
      column_name: 'requires_laden_weighbridge',
      data_type: 'boolean',
      is_nullable: 'NO',
      column_default: 'false',
    },
    {
      table_name: 'trips',
      column_name: 'weight_discrepancy_status',
      data_type: 'text',
      is_nullable: 'NO',
      column_default: "'not_applicable'::text",
    },
  ]);
});

test('A4: no net-weight or discrepancy percentage column is stored anywhere', async () => {
  const cols = await queryRows<{ table_name: string; column_name: string }>(
    db,
    `SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = 'public'
        AND (column_name LIKE '%net_weight%' OR column_name LIKE '%discrepancy_pct%')
      ORDER BY 1, 2`,
  );
  assert.deepEqual(cols, []);
});

test('A5: no trip_status enum member was added', async () => {
  const rows = await queryRows<{ label: string }>(
    db,
    `SELECT e.enumlabel AS label FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
      WHERE t.typname = 'trip_status' ORDER BY e.enumsortorder`,
  );
  assert.deepEqual(rows.map((r) => r.label), [
    'scheduled',
    'en_route',
    'arrived',
    'completed',
    'cancelled',
    'disputed',
  ]);
});

/* ------------------------------------------------------------------------- */
/* B — electronic_confirmations                                              */
/* ------------------------------------------------------------------------- */

test('B1: electronic_confirmations has exactly the specified columns and no OTP storage', async () => {
  const cols = await queryRows<{ column_name: string; data_type: string; is_nullable: string }>(
    db,
    `SELECT column_name, data_type, is_nullable FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'electronic_confirmations'
      ORDER BY ordinal_position`,
  );
  assert.deepEqual(
    cols.map((c) => c.column_name),
    [
      'id',
      'trip_id',
      'confirmation_type',
      'decision',
      'confirmed_by',
      'challenge_id',
      'content_hash',
      'document_hashes',
      'ip_address',
      'device_summary',
      'confirmed_at',
    ],
  );

  const otp = await queryRows<{ column_name: string }>(
    db,
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'electronic_confirmations'
        AND (column_name ~ '(^|_)otp($|_)' OR column_name ~ '(^|_)code($|_)' OR column_name = 'otp')
      ORDER BY 1`,
  );
  assert.deepEqual(otp, [], 'no column may store a raw or consumed OTP');
});

test('B2: confirmation_type and decision only accept their allowed values', async () => {
  const chain = await preparedRelease();

  const badType = await run(
    `INSERT INTO public.electronic_confirmations
       (trip_id, confirmation_type, decision, confirmed_by, challenge_id, content_hash)
     VALUES ($1, 'signature', 'accepted', $2, gen_random_uuid(), 'h')`,
    [chain.tripId, SHIPPER],
  );
  assertRejected(badType, '23514', 'electronic_confirmations_confirmation_type_check');

  const badDecision = await run(
    `INSERT INTO public.electronic_confirmations
       (trip_id, confirmation_type, decision, confirmed_by, challenge_id, content_hash)
     VALUES ($1, 'delivery_confirmation', 'maybe', $2, gen_random_uuid(), 'h')`,
    [chain.tripId, SHIPPER],
  );
  assertRejected(badDecision, '23514', 'electronic_confirmations_decision_check');
});

test('B3: an empty content hash is refused', async () => {
  const chain = await preparedRelease();
  const out = await run(
    `INSERT INTO public.electronic_confirmations
       (trip_id, confirmation_type, decision, confirmed_by, challenge_id, content_hash)
     VALUES ($1, 'delivery_confirmation', 'accepted', $2, gen_random_uuid(), '')`,
    [chain.tripId, SHIPPER],
  );
  assertRejected(out, '23514', 'content_hash');
});

test('B4: a confirmation is append-only — UPDATE and DELETE are refused', async () => {
  const chain = await preparedRelease();
  const id = await addConfirmation(chain.tripId, 'delivery_confirmation', 'accepted');

  const update = await run(`UPDATE public.electronic_confirmations SET decision = 'rejected' WHERE id = $1`, [
    id,
  ]);
  assertRejected(update, 'P0004', 'electronic_confirmation_immutable');

  const del = await run(`DELETE FROM public.electronic_confirmations WHERE id = $1`, [id]);
  assertRejected(del, 'P0004', 'electronic_confirmation_immutable');
});

test('B5: document_hashes defaults to an empty array', async () => {
  const chain = await preparedRelease();
  const id = assertOk(
    await run(
      `INSERT INTO public.electronic_confirmations
         (trip_id, confirmation_type, decision, confirmed_by, challenge_id, content_hash)
       VALUES ($1, 'weight_discrepancy_confirmation', 'rejected', $2, gen_random_uuid(), 'h')
       RETURNING id`,
      [chain.tripId, SHIPPER],
    ),
    'confirmation insert',
  );
  const rows = await queryRows<{ document_hashes: string[] }>(
    db,
    `SELECT document_hashes FROM public.electronic_confirmations WHERE id = $1`,
    [id],
  );
  assert.deepEqual(rows[0]!.document_hashes, []);
});

test('B6: RLS is enabled with owner/driver/staff read and owner-only insert, no UPDATE or DELETE policy', async () => {
  const rows = await queryRows<{ cmd: string; policyname: string }>(
    db,
    `SELECT cmd, policyname FROM pg_policies
      WHERE schemaname = 'public' AND tablename = 'electronic_confirmations' ORDER BY 1, 2`,
  );
  assert.deepEqual(rows.map((r) => `${r.cmd}:${r.policyname}`), [
    'INSERT:electronic_confirmations_insert_owner',
    'SELECT:electronic_confirmations_select_driver_own',
    'SELECT:electronic_confirmations_select_owner',
    'SELECT:electronic_confirmations_select_staff',
  ]);

  const rls = await queryRows<{ relrowsecurity: boolean }>(
    db,
    `SELECT relrowsecurity FROM pg_class WHERE oid = 'public.electronic_confirmations'::regclass`,
  );
  assert.equal(rls[0]!.relrowsecurity, true);
});

/* ------------------------------------------------------------------------- */
/* C — the confirmer guard                                                   */
/* ------------------------------------------------------------------------- */

test('C1: the load owner may file a confirmation for their own trip', async () => {
  const chain = await preparedRelease();
  const out = await runAs(
    SHIPPER,
    `INSERT INTO public.electronic_confirmations
       (trip_id, confirmation_type, decision, confirmed_by, challenge_id, content_hash)
     VALUES ($1, 'delivery_confirmation', 'accepted', $2, gen_random_uuid(), 'h') RETURNING id`,
    [chain.tripId, SHIPPER],
  );
  assert.equal(out.code, undefined, `owner confirm must pass: ${out.message}`);
});

test('C2: a different shipper cannot confirm another owner\'s trip', async () => {
  const chain = await preparedRelease();
  const out = await runAs(
    SHIPPER_TWO,
    `INSERT INTO public.electronic_confirmations
       (trip_id, confirmation_type, decision, confirmed_by, challenge_id, content_hash)
     VALUES ($1, 'delivery_confirmation', 'accepted', $2, gen_random_uuid(), 'h')`,
    [chain.tripId, SHIPPER_TWO],
  );
  assertRejected(out, '42501', 'confirmation_must_be_load_owner');
});

test('C3: the assigned driver cannot confirm on the shipper\'s behalf', async () => {
  const chain = await preparedRelease();
  const out = await runAs(
    DRIVER,
    `INSERT INTO public.electronic_confirmations
       (trip_id, confirmation_type, decision, confirmed_by, challenge_id, content_hash)
     VALUES ($1, 'delivery_confirmation', 'accepted', $2, gen_random_uuid(), 'h')`,
    [chain.tripId, DRIVER],
  );
  assertRejected(out, '42501', 'confirmation_must_be_load_owner');
});

test('C4: the owner cannot file a confirmation in someone else\'s name', async () => {
  const chain = await preparedRelease();
  const out = await runAs(
    SHIPPER,
    `INSERT INTO public.electronic_confirmations
       (trip_id, confirmation_type, decision, confirmed_by, challenge_id, content_hash)
     VALUES ($1, 'delivery_confirmation', 'accepted', $2, gen_random_uuid(), 'h')`,
    [chain.tripId, DRIVER],
  );
  assertRejected(out, '42501', 'confirmation_must_be_load_owner');
});

test('C5: the backend path is not blocked by the confirmer guard', async () => {
  const chain = await preparedRelease();
  const id = await addConfirmation(chain.tripId, 'delivery_confirmation', 'accepted');
  assert.ok(id, 'a backend confirmation must insert');
});

/* ------------------------------------------------------------------------- */
/* D — arbitration_rulings                                                   */
/* ------------------------------------------------------------------------- */

test('D1: arbitration_rulings has the specified columns and ruling values', async () => {
  const cols = await queryRows<{ column_name: string }>(
    db,
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'arbitration_rulings'
      ORDER BY ordinal_position`,
  );
  assert.deepEqual(
    cols.map((c) => c.column_name),
    ['id', 'trip_id', 'ruling', 'ruled_by', 'mfa_verified', 'reason', 'ruled_at'],
  );

  const chain = await preparedRelease();
  const bad = await addRuling(chain.tripId, 'release_maybe' as never);
  assertRejected(bad, '23514', 'arbitration_rulings_ruling_check');
});

test('D2: release_approved without MFA is refused by the table constraint', async () => {
  const chain = await preparedRelease();
  const out = await addRuling(chain.tripId, 'release_approved', false);
  assertRejected(out, '23514', 'arbitration_rulings_release_requires_mfa');
});

test('D3: an empty reason is refused', async () => {
  const chain = await preparedRelease();
  const out = await run(
    `INSERT INTO public.arbitration_rulings (trip_id, ruling, ruled_by, mfa_verified, reason)
     VALUES ($1, 'kept_in_dispute', $2, true, '')`,
    [chain.tripId, ARBITRATOR],
  );
  assertRejected(out, '23514', 'reason');
});

test('D4: a ruling is append-only — UPDATE and DELETE are refused', async () => {
  const chain = await preparedRelease();
  const id = assertOk(await addRuling(chain.tripId, 'kept_in_dispute'), 'ruling insert');

  const update = await run(`UPDATE public.arbitration_rulings SET reason = 'changed' WHERE id = $1`, [id]);
  assertRejected(update, 'P0004', 'arbitration_ruling_immutable');

  const del = await run(`DELETE FROM public.arbitration_rulings WHERE id = $1`, [id]);
  assertRejected(del, 'P0004', 'arbitration_ruling_immutable');
});

test('D5: only an active arbitrator or super admin may rule, and only in their own name', async () => {
  const chain = await preparedRelease();

  const driverOut = await runAs(
    DRIVER,
    `INSERT INTO public.arbitration_rulings (trip_id, ruling, ruled_by, mfa_verified, reason)
     VALUES ($1, 'release_approved', $2, true, 'driver says so') RETURNING id`,
    [chain.tripId, DRIVER],
  );
  assertRejected(driverOut, '42501', 'row-level security');

  const arbitratorOk = await runAs(
    ARBITRATOR,
    `INSERT INTO public.arbitration_rulings (trip_id, ruling, ruled_by, mfa_verified, reason)
     VALUES ($1, 'release_approved', $2, true, 'weight reviewed') RETURNING id`,
    [chain.tripId, ARBITRATOR],
  );
  assert.equal(arbitratorOk.code, undefined, `arbitrator ruling must pass: ${arbitratorOk.message}`);

  const forged = await runAs(
    ARBITRATOR,
    `INSERT INTO public.arbitration_rulings (trip_id, ruling, ruled_by, mfa_verified, reason)
     VALUES ($1, 'release_approved', $2, true, 'someone else') RETURNING id`,
    [chain.tripId, OPS],
  );
  assertRejected(forged, '42501', 'row-level security');
});

/* ------------------------------------------------------------------------- */
/* E — the release gate                                                      */
/* ------------------------------------------------------------------------- */

test('E1: a release without a delivery photo is refused', async () => {
  const chain = await preparedRelease();
  await addConfirmation(chain.tripId, 'delivery_confirmation', 'accepted');

  const out = await release(chain.escrowId);
  assertRejected(out, '23514', 'delivery_photo_required_before_release');
});

test('E2: a release without an accepted delivery confirmation is refused', async () => {
  const chain = await preparedRelease();
  await addDoc(chain.tripId, 'delivery_photo');

  const out = await release(chain.escrowId);
  assertRejected(out, '23514', 'delivery_confirmation_required_before_release');
});

test('E3: a rejected delivery confirmation does not unlock the release', async () => {
  const chain = await preparedRelease();
  await addDoc(chain.tripId, 'delivery_photo');
  await addConfirmation(chain.tripId, 'delivery_confirmation', 'rejected');

  const out = await release(chain.escrowId);
  assertRejected(out, '23514', 'delivery_confirmation_required_before_release');
});

test('E4: a required laden ticket that is missing blocks the release', async () => {
  const chain = await preparedRelease({ requiresLaden: true });
  await addDoc(chain.tripId, 'delivery_photo');
  await addConfirmation(chain.tripId, 'delivery_confirmation', 'accepted');
  await addDoc(chain.tripId, 'tare_weighbridge_ticket', 10000);

  const out = await release(chain.escrowId);
  assertRejected(out, '23514', 'laden_ticket_required_before_release');
});

test('E5: an optional laden ticket that is absent releases on delivery proof alone', async () => {
  const chain = await preparedRelease();
  await addDoc(chain.tripId, 'delivery_photo');
  await addConfirmation(chain.tripId, 'delivery_confirmation', 'accepted');

  assert.equal(assertOk(await release(chain.escrowId), 'release'), chain.escrowId);
  assert.equal(await tripWeightStatus(chain.tripId), 'not_applicable');
});

test('E6: a discrepancy within 5% releases normally', async () => {
  const chain = await preparedRelease();
  await addDoc(chain.tripId, 'delivery_photo');
  await addConfirmation(chain.tripId, 'delivery_confirmation', 'accepted');
  await addDoc(chain.tripId, 'tare_weighbridge_ticket', 10000);
  await addDoc(chain.tripId, 'laden_weighbridge_ticket', 30800); // net 20800 = 4% over 20000

  assert.equal(await reviewStatus(chain.tripId), 'within_tolerance');
  assert.equal(assertOk(await release(chain.escrowId), 'release'), chain.escrowId);
  assert.equal(await tripWeightStatus(chain.tripId), 'within_tolerance');
});

test('E7: a discrepancy beyond 5% with an accepted weight confirmation releases and flags', async () => {
  const chain = await preparedRelease();
  await addDoc(chain.tripId, 'delivery_photo');
  await addConfirmation(chain.tripId, 'delivery_confirmation', 'accepted');
  await addDoc(chain.tripId, 'tare_weighbridge_ticket', 10000);
  await addDoc(chain.tripId, 'laden_weighbridge_ticket', 35000); // net 25000 = 25% over
  await addConfirmation(chain.tripId, 'weight_discrepancy_confirmation', 'accepted');

  assert.equal(assertOk(await release(chain.escrowId), 'release'), chain.escrowId);
  assert.equal(await tripWeightStatus(chain.tripId), 'flagged_accepted');
});

test('E8: a rejected weight confirmation blocks the release and flags the trip', async () => {
  const chain = await preparedRelease();
  await addDoc(chain.tripId, 'delivery_photo');
  await addConfirmation(chain.tripId, 'delivery_confirmation', 'accepted');
  await addDoc(chain.tripId, 'tare_weighbridge_ticket', 10000);
  await addDoc(chain.tripId, 'laden_weighbridge_ticket', 35000);
  await addConfirmation(chain.tripId, 'weight_discrepancy_confirmation', 'rejected');

  const out = await release(chain.escrowId);
  assertRejected(out, '23514', 'weight_discrepancy_rejected_requires_dispute');
  assert.equal(await reviewStatus(chain.tripId), 'flagged_rejected');

  const escrow = await queryRows<{ escrow_status: string }>(
    db,
    `SELECT escrow_status FROM public.escrows WHERE id = $1`,
    [chain.escrowId],
  );
  assert.equal(escrow[0]!.escrow_status, 'locked_for_trip', 'the escrow must not move');
});

test('E9: a discrepancy beyond 5% with no confirmation stays pending', async () => {
  const chain = await preparedRelease();
  await addDoc(chain.tripId, 'delivery_photo');
  await addConfirmation(chain.tripId, 'delivery_confirmation', 'accepted');
  await addDoc(chain.tripId, 'tare_weighbridge_ticket', 10000);
  await addDoc(chain.tripId, 'laden_weighbridge_ticket', 35000);

  const out = await release(chain.escrowId);
  assertRejected(out, '23514', 'weight_discrepancy_pending_review');
  assert.equal(await reviewStatus(chain.tripId), 'flagged_pending');
});

test('E10: a disputed weight releases only with an MFA-backed release_approved ruling', async () => {
  const chain = await preparedRelease();
  await addDoc(chain.tripId, 'delivery_photo');
  await addConfirmation(chain.tripId, 'delivery_confirmation', 'accepted');
  await addDoc(chain.tripId, 'tare_weighbridge_ticket', 10000);
  await addDoc(chain.tripId, 'laden_weighbridge_ticket', 35000);
  await addConfirmation(chain.tripId, 'weight_discrepancy_confirmation', 'rejected');
  assert.ok(assertOk(await addRuling(chain.tripId, 'release_approved', true), 'ruling'));

  assert.equal(assertOk(await release(chain.escrowId), 'release'), chain.escrowId);
  assert.equal(await tripWeightStatus(chain.tripId), 'flagged_arbitrated');
});

test('E11: a kept_in_dispute ruling does not unlock the release', async () => {
  const chain = await preparedRelease();
  await addDoc(chain.tripId, 'delivery_photo');
  await addConfirmation(chain.tripId, 'delivery_confirmation', 'accepted');
  await addDoc(chain.tripId, 'tare_weighbridge_ticket', 10000);
  await addDoc(chain.tripId, 'laden_weighbridge_ticket', 35000);
  assert.ok(assertOk(await addRuling(chain.tripId, 'kept_in_dispute', true), 'ruling'));

  const out = await release(chain.escrowId);
  assertRejected(out, '23514', 'weight_discrepancy_pending_review');
});

test('E12: a successful release leaves the fare and ledger untouched', async () => {
  const chain = await preparedRelease();
  await addDoc(chain.tripId, 'delivery_photo');
  await addConfirmation(chain.tripId, 'delivery_confirmation', 'accepted');

  const before = await queryRows<Record<string, string>>(
    db,
    `SELECT gross_amount_irr::text AS gross, platform_fee_bps::text AS fee_bps,
            tax_bps::text AS tax_bps, platform_fee_irr::text AS fee, tax_on_fee_irr::text AS tax,
            net_driver_amount_irr::text AS net
       FROM public.escrows WHERE id = $1`,
    [chain.escrowId],
  );
  const ledgerBefore = await queryRows<{ n: number }>(db, `SELECT count(*)::int AS n FROM public.ledger_entries`);

  assert.equal(assertOk(await release(chain.escrowId), 'release'), chain.escrowId);

  const after = await queryRows<Record<string, string>>(
    db,
    `SELECT gross_amount_irr::text AS gross, platform_fee_bps::text AS fee_bps,
            tax_bps::text AS tax_bps, platform_fee_irr::text AS fee, tax_on_fee_irr::text AS tax,
            net_driver_amount_irr::text AS net
       FROM public.escrows WHERE id = $1`,
    [chain.escrowId],
  );
  const ledgerAfter = await queryRows<{ n: number }>(db, `SELECT count(*)::int AS n FROM public.ledger_entries`);

  assert.deepEqual(after[0], before[0], 'no money column may change on release');
  assert.equal(ledgerAfter[0]!.n, ledgerBefore[0]!.n, 'release must not write ledger entries');
});

/* ------------------------------------------------------------------------- */
/* F — regressions                                                           */
/* ------------------------------------------------------------------------- */

test('F1: releasing still requires a completed trip', async () => {
  const chain = await preparedRelease();
  await addDoc(chain.tripId, 'delivery_photo');
  await addConfirmation(chain.tripId, 'delivery_confirmation', 'accepted');
  assertOk(
    await run(`UPDATE public.trips SET trip_status = 'arrived', completed_at = NULL WHERE id = $1 RETURNING id`, [
      chain.tripId,
    ]),
    'back to arrived',
  );

  const out = await release(chain.escrowId);
  assertRejected(out, '42501', 'releasing an escrow requires a completed trip');
});

test('F2: a disputed escrow still cannot be released (no #11 branch was widened)', async () => {
  const chain = await preparedRelease();
  await addDoc(chain.tripId, 'delivery_photo');
  await addConfirmation(chain.tripId, 'delivery_confirmation', 'accepted');
  assertOk(
    await run(`UPDATE public.trips SET trip_status = 'disputed', completed_at = NULL, disputed_at = now(), dispute_reason = 'seed' WHERE id = $1 RETURNING id`, [
      chain.tripId,
    ]),
    'dispute the trip',
  );
  assertOk(
    await run(`UPDATE public.escrows SET escrow_status = 'disputed', dispute_reason = 'seed' WHERE id = $1 RETURNING id`, [
      chain.escrowId,
    ]),
    'dispute the escrow',
  );

  const out = await release(chain.escrowId);
  assertRejected(out, '42501', 'arbitrator ruling and verified MFA');
});

test('F3: illegal transitions are still refused with the #11 message', async () => {
  const chain = await preparedRelease();
  const out = await run(`UPDATE public.escrows SET escrow_status = 'refunded' WHERE id = $1`, [chain.escrowId]);
  assertRejected(out, '42501', 'illegal escrow transition');
});

test('F4: the release gate is not executable by PUBLIC', async () => {
  const rows = await queryRows<{ proname: string; acl: string | null }>(
    db,
    `SELECT p.proname, array_to_string(p.proacl, ' ') AS acl FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND p.proname IN ('tld_escrow_release_gate', 'tld_trip_weight_review')
      ORDER BY 1`,
  );
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.ok(row.acl, `${row.proname} must carry an explicit ACL`);
    assert.doesNotMatch(row.acl!, /(^| )=X\//, `${row.proname} must not grant EXECUTE to PUBLIC`);
  }
});
