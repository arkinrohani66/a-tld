import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';

import type { PGlite } from '@electric-sql/pglite';

import { UserRole } from '@tld/contracts';
import {
  applyMigrations,
  applySqlFixture,
  createDatabase,
  listMigrations,
} from './helpers/pglite.js';

/**
 * Migration #19: offers.amount_irr must be strictly positive.
 *
 * engine: local in-process PGlite/WASM. The auth schema is a stub. This suite
 * proves the table invariant and that the surrounding guards are unchanged: a
 * zero-amount insert from an authenticated driver is refused by the new CHECK
 * (23514), not by a matching rule (42501), so a failure names the amount.
 */

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');
const migrationsDir = join(repoRoot, 'supabase', 'migrations');

const MIGRATION_19 = '20261209120000_offer_amount_positive.sql';

const MIGRATIONS = [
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
  '20261208150000_electronic_confirmation_release_gate.sql',
  '20261209090000_accept_offer.sql',
  MIGRATION_19,
];

/** #1 to #18 are frozen: this migration may not touch a byte of them. */
const FROZEN_HASHES: Record<string, string> = {
  '20261205172551_core_extensions_enums_and_helpers.sql':
    '2c342aa7ce34f3703fd8cc2b1c33a125b323f87001e0dd8c92deb00b42ebb3f7',
  '20261206080455_identity_roles_kyc.sql':
    'dcd7bda15742dd7d95a33efd42fda0ace899068794df696581693928a946d699',
  '20261206094818_fleet_vehicles_trailers.sql':
    '1a0c178e3919a251d4d735e2d66dee8381fb2f9bb43caaa0b7c05cb69891651c',
  '20261206102126_fleet_review_columns_and_guard_trigger.sql':
    '9b606e8e20454bb1f3abbaf5a090f0827279332266045d1c652a2f58d00c5c5b',
  '20261206122345_fleet_write_hardening.sql':
    'b6b19a8b1fdc835fcf59a44ce1cca78f3e16a19b627967455a4480d892c9408e',
  '20261206162001_loads.sql':
    '703260ce704c9b319509bcdf494b5a07234c4c44fc43f83c2a602bb6eff9ccff',
  '20261206191503_loads_hardening.sql':
    'd3e373027b183b81d736ef87fd9b157edd3b57ef76b5450fdf2f438edfdf89c4',
  '20261207002835_offers.sql':
    '575043bf8139e016b49ba7e52a541919e980f13d2deecb6cae1bb6cc037e0fd3',
  '20261207022705_offers_decision_hardening.sql':
    '37ff87b63b153ce28d6e0b60f8a18abdcd713c897f668bcb821d3b72b766c44b',
  '20261207090503_trips.sql':
    '5fe3598daaaf0fffe5c3a6541d9002e3ed451c8e0e11f7ebc955e255cbe32cd2',
  '20261207120000_escrow.sql':
    'e60078a6b3151494606bea48c2cef3219718228df02c719833e8d02919ddcd2e',
  '20261207150000_ledger.sql':
    '8f9edf6f72cdfcc5dc06580d10d72547dcc93cd0301cc7ed3d7a025f7ae695b8',
  '20261208090000_cargo_matching.sql':
    '2c9a8920f61f9279e51a957edf82061d147c4ed02f02c9c8d63b8de1402451de',
  '20261208120000_trailer_matching.sql':
    'a323998a5ad284c0d079d91acc4d109ad5c02c8f512e3c573f1ea0fd0c17949d',
  '20261208130000_shipment_docs.sql':
    'd4e38fe06421ba3baf23158a482548a7e9413c8b81c06655a336f1faab4cdca8',
  '20261208140000_shipment_docs_semantic_hardening.sql':
    '591ac606c74d2fba0accd60cd1418d2c1bd0097d441c09ec3d5ddf6837f785cf',
  '20261208150000_electronic_confirmation_release_gate.sql':
    '84ffb0c8567a4d1784259962aca74bef58f338a1cf982c25e12534c2fe00eea0',
  '20261209090000_accept_offer.sql':
    '8fb83daa6340ae000fa7a03e9b2bc7d86e419b6d3cb4c5017c756ba1ea6389db',
};

