import 'reflect-metadata';

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { before, test } from 'node:test';

import { PGlite } from '@electric-sql/pglite';
import { citext } from '@electric-sql/pglite/contrib/citext';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';

import { OFFER_COLUMNS } from './offers.contract.js';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..', '..', '..');
const migrationsDir = join(repoRoot, 'supabase', 'migrations');
const authStub = join(repoRoot, 'supabase', 'tests', 'helpers', 'auth-stub.sql');

/** Columns this module reads, with the type the DTO assumes for each. */
const EXPECTED_TYPES: Record<string, string> = {
  id: 'uuid',
  load_id: 'uuid',
  driver_id: 'uuid',
  vehicle_id: 'uuid',
  trailer_id: 'uuid',
  offer_status: 'USER-DEFINED',
  amount_irr: 'bigint',
  currency: 'USER-DEFINED',
  message: 'text',
  expires_at: 'timestamp with time zone',
  accepted_at: 'timestamp with time zone',
  closed_at: 'timestamp with time zone',
  created_at: 'timestamp with time zone',
  updated_at: 'timestamp with time zone',
};

let db: PGlite;

before(async () => {
  db = new PGlite({ extensions: { citext, pgcrypto } });
  await db.waitReady;
  await db.exec(readFileSync(authStub, 'utf8'));

  const files = readdirSync(migrationsDir)
    .filter((name) => name.endsWith('.sql'))
    .sort();

  for (const name of files) {
    await db.exec(readFileSync(join(migrationsDir, name), 'utf8'));
  }
});

test('every column the offers module selects exists with the expected type', async () => {
  const result = await db.query<{ column_name: string; data_type: string }>(
    `SELECT column_name, data_type FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'offers'`,
  );
  const actual = new Map(result.rows.map((row) => [row.column_name, row.data_type]));

  for (const column of OFFER_COLUMNS) {
    assert.ok(actual.has(column), `public.offers.${column} is gone; the select list must change`);
    assert.equal(actual.get(column), EXPECTED_TYPES[column], `public.offers.${column} type changed`);
  }
});

test('the offer status enum still has exactly the labels the API exposes', async () => {
  const result = await db.query<{ enumlabel: string }>(
    `SELECT e.enumlabel FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
      WHERE t.typname = 'offer_status' ORDER BY e.enumsortorder`,
  );

  assert.deepEqual(
    result.rows.map((row) => row.enumlabel),
    ['pending', 'accepted', 'rejected', 'withdrawn', 'expired'],
  );
});

test('one driver may hold only one live offer per load', async () => {
  const result = await db.query<{ count: string }>(
    `SELECT count(*)::text FROM pg_indexes
      WHERE schemaname = 'public' AND tablename = 'offers'
        AND indexname = 'offers_one_active_per_load_driver'`,
  );

  assert.equal(result.rows[0]?.count, '1', 'the duplicate-live-offer index is the API duplicate rule');
});

test('tld_accept_offer is a definer RPC with a pinned search_path and the documented result', async () => {
  const result = await db.query<{
    prosecdef: boolean;
    proconfig: string[] | null;
    result: string;
  }>(
    `SELECT p.prosecdef, p.proconfig, pg_get_function_result(p.oid) AS result
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname = 'tld_accept_offer'`,
  );

  const row = result.rows[0];

  assert.ok(row, 'public.tld_accept_offer(uuid) must exist');
  assert.equal(row.prosecdef, true);
  assert.ok((row.proconfig ?? []).some((setting) => setting.startsWith('search_path=')));
  assert.match(row.result, /offer_id/u);
  assert.match(row.result, /escrow_status/u);
});

test('only authenticated may execute the acceptance RPC', async () => {
  const result = await db.query<{ pub: boolean; auth: boolean }>(
    `SELECT has_function_privilege('public', 'public.tld_accept_offer(uuid)', 'EXECUTE') AS pub,
            has_function_privilege('authenticated', 'public.tld_accept_offer(uuid)', 'EXECUTE') AS auth`,
  );

  assert.equal(result.rows[0]?.pub, false);
  assert.equal(result.rows[0]?.auth, true);
});

test('the offers module never names the internal lease objects', async () => {
  const sources = readdirSync(here)
    .filter((name) => name.endsWith('.ts') && !name.endsWith('.spec.ts'))
    .map((name) => readFileSync(join(here, name), 'utf8'))
    .join('\n');

  assert.equal(sources.includes('tld_internal'), false, 'the lease schema is not the API\'s business');
  assert.equal(sources.includes('accept_offer_leases'), false);
});

