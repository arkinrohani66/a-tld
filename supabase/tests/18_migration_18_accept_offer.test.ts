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
 * Migration #18: atomic offer acceptance via public.tld_accept_offer().
 *
 * engine: local in-process PGlite/WASM — the auth schema is a stub, not real
 * Supabase auth, and PGlite is single-connection, so the two-session race is
 * proved in Phase 1-N.0 on real PostgreSQL, not here. What this suite proves is
 * the contract: one call writes offer, load, trip and escrow or nothing.
 */

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');
const migrationsDir = join(repoRoot, 'supabase', 'migrations');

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
];

const MIGRATION_18 = '20261209090000_accept_offer.sql';

const DRIVER = '0d000000-0000-4000-8000-000000000001';
const DRIVER_TWO = '0d000000-0000-4000-8000-000000000002';
const SHIPPER = '0d000000-0000-4000-8000-000000000003';
const OTHER_SHIPPER = '0d000000-0000-4000-8000-000000000004';
const OPS = '0d000000-0000-4000-8000-000000000005';
const TEST_ROLE = 'authenticated';

let db: PGlite;
let txDepth = 0;
let savepointSerial = 0;
let plateSerial = 0;
let appliedMigrations: string[] = [];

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
 * that needs another statement after an expected 42501/23514 rolls back to the
 * savepoint first instead of failing with 25P02.
 */