const DRIVER = '0d000000-0000-4000-8000-000000000011';
const OTHER_DRIVER = '0d000000-0000-4000-8000-000000000012';
const SHIPPER = '0d000000-0000-4000-8000-000000000013';
const OPS = '0d000000-0000-4000-8000-000000000015';
const TEST_ROLE = 'authenticated';

const POSITIVE_CHECK = 'offers_amount_strictly_positive';
const LEGACY_CHECK = 'offers_amount_nonnegative';

let db: PGlite;
let txDepth = 0;
let savepointSerial = 0;
let plateSerial = 0;

interface QueryOutcome {
  error: { code?: string; message?: string };
  count: number;
}

async function queryRows<T>(sql: string, params: unknown[] = []): Promise<T[]> {
  const result = await db.query<T>(sql, params);

  return result.rows;
}

async function column(sql: string, params: unknown[] = []): Promise<string | null> {
  const rows = await queryRows<Record<string, unknown>>(sql, params);
  const value = rows[0] ? Object.values(rows[0])[0] : null;

  return value === null || value === undefined ? null : String(value);
}

/**
 * Runs one statement with a savepoint. A raise aborts its transaction, so a case
 * that needs another statement after an expected 23514/42501 rolls back to the
 * savepoint first instead of failing with 25P02.
 */
async function run(sql: string, params: unknown[] = []): Promise<QueryOutcome> {
  const savepoint = `m19_run_${++savepointSerial}`;
  const opensTransaction = txDepth === 0;

  if (opensTransaction) {
    await db.exec('BEGIN');
    txDepth += 1;
  }

  await db.exec(`SAVEPOINT ${savepoint}`);

  try {
    await db.query(sql, params);
    await db.exec(`RELEASE SAVEPOINT ${savepoint}`);

    return { error: {}, count: 1 };
  } catch (error) {
    const failure = error as { code?: string; message?: string };
    await db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);

    return { error: failure, count: 0 };
  } finally {
    if (opensTransaction) {
      await db.exec('ROLLBACK');
      txDepth -= 1;
    }
  }
}

async function inTransaction(operation: () => Promise<void>): Promise<void> {
  await db.exec('BEGIN');
  txDepth += 1;

  try {
    await operation();
    await db.exec('ROLLBACK');
  } catch (error) {
    await db.exec('ROLLBACK');
    throw error;
  } finally {
    txDepth -= 1;
  }
}

async function actAs(userId: string, operation: () => Promise<void>): Promise<void> {
  await db.query(`SELECT set_config('app.current_user_id', $1, true)`, [userId]);
  await db.exec(`SET LOCAL ROLE ${TEST_ROLE}`);

  const savepoint = `m19_act_${++savepointSerial}`;
  await db.exec(`SAVEPOINT ${savepoint}`);

  try {
    await operation();
    await db.exec(`RELEASE SAVEPOINT ${savepoint}`);
  } catch (error) {
    await db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
    throw error;
  } finally {
    await db.exec('RESET ROLE');
  }
}

function sha256OfMigration(name: string): string {
  return createHash('sha256')
    .update(readFileSync(join(migrationsDir, name)))
    .digest('hex');
}

/* ------------------------------------------------------------------------- */
/* Seeds                                                                       */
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
    `INSERT INTO public.kyc_records (user_id, kyc_status, reviewed_at) VALUES ($1, 'approved', now())`,
    [userId],
  );
}

/** Owner-context vehicle insert, so the #13 activation guard bypasses. */
async function insertVehicle(owner: string, capacityKg = 25000): Promise<string> {
  plateSerial += 1;
  const plate = `77ع${String(plateSerial).padStart(5, '0')}`;
  const rows = await queryRows<{ id: string }>(
    `INSERT INTO public.vehicles
       (owner_id, vehicle_type, vehicle_status, plate_text, plate_normalized,
        plate_type, plate_background_color, vehicle_documents_verified,
        capacity_kg, body_type_code, freight_matching_enabled, reviewed_by, reviewed_at)
     VALUES ($1, 'truck_10w', 'approved', $2, $3, 'public', 'yellow', true,
             $4, 'flatbed', true, $5, now())
     RETURNING id`,
    [owner, plate, plate.toUpperCase(), capacityKg, OPS],
  );
  const id = rows[0]?.id;
  assert.ok(id, 'seed vehicle insert must return an id');

  return id;
}