/* ------------------------------------------------------------------------- */
/* Schema-drift guard: the identifiers the API depends on, read from the      */
/* catalog after Migrations #1-#19.                                           */
/* ------------------------------------------------------------------------- */

test('every loads column the API returns exists with the expected type', async () => {
  const expected: Record<string, string> = {
    id: 'uuid',
    shipper_id: 'uuid',
    load_status: 'USER-DEFINED',
    cargo_title: 'text',
    pickup_province: 'text',
    pickup_city: 'text',
    delivery_province: 'text',
    delivery_city: 'text',
    weight_kg: 'integer',
    amount_irr: 'bigint',
    currency: 'USER-DEFINED',
    posted_at: 'timestamp with time zone',
  };
  const result = await db.query<{ column_name: string; data_type: string }>(
    `SELECT column_name, data_type FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'loads'`,
  );
  const actual = new Map(result.rows.map((row) => [row.column_name, row.data_type]));

  for (const [column, type] of Object.entries(expected)) {
    assert.ok(actual.has(column), `public.loads.${column} is gone; the loads DTO must change`);
    assert.equal(actual.get(column), type, `public.loads.${column} type changed`);
  }
});

test('the matching-rule function the offers module relies on still exists', async () => {
  const result = await db.query<{ count: string }>(
    `SELECT count(*)::text FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname = 'tld_offer_matching_violation'`,
  );

  assert.ok(Number(result.rows[0]?.count) >= 1, 'tld_offer_matching_violation must still exist');
});

test('the acceptance RPC returns every column the acceptance DTO maps', async () => {
  const shape = await db.query<{ result: string }>(
    `SELECT pg_get_function_result(p.oid) AS result
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname = 'tld_accept_offer'`,
  );
  const result = shape.rows[0]?.result ?? '';

  for (const column of ['offer_id', 'load_id', 'trip_id', 'escrow_id', 'escrow_status']) {
    assert.match(result, new RegExp(`\\b${column}\\b`, 'u'), `the acceptance RPC no longer returns ${column}`);
  }

  assert.match(result, /escrow_status escrow_status/u, 'escrow_status must keep the escrow_status enum');
});