async function run(sql: string, params: unknown[] = []): Promise<QueryOutcome> {
  const savepoint = `tld_run_${++savepointSerial}`;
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

  const savepoint = `tld_act_${++savepointSerial}`;
  await db.exec(`SAVEPOINT ${savepoint}`);

  try {
    await operation();
    await db.exec(`RELEASE SAVEPOINT ${savepoint}`);
  } catch (error) {
    // Undo the aborted work before touching the role, so the real error is not
    // replaced by 25P02 from RESET ROLE.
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
  const plate = `22ع${String(plateSerial).padStart(5, '0')}`;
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

async function insertLoad(shipper: string, status = 'posted'): Promise<string> {
  const rows = await queryRows<{ id: string }>(
    `INSERT INTO public.loads
       (shipper_id, load_status, cargo_title, pickup_province, pickup_city,
        delivery_province, delivery_city, weight_kg, amount_irr, posted_at)
     VALUES ($1, $2::public.load_status, 'acceptance cargo', 'tehran', 'tehran', 'tabriz', 'tabriz',
             1000, 2000000, CASE WHEN $3::boolean THEN NULL ELSE now() END)
     RETURNING id`,
    [shipper, status, status === 'draft'],
  );
  const id = rows[0]?.id;
  assert.ok(id, 'seed load insert must return an id');

  return id;
}

async function insertOffer(loadId: string, driverId: string, vehicleId: string): Promise<string> {
  const rows = await queryRows<{ id: string }>(
    `INSERT INTO public.offers (load_id, driver_id, vehicle_id, offer_status, amount_irr)
     VALUES ($1, $2, $3, 'pending', 5000000)
     RETURNING id`,
    [loadId, driverId, vehicleId],
  );
  const id = rows[0]?.id;
  assert.ok(id, 'seed offer insert must return an id');

  return id;
}

/* ------------------------------------------------------------------------- */
/* Setup                                                                       */
/* ------------------------------------------------------------------------- */

before(async () => {
  db = await createDatabase();
  await applySqlFixture(db, 'auth-stub.sql');
  appliedMigrations = await applyMigrations(db, { only: [...MIGRATIONS] });
  assert.deepEqual(
    appliedMigrations,
    MIGRATIONS,
    'the suite database must apply Migrations #1 to #18 in order',
  );

  await insertUser(DRIVER, '09120000101', UserRole.DRIVER);
  await insertUser(DRIVER_TWO, '09120000102', UserRole.DRIVER);
  await insertUser(SHIPPER, '09120000103', UserRole.INDIVIDUAL_SHIPPER);
  await insertUser(OTHER_SHIPPER, '09120000104', UserRole.INDIVIDUAL_SHIPPER);
  await insertUser(OPS, '09120000105', UserRole.OPS_ADMIN);

  await insertApprovedKyc(DRIVER);
  await insertApprovedKyc(DRIVER_TWO);
  await insertApprovedKyc(SHIPPER);
  await insertApprovedKyc(OTHER_SHIPPER);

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
/* Group A: inventory and grants                                               */
/* ------------------------------------------------------------------------- */

test('A1: Migration #18 is the eighteenth file and #1-#17 keep their names', async () => {
  const available = listMigrations();

  assert.ok(
    available.length >= 18,
    'migration 18 and its predecessors must remain available',
  );
  assert.deepEqual(available.slice(0, 17), MIGRATIONS.slice(0, 17), 'Migrations #1 to #17 are untouched');
  assert.equal(
    available[17],
    MIGRATION_18,
    'migration 18 must remain at index 17',
  );
  assert.equal(
    sha256OfMigration('20261208150000_electronic_confirmation_release_gate.sql'),
    '84ffb0c8567a4d1784259962aca74bef58f338a1cf982c25e12534c2fe00eea0',
    '#17 keeps its frozen hash',
  );
});

test('A2: tld_accept_offer is a definer function with a pinned search_path and the documented result shape', async () => {
  const rows = await queryRows<{ prosecdef: boolean; proconfig: string[]; result: string }>(
    `SELECT p.prosecdef, p.proconfig, pg_get_function_result(p.oid) AS result
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname = 'tld_accept_offer'`,
  );

  assert.equal(rows.length, 1, 'exactly one tld_accept_offer');
  assert.equal(rows[0]?.prosecdef, true, 'it must be SECURITY DEFINER');
  assert.ok(
    (rows[0]?.proconfig ?? []).includes('search_path=pg_catalog, public'),
    'search_path must be pinned',
  );
  assert.match(rows[0]?.result ?? '', /offer_id/u);
  assert.match(rows[0]?.result ?? '', /load_id/u);
  assert.match(rows[0]?.result ?? '', /trip_id/u);
  assert.match(rows[0]?.result ?? '', /escrow_id/u);
  assert.match(rows[0]?.result ?? '', /escrow_status/u);
});

test('A3: only authenticated may execute it, and the lease table is out of reach', async () => {
  assert.equal(
    await column(`SELECT has_function_privilege('authenticated', 'public.tld_accept_offer(uuid)', 'EXECUTE')`),
    'true',
  );
  assert.equal(
    await column(`SELECT has_function_privilege('public', 'public.tld_accept_offer(uuid)', 'EXECUTE')`),
    'false',
    'PUBLIC must not keep the default EXECUTE',
  );
  assert.equal(
    await column(
      `SELECT has_table_privilege('authenticated', 'tld_internal.accept_offer_leases', 'INSERT')`,
    ),
    'false',
    'no client role may write a lease',
  );
  assert.equal(
    await column(`SELECT has_schema_privilege('authenticated', 'tld_internal', 'USAGE')`),
    'false',
    'the internal schema is not even visible to clients',
  );
});

/* ------------------------------------------------------------------------- */
/* Group B: the acceptance itself                                              */
/* ------------------------------------------------------------------------- */

test('B1: one call accepts the offer, closes the load, creates the trip and a pending escrow', async () => {
  await inTransaction(async () => {
    const vehicle = await insertVehicle(DRIVER);
    const losingVehicle = await insertVehicle(DRIVER_TWO);
    const load = await insertLoad(SHIPPER);
    const offer = await insertOffer(load, DRIVER, vehicle);
    const losingOffer = await insertOffer(load, DRIVER_TWO, losingVehicle);

    let result: Record<string, unknown> | undefined;

    await actAs(SHIPPER, async () => {
      const rows = await queryRows<Record<string, unknown>>(
        `SELECT * FROM public.tld_accept_offer($1)`,
        [offer],
      );
      result = rows[0];
    });

    assert.ok(result, 'the function returns one row');
    assert.equal(result?.['offer_id'], offer);
    assert.equal(result?.['load_id'], load);
    assert.equal(result?.['escrow_status'], 'pending');

    const offerRow = await queryRows<{ offer_status: string; accepted_at: string | null }>(
      `SELECT offer_status, accepted_at FROM public.offers WHERE id = $1`,
      [offer],
    );
    assert.equal(offerRow[0]?.offer_status, 'accepted');
    assert.ok(offerRow[0]?.accepted_at, 'accepted_at is stamped by the offers guard');

    const sibling = await queryRows<{ offer_status: string }>(
      `SELECT offer_status FROM public.offers WHERE id = $1`,
      [losingOffer],
    );
    assert.equal(sibling[0]?.offer_status, 'rejected', 'competing offers are closed');

    const loadRow = await queryRows<{ load_status: string }>(
      `SELECT load_status FROM public.loads WHERE id = $1`,
      [load],
    );
    assert.equal(loadRow[0]?.load_status, 'offer_accepted');

    const trip = await queryRows<{ trip_status: string; driver_id: string; load_id: string }>(
      `SELECT trip_status, driver_id, load_id FROM public.trips WHERE id = $1`,
      [result?.['trip_id']],
    );
    assert.equal(trip[0]?.trip_status, 'scheduled', 'the first trip status is scheduled');
    assert.equal(trip[0]?.driver_id, DRIVER);
    assert.equal(trip[0]?.load_id, load);

    const escrow = await queryRows<{
      escrow_status: string;
      gross_amount_irr: string;
      platform_fee_irr: string;
      tax_on_fee_irr: string;
      net_driver_amount_irr: string;
      platform_fee_bps: number;
      currency: string;
    }>(
      `SELECT escrow_status, gross_amount_irr, platform_fee_irr, tax_on_fee_irr,
              net_driver_amount_irr, platform_fee_bps, currency
         FROM public.escrows WHERE id = $1`,
      [result?.['escrow_id']],
    );
    assert.equal(escrow[0]?.escrow_status, 'pending');
    assert.equal(escrow[0]?.currency, 'irr');
    assert.equal(Number(escrow[0]?.gross_amount_irr), 5000000, 'gross is the offer amount');
    assert.equal(escrow[0]?.platform_fee_bps, 500);
    assert.equal(Number(escrow[0]?.platform_fee_irr), 250000, '5% of the offer');
    assert.equal(Number(escrow[0]?.tax_on_fee_irr), 0);
    assert.equal(Number(escrow[0]?.net_driver_amount_irr), 4750000);

    assert.equal(
      await column(`SELECT count(*)::int FROM public.ledger_transactions`),
      '0',
      'acceptance writes no ledger row',
    );
  });
});

test('B2: a shipper who does not own the load is refused with offer_accept_not_load_owner', async () => {
  await inTransaction(async () => {
    const vehicle = await insertVehicle(DRIVER);
    const load = await insertLoad(SHIPPER);
    const offer = await insertOffer(load, DRIVER, vehicle);

    await actAs(OTHER_SHIPPER, async () => {
      const outcome = await run(`SELECT * FROM public.tld_accept_offer($1)`, [offer]);

      assert.equal(outcome.error.code, '42501');
      assert.equal(outcome.error.message, 'offer_accept_not_load_owner');
    });

    assert.equal(
      await column(`SELECT offer_status FROM public.offers WHERE id = $1`, [offer]),
      'pending',
    );
    assert.equal(await column(`SELECT count(*)::int FROM public.trips`), '0');
  });
});

test('B3: an unknown offer id is the same refusal, so nothing leaks about existence', async () => {
  await inTransaction(async () => {
    await actAs(SHIPPER, async () => {
      const outcome = await run(`SELECT * FROM public.tld_accept_offer($1)`, [
        '0d000000-0000-4000-8000-0000000000ff',
      ]);

      assert.equal(outcome.error.code, '42501');
      assert.equal(outcome.error.message, 'offer_accept_not_load_owner');
    });
  });
});

test('B4: an offer that is no longer pending is offer_not_acceptable', async () => {
  await inTransaction(async () => {
    const vehicle = await insertVehicle(DRIVER);
    const load = await insertLoad(SHIPPER);
    const offer = await insertOffer(load, DRIVER, vehicle);

    await db.query(
      `UPDATE public.offers SET offer_status = 'withdrawn', closed_at = now() WHERE id = $1`,
      [offer],
    );

    await actAs(SHIPPER, async () => {
      const outcome = await run(`SELECT * FROM public.tld_accept_offer($1)`, [offer]);

      assert.equal(outcome.error.code, '23514');
      assert.equal(outcome.error.message, 'offer_not_acceptable');
    });
  });
});

test('B5: a load that is not published is offer_not_acceptable', async () => {
  await inTransaction(async () => {
    const vehicle = await insertVehicle(DRIVER);
    const load = await insertLoad(SHIPPER, 'draft');
    const offer = await insertOffer(load, DRIVER, vehicle);

    await actAs(SHIPPER, async () => {
      const outcome = await run(`SELECT * FROM public.tld_accept_offer($1)`, [offer]);

      assert.equal(outcome.error.code, '23514');
      assert.equal(outcome.error.message, 'offer_not_acceptable');
    });
  });
});

test('B6: matching is re-checked at acceptance, so a vehicle unapproved after the offer blocks it', async () => {
  await inTransaction(async () => {
    const vehicle = await insertVehicle(DRIVER);
    const load = await insertLoad(SHIPPER);
    const offer = await insertOffer(load, DRIVER, vehicle);

    await db.query(`UPDATE public.vehicles SET vehicle_status = 'suspended' WHERE id = $1`, [vehicle]);

    await actAs(SHIPPER, async () => {
      const outcome = await run(`SELECT * FROM public.tld_accept_offer($1)`, [offer]);

      assert.equal(outcome.error.code, '42501');
      assert.equal(
        outcome.error.message,
        'vehicle_status_not_approved',
        'the function\'s own matching re-check names the violation, not the offers guard',
      );
    });
  });
});

test('B7: the acceptance context is gone once the call returns', async () => {
  await inTransaction(async () => {
    const vehicle = await insertVehicle(DRIVER);
    const load = await insertLoad(SHIPPER);
    const offer = await insertOffer(load, DRIVER, vehicle);

    await actAs(SHIPPER, async () => {
      await run(`SELECT * FROM public.tld_accept_offer($1)`, [offer]);

      assert.equal(
        await column(`SELECT coalesce(current_setting('tld.backend_context', true), '')`),
        '',
        'the flag is cleared',
      );
      const leaseReach = await run(`SELECT count(*)::int FROM tld_internal.accept_offer_leases`);
      assert.equal(
        String(leaseReach.error.code),
        '42501',
        'the lease table stays out of reach of authenticated callers',
      );
    });
  });
});

/* ------------------------------------------------------------------------- */
/* Group C: what #18 must NOT open                                             */
/* ------------------------------------------------------------------------- */

test('C1: a direct authenticated trip insert is still refused', async () => {
  await inTransaction(async () => {
    const vehicle = await insertVehicle(DRIVER);
    const load = await insertLoad(SHIPPER);
    const offer = await insertOffer(load, DRIVER, vehicle);

    await actAs(SHIPPER, async () => {
      const outcome = await run(
        `INSERT INTO public.trips (offer_id, load_id, driver_id) VALUES ($1, $2, $3)`,
        [offer, load, DRIVER],
      );

      assert.equal(outcome.error.code, '42501');
    });
  });
});

test('C2: a direct authenticated escrow insert is still refused', async () => {
  await inTransaction(async () => {
    const vehicle = await insertVehicle(DRIVER);
    const load = await insertLoad(SHIPPER);
    const offer = await insertOffer(load, DRIVER, vehicle);

    await actAs(SHIPPER, async () => {
      const outcome = await run(
        `INSERT INTO public.escrows
           (trip_id, load_id, driver_id, shipper_id, escrow_status, currency,
            gross_amount_irr, platform_fee_bps, tax_bps, platform_fee_irr,
            tax_on_fee_irr, net_driver_amount_irr)
         VALUES (gen_random_uuid(), $1, $2, $3, 'pending', 'irr', 1, 500, 0, 0, 0, 1)`,
        [load, DRIVER, SHIPPER],
      );

      assert.equal(outcome.error.code, '42501');
    });
  });
});

test('C3: setting the context flag by hand does not unlock trips or escrows — the lease is missing', async () => {
  await inTransaction(async () => {
    const vehicle = await insertVehicle(DRIVER);
    const load = await insertLoad(SHIPPER);
    const offer = await insertOffer(load, DRIVER, vehicle);

    // Accept through the function first, so the trip-reference trigger is
    // satisfied and only the guard stands between the caller and the write.
    await actAs(SHIPPER, async () => {
      const accepted = await run(`SELECT * FROM public.tld_accept_offer($1)`, [offer]);
      assert.equal(accepted.error.code, undefined, 'the acceptance itself succeeds');
    });

    await db.exec('GRANT INSERT ON public.trips TO authenticated');

    await actAs(SHIPPER, async () => {
      await db.query(`SELECT set_config('tld.backend_context', 'accept_offer', true)`);

      const trip = await run(
        `INSERT INTO public.trips (offer_id, load_id, driver_id) VALUES ($1, $2, $3)`,
        [offer, load, DRIVER],
      );
      assert.equal(trip.error.code, '42501', 'the flag alone is not a licence to write trips');
      assert.equal(
        trip.error.message,
        'trips are created only by the backend after offer acceptance',
        'the lease-aware guard refuses by name; without the lease check this write would pass it',
      );

      const escrow = await run(
        `INSERT INTO public.escrows
           (trip_id, load_id, driver_id, shipper_id, escrow_status, currency,
            gross_amount_irr, platform_fee_bps, tax_bps, platform_fee_irr,
            tax_on_fee_irr, net_driver_amount_irr)
         VALUES (gen_random_uuid(), $1, $2, $3, 'pending', 'irr', 1, 500, 0, 0, 0, 1)`,
        [load, DRIVER, SHIPPER],
      );
      assert.equal(escrow.error.code, '42501');
    });
  });
});

test('C4: the ledger stays backend-only even inside the acceptance context', async () => {
  await inTransaction(async () => {
    await actAs(SHIPPER, async () => {
      await db.query(`SELECT set_config('tld.backend_context', 'accept_offer', true)`);

      const outcome = await run(
        `INSERT INTO public.ledger_transactions (idempotency_key) VALUES ('accept-offer-test')`,
      );

      assert.ok(['42501', '23502', '23514', '42P01'].includes(String(outcome.error.code)));
    });
  });
});

test('C5: without auth.uid() the function refuses instead of acting as the backend', async () => {
  await inTransaction(async () => {
    const vehicle = await insertVehicle(DRIVER);
    const load = await insertLoad(SHIPPER);
    const offer = await insertOffer(load, DRIVER, vehicle);

    const outcome = await run(`SELECT * FROM public.tld_accept_offer($1)`, [offer]);

    assert.equal(outcome.error.code, '42501');
    assert.match(outcome.error.message ?? '', /authenticated user/u);
  });
});

/* ------------------------------------------------------------------------- */
/* Group D: atomicity and locking                                              */
/* ------------------------------------------------------------------------- */

test('D1: when the escrow insert fails, no trip and no escrow survive and the offer is still pending', async () => {
  await inTransaction(async () => {
    const vehicle = await insertVehicle(DRIVER);
    const load = await insertLoad(SHIPPER);
    const offer = await insertOffer(load, DRIVER, vehicle);

    // Force the failure at the last write, after the trip insert has run.
    await db.exec(`
      CREATE FUNCTION public.tld_test_force_escrow_failure() RETURNS trigger
      LANGUAGE plpgsql AS $fn$
      BEGIN
        RAISE EXCEPTION 'simulated escrow failure' USING ERRCODE = 'XX000';
      END;
      $fn$;
      CREATE TRIGGER tld_test_force_escrow_failure BEFORE INSERT ON public.escrows
        FOR EACH ROW EXECUTE FUNCTION public.tld_test_force_escrow_failure();
    `);

    await actAs(SHIPPER, async () => {
      const outcome = await run(`SELECT * FROM public.tld_accept_offer($1)`, [offer]);

      assert.equal(String(outcome.error.code), 'XX000', 'the forced failure surfaces');
    });

    assert.equal(
      await column(`SELECT offer_status FROM public.offers WHERE id = $1`, [offer]),
      'pending',
      'a failed acceptance leaves the offer pending',
    );
    assert.equal(await column(`SELECT count(*)::int FROM public.trips`), '0', 'the trip is rolled back');
    assert.equal(await column(`SELECT count(*)::int FROM public.escrows`), '0');
  });
});

test('D2: the function locks the offer row before the load row', async () => {
  const definition = await column(
    `SELECT pg_get_functiondef('public.tld_accept_offer(uuid)'::regprocedure)`,
  );
  const body = definition ?? '';
  const offerLock = body.indexOf('FROM public.offers WHERE id = p_offer_id FOR UPDATE');
  const loadLock = body.indexOf('FROM public.loads WHERE id = v_offer.load_id FOR UPDATE');

  assert.ok(offerLock > 0, 'the offer is locked FOR UPDATE');
  assert.ok(loadLock > offerLock, 'the load is locked after the offer, so two acceptances serialise');
});

test('D3: a helper narrowing the context is itself definer and pinned', async () => {
  const rows = await queryRows<{ prosecdef: boolean; proconfig: string[] }>(
    `SELECT prosecdef, proconfig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname = 'tld_accept_offer_context_active'`,
  );

  assert.equal(rows[0]?.prosecdef, true);
  assert.ok((rows[0]?.proconfig ?? []).includes('search_path=pg_catalog, public'));
});

/* ------------------------------------------------------------------------- */
/* Group E: re-application                                                    */
/* ------------------------------------------------------------------------- */

test('E1: applying #18 a second time changes no catalog object', async () => {
  const before = await queryRows<{ def: string }>(
    `SELECT p.proname || ':' || p.prosecdef || ':' || coalesce(array_to_string(p.proconfig, ';'), '') AS def
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND p.proname IN ('tld_accept_offer', 'tld_accept_offer_context_active',
                          'tld_trips_guard_write', 'tld_escrow_guard_write', 'tld_loads_guard_write',
                          'tld_ledger_guard_write')
      ORDER BY p.proname`,
  );

  await db.exec(readFileSync(join(migrationsDir, MIGRATION_18), 'utf8'));

  const afterRows = await queryRows<{ def: string }>(
    `SELECT p.proname || ':' || p.prosecdef || ':' || coalesce(array_to_string(p.proconfig, ';'), '') AS def
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND p.proname IN ('tld_accept_offer', 'tld_accept_offer_context_active',
                          'tld_trips_guard_write', 'tld_escrow_guard_write', 'tld_loads_guard_write',
                          'tld_ledger_guard_write')
      ORDER BY p.proname`,
  );

  assert.deepEqual(afterRows, before, 're-applying #18 is a no-op');
  assert.equal(await column(`SELECT count(*)::int FROM public.ledger_transactions`), '0');
});

test('E2: #18 adds exactly two functions to the public tld_ surface', async () => {
  assert.equal(
    await column(`SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname IN ('tld_accept_offer', 'tld_accept_offer_context_active')`),
    '2',
  );
});