async function insertLoad(shipper: string): Promise<string> {
  const rows = await queryRows<{ id: string }>(
    `INSERT INTO public.loads
       (shipper_id, load_status, cargo_title, pickup_province, pickup_city,
        delivery_province, delivery_city, weight_kg, amount_irr, posted_at)
     VALUES ($1, 'posted', 'amount invariant cargo', 'tehran', 'tehran', 'tabriz', 'tabriz',
             1000, 2000000, now())
     RETURNING id`,
    [shipper],
  );
  const id = rows[0]?.id;
  assert.ok(id, 'seed load insert must return an id');

  return id;
}

/**
 * Inserts an offer as an authenticated driver, the way a client would: the
 * amount is a SQL literal so -1, 0, bigint max and bigint overflow all reach the
 * table as written.
 */
async function insertOfferAs(
  userId: string,
  loadId: string,
  vehicleId: string,
  amountLiteral: string,
  driverId = userId,
): Promise<QueryOutcome> {
  let outcome: QueryOutcome = { error: {}, count: 0 };

  await inTransaction(async () => {
    await actAs(userId, async () => {
      outcome = await run(
        `INSERT INTO public.offers (load_id, driver_id, vehicle_id, amount_irr)
         VALUES ($1, $2, $3, ${amountLiteral})`,
        [loadId, driverId, vehicleId],
      );
    });
  });

  return outcome;
}

/* ------------------------------------------------------------------------- */
/* Setup                                                                       */
/* ------------------------------------------------------------------------- */

before(async () => {
  db = await createDatabase();
  await applySqlFixture(db, 'auth-stub.sql');
  const applied = await applyMigrations(db, { only: [...MIGRATIONS] });
  assert.deepEqual(applied, MIGRATIONS, 'the suite database must apply Migrations #1 to #19 in order');

  await insertUser(DRIVER, '09120000511', UserRole.DRIVER);
  await insertUser(OTHER_DRIVER, '09120000512', UserRole.DRIVER);
  await insertUser(SHIPPER, '09120000513', UserRole.INDIVIDUAL_SHIPPER);
  await insertUser(OPS, '09120000515', UserRole.OPS_ADMIN);

  await insertApprovedKyc(DRIVER);
  await insertApprovedKyc(OTHER_DRIVER);
  await insertApprovedKyc(SHIPPER);

  await db.exec(`GRANT USAGE ON SCHEMA public TO ${TEST_ROLE};
    GRANT SELECT, INSERT, UPDATE ON public.loads TO ${TEST_ROLE};
    GRANT SELECT, INSERT, UPDATE ON public.offers TO ${TEST_ROLE};
    GRANT SELECT ON public.trips TO ${TEST_ROLE};
    GRANT SELECT ON public.escrows TO ${TEST_ROLE};
    GRANT SELECT ON public.ledger_entries TO ${TEST_ROLE};
    GRANT SELECT ON public.ledger_transactions TO ${TEST_ROLE};`);
});

after(async () => {
  await db.close();
});

/* ------------------------------------------------------------------------- */
/* Group A: the migration and its constraint                                   */
/* ------------------------------------------------------------------------- */

test('A1: Migration #19 is the file added after #18, and #1-#18 keep their names', async () => {
  const available = listMigrations();

  assert.ok(available.length >= 19, 'at least nineteen migrations exist');
  assert.deepEqual(available.slice(0, 18), MIGRATIONS.slice(0, 18), 'Migrations #1 to #18 are untouched');
  assert.equal(available[18], MIGRATION_19, 'the new migration sorts after #18');
});