test('the trip and escrow identifiers in the acceptance DTO exist in the catalog', async () => {
  const result = await db.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name IN ('trips', 'escrows') ORDER BY table_name`,
  );

  assert.deepEqual(result.rows.map((row) => row.table_name), ['escrows', 'trips']);
});

test('Migration #19 constraint offers_amount_strictly_positive is present and validated', async () => {
  const result = await db.query<{ def: string; validated: boolean }>(
    `SELECT pg_get_constraintdef(oid) AS def, convalidated AS validated
       FROM pg_constraint
      WHERE conrelid = 'public.offers'::regclass AND conname = 'offers_amount_strictly_positive'`,
  );

  assert.equal(result.rows.length, 1, 'the positive-amount invariant must stay on public.offers');
  assert.match(result.rows[0]!.def, /amount_irr > 0/u);
  assert.equal(result.rows[0]!.validated, true);
});

test('the withdraw and reject transition is the row trigger, not the API', async () => {
  const result = await db.query<{ tgname: string }>(
    `SELECT t.tgname FROM pg_trigger t
      WHERE t.tgrelid = 'public.offers'::regclass AND NOT t.tgisinternal ORDER BY t.tgname`,
  );
  const names = result.rows.map((row) => row.tgname);

  assert.ok(names.includes('tld_offers_guard_write'), names.join(','));
});

/* ------------------------------------------------------------------------- */
/* Enforceability of the reject transition (Phase 3-C.1, STEP 4).             */
/* ------------------------------------------------------------------------- */

const SEED = '0d000000-0000-4000-8000-00000000';
const SHIPPER_A = `${SEED}01c1`;
const SHIPPER_B = `${SEED}01c2`;
const DRIVER = `${SEED}01d1`;
const SEED_VEHICLE = `${SEED}0221`;
const SEED_LOAD = `${SEED}0231`;
const REJECT_LOAD = `${SEED}0232`;
const PENDING_OFFER = `${SEED}0301`;
const ACCEPTED_OFFER = `${SEED}0302`;

async function seedRejectFixtures(): Promise<void> {
  await db.query(`INSERT INTO auth.users (id) VALUES ($1::uuid),($2::uuid),($3::uuid)`, [
    SHIPPER_A,
    SHIPPER_B,
    DRIVER,
  ]);
  await db.query(
    `INSERT INTO public.users (id, phone, role, role_status) VALUES
       ($1::uuid,'09120000101','individual_shipper','active'),
       ($2::uuid,'09120000102','individual_shipper','active'),
       ($3::uuid,'09120000103','driver','active')`,
    [SHIPPER_A, SHIPPER_B, DRIVER],
  );
  await db.query(
    `INSERT INTO public.kyc_records (user_id, kyc_status, reviewed_at) VALUES
       ($1::uuid,'approved',now()),($2::uuid,'approved',now())`,
    [SHIPPER_A, SHIPPER_B],
  );
  await db.query(`INSERT INTO public.kyc_records (user_id, kyc_status, reviewed_at) VALUES ($1::uuid,'approved',now())`, [DRIVER]);
  await db.query(
    `INSERT INTO public.vehicles (id, owner_id, vehicle_type, vehicle_status, plate_text, plate_normalized,
        plate_type, plate_background_color, vehicle_documents_verified, capacity_kg, body_type_code, freight_matching_enabled)
     VALUES ($1::uuid,$2::uuid,'truck_10w','approved','59ج22222','59ج22222','public','yellow',true,25000,'flatbed',true)`,
    [SEED_VEHICLE, DRIVER],
  );
  await db.query(
    `INSERT INTO public.loads (id, shipper_id, load_status, cargo_title, pickup_province, pickup_city,
        delivery_province, delivery_city, weight_kg, amount_irr, posted_at)
     VALUES ($1::uuid,$2::uuid,'posted','reject cargo','tehran','tehran','tabriz','tabriz',1000,2000000,now()),
            ($3::uuid,$2::uuid,'posted','accepted cargo','tehran','tehran','tabriz','tabriz',1000,2000000,now())`,
    [SEED_LOAD, SHIPPER_A, REJECT_LOAD],
  );
  await db.query(
    `INSERT INTO public.offers (id, load_id, driver_id, vehicle_id, offer_status, amount_irr, accepted_at)
     VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,'pending',2000000,NULL),
            ($5::uuid,$6::uuid,$3::uuid,$4::uuid,'accepted',2000000,now())`,
    [PENDING_OFFER, SEED_LOAD, DRIVER, SEED_VEHICLE, ACCEPTED_OFFER, REJECT_LOAD],
  );
}

async function asCaller<T>(userId: string, body: () => Promise<T>): Promise<T> {
  await db.exec('BEGIN');
  try {
    await db.query(`SELECT set_config('app.current_user_id', $1, true)`, [userId]);
    await db.exec('SET LOCAL ROLE authenticated');

    return await body();
  } finally {
    await db.exec('ROLLBACK');
  }
}

test('the database, not the API, sets closed_at on reject and refuses a client value', async () => {
  await seedRejectFixtures();

  const raw = await asCaller(SHIPPER_A, async () => {
    await db.exec('SAVEPOINT r');
    try {
      await db.query(
        `UPDATE public.offers SET offer_status='rejected', closed_at=now() WHERE id=$1::uuid`,
        [PENDING_OFFER],
      );

      return null;
    } catch (error) {
      await db.exec('ROLLBACK TO SAVEPOINT r');

      return error as { code?: string; message?: string };
    }
  });

  assert.equal(raw?.code, '42501');
  assert.match(raw?.message ?? '', /system-managed/u);

  const rows = await asCaller(SHIPPER_A, async () => {
    const updated = await db.query<{ id: string; closed_at: string | null }>(
      `UPDATE public.offers SET offer_status='rejected' WHERE id=$1::uuid RETURNING id, closed_at`,
      [PENDING_OFFER],
    );

    return updated.rows;
  });

  assert.equal(rows.length, 1);
  assert.notEqual(rows[0]!.closed_at, null);
});

test('only the load owner can reject: another shipper updates no rows', async () => {
  const otherShipper = await asCaller(SHIPPER_B, async () => {
    const updated = await db.query<{ id: string }>(
      `UPDATE public.offers SET offer_status='rejected' WHERE id=$1::uuid RETURNING id`,
      [PENDING_OFFER],
    );

    return updated.rows;
  });

  assert.equal(otherShipper.length, 0, 'RLS hides another shipper\'s offers');
});

test('an accepted offer cannot be rejected later', async () => {
  const rows = await asCaller(SHIPPER_A, async () => {
    const updated = await db.query<{ id: string }>(
      `UPDATE public.offers SET offer_status='rejected' WHERE id=$1::uuid RETURNING id`,
      [ACCEPTED_OFFER],
    );

    return updated.rows;
  });

  assert.equal(rows.length, 0);
});