test('A2: the positive-amount CHECK exists, is validated, and the legacy #8 CHECK is left in place', async () => {
  const constraints = await queryRows<{ conname: string; def: string; convalidated: boolean }>(
    `SELECT conname, pg_get_constraintdef(oid) AS def, convalidated
       FROM pg_constraint
      WHERE conrelid = 'public.offers'::regclass AND contype = 'c'
      ORDER BY conname`,
  );
  const byName = new Map(constraints.map((row) => [row.conname, row]));

  assert.ok(byName.has(POSITIVE_CHECK), 'the new CHECK must be in pg_constraint');
  assert.match(byName.get(POSITIVE_CHECK)?.def ?? '', /CHECK \(\(amount_irr > 0\)\)/u);
  assert.equal(byName.get(POSITIVE_CHECK)?.convalidated, true, 'the CHECK must be VALIDATED, never NOT VALID');

  assert.ok(byName.has(LEGACY_CHECK), '#8 offers_amount_nonnegative stays');
  assert.match(byName.get(LEGACY_CHECK)?.def ?? '', /amount_irr >= 0/u);
});

test('A3: #1-#18 are byte-identical to their frozen hashes and #19 has one', () => {
  for (const name of MIGRATIONS.slice(0, 18)) {
    assert.equal(sha256OfMigration(name), FROZEN_HASHES[name], `${name} must keep its frozen hash`);
  }
  assert.match(sha256OfMigration(MIGRATION_19), /^[0-9a-f]{64}$/u, 'Migration #19 must exist and hash');
});

/* ------------------------------------------------------------------------- */
/* Group B: the amount, inserted the way a client does it                      */
/* ------------------------------------------------------------------------- */

test('B1: amount = 1 is accepted by an authenticated driver with otherwise valid records', async () => {
  const vehicle = await insertVehicle(DRIVER);
  const load = await insertLoad(SHIPPER);

  const outcome = await insertOfferAs(DRIVER, load, vehicle, '1');
  assert.equal(outcome.error.code, undefined, JSON.stringify(outcome.error));
  assert.equal(outcome.count, 1);

  // Persist once for real, then prove the row is readable and priced at 1.
  await db.query(
    `INSERT INTO public.offers (load_id, driver_id, vehicle_id, amount_irr) VALUES ($1, $2, $3, 1)`,
    [load, DRIVER, vehicle],
  );
  assert.equal(await column(`SELECT amount_irr FROM public.offers WHERE load_id = $1`, [load]), '1');
  await db.query(`DELETE FROM public.offers WHERE load_id = $1`, [load]);
});

test('B2: amount = 0 is refused with 23514 and names the strictly-positive constraint', async () => {
  const vehicle = await insertVehicle(DRIVER);
  const load = await insertLoad(SHIPPER);

  const outcome = await insertOfferAs(DRIVER, load, vehicle, '0');
  assert.equal(outcome.count, 0);
  assert.equal(outcome.error.code, '23514');
  assert.match(outcome.error.message ?? '', new RegExp(POSITIVE_CHECK, 'u'));
});

test('B3: amount = -1 is still refused with 23514', async () => {
  const vehicle = await insertVehicle(DRIVER);
  const load = await insertLoad(SHIPPER);

  const outcome = await insertOfferAs(DRIVER, load, vehicle, '-1');
  assert.equal(outcome.count, 0);
  assert.equal(outcome.error.code, '23514');
  assert.match(outcome.error.message ?? '', /check constraint "offers_amount_(nonnegative|strictly_positive)"/u);
});

test('B4: bigint max (9223372036854775807) is accepted', async () => {
  const vehicle = await insertVehicle(DRIVER);
  const load = await insertLoad(SHIPPER);

  const outcome = await insertOfferAs(DRIVER, load, vehicle, '9223372036854775807');
  assert.equal(outcome.error.code, undefined, JSON.stringify(outcome.error));
  assert.equal(outcome.count, 1);
});

test('B5: a value above bigint is refused before the CHECK, with 22003', async () => {
  const vehicle = await insertVehicle(DRIVER);
  const load = await insertLoad(SHIPPER);

  const outcome = await insertOfferAs(DRIVER, load, vehicle, '9223372036854775808');
  assert.equal(outcome.count, 0);
  assert.equal(outcome.error.code, '22003');
});

test('B6: an UPDATE from a positive amount to zero is refused with 23514', async () => {
  const vehicle = await insertVehicle(DRIVER);
  const load = await insertLoad(SHIPPER);
  const offer = await queryRows<{ id: string }>(
    `INSERT INTO public.offers (load_id, driver_id, vehicle_id, amount_irr)
     VALUES ($1, $2, $3, 5000000) RETURNING id`,
    [load, DRIVER, vehicle],
  );

  const outcome = await run(`UPDATE public.offers SET amount_irr = 0 WHERE id = $1`, [offer[0]!.id]);
  assert.equal(outcome.count, 0);
  assert.equal(outcome.error.code, '23514');
  assert.match(outcome.error.message ?? '', new RegExp(POSITIVE_CHECK, 'u'));
});

test('B7: the RLS write policies and the matching guard still stand', async () => {
  const policies = await queryRows<{ policyname: string; cmd: string; with_check: string | null }>(
    `SELECT policyname, cmd, with_check FROM pg_policies
      WHERE schemaname = 'public' AND tablename = 'offers' AND cmd IN ('INSERT', 'UPDATE')
      ORDER BY policyname`,
  );
  assert.ok(policies.length >= 2, 'offers keeps INSERT and UPDATE policies');
  assert.ok(
    policies.some((p) => (p.with_check ?? '').includes('auth.uid()')),
    'the INSERT policy still binds driver_id to auth.uid()',
  );

  const vehicle = await insertVehicle(DRIVER);
  const load = await insertLoad(SHIPPER);

  // Another driver claiming this driver's identity is refused by the guard/RLS.
  const impersonation = await insertOfferAs(OTHER_DRIVER, load, vehicle, '5000000', DRIVER);
  assert.equal(impersonation.count, 0);
  assert.equal(impersonation.error.code, '42501');

  // A valid amount with an incompatible vehicle is refused by the matching guard,
  // so an amount failure and a matching failure stay distinguishable.
  const smallVehicle = await insertVehicle(DRIVER, 500);
  const matching = await insertOfferAs(DRIVER, load, smallVehicle, '5000000');
  assert.equal(matching.count, 0);
  assert.equal(matching.error.code, '42501');
  assert.match(matching.error.message ?? '', /vehicle_capacity_insufficient/u);
});

/* ------------------------------------------------------------------------- */
/* Group C: replay and untouched neighbours                                    */
/* ------------------------------------------------------------------------- */

test('C1: applying Migration #19 a second time succeeds and leaves one constraint', async () => {
  const sql = readFileSync(join(migrationsDir, MIGRATION_19), 'utf8');
  await db.exec(sql);

  const count = await column(
    `SELECT count(*) FROM pg_constraint WHERE conrelid = 'public.offers'::regclass AND conname = $1`,
    [POSITIVE_CHECK],
  );
  assert.equal(count, '1');

  const validated = await column(
    `SELECT convalidated FROM pg_constraint WHERE conrelid = 'public.offers'::regclass AND conname = $1`,
    [POSITIVE_CHECK],
  );
  assert.equal(validated, 'true');
});

test('C2: a successful offer insert writes no trip, escrow or ledger row', async () => {
  const vehicle = await insertVehicle(DRIVER);
  const load = await insertLoad(SHIPPER);

  const counts = async () =>
    ({
      trips: await column(`SELECT count(*) FROM public.trips`),
      escrows: await column(`SELECT count(*) FROM public.escrows`),
      ledgerTransactions: await column(`SELECT count(*) FROM public.ledger_transactions`),
      ledgerEntries: await column(`SELECT count(*) FROM public.ledger_entries`),
    }) as const;

  const before = await counts();
  const outcome = await insertOfferAs(DRIVER, load, vehicle, '5000000');
  const afterCounts = await counts();

  assert.equal(outcome.error.code, undefined, JSON.stringify(outcome.error));
  assert.deepEqual(afterCounts, before);
});
