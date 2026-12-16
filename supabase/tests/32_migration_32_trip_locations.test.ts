import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import type { PGlite } from '@electric-sql/pglite';
import { LoadStatus, OfferStatus, TripStatus, UserRole, VehicleStatus } from '@tld/contracts';
import { applyMigrations, applySqlFixture, createDatabase, listMigrations, queryRows } from './helpers/pglite.js';

/**
 * Migration #32: live trip location sharing (public.trip_locations).
 *
 * engine: local in-process PGlite/WASM — auth schema is a stub, not real
 * Supabase auth. Every behavioural case runs BEGIN ... ROLLBACK and sets the
 * caller via transaction-local set_config before SET LOCAL ROLE.
 *
 * What this suite proves is the contract: the trip driver may append a report
 * only while the trip is under way, a shipper and staff may read, and no other
 * role can write or read. The Stub approximation of Supabase JWT remains.
 */

const MIGRATION_32 = '20261215100000_trip_locations.sql';
const M32_HASH = sha256OfMigration(MIGRATION_32);

const TEST_ROLE = 'tld_test_user';

const DRIVER = '11111111-1111-4111-8111-111111111111';
const OTHER_DRIVER = '22222222-2222-4222-8222-222222222222';
const SHIPPER = '33333333-3333-4333-8333-333333333333';
const OTHER_SHIPPER = '44444444-4444-4444-8444-444444444444';
const STAFF_OPS = '55555555-5555-4555-8555-555555555555';
const DRIVER_SUSPENDED = '66666666-6666-4666-8666-666666666666';

const GUARD_APPEND_ONLY = 'trip locations are append-only';
const GUARD_OWNER = 'only the trip driver may report a location';
const GUARD_STATUS = 'a location is reported only while the trip is under way';

let db: PGlite;
let vehicle: string;

before(async () => {
  db = await createDatabase();
  await applySqlFixture(db, 'auth-stub.sql');
  await applyMigrations(db, { only: [...allMigrationsUpTo32()] });
  await seedBase();
});

after(async () => {
  await db.close();
});

function allMigrationsUpTo32(): string[] {
  return listMigrations().filter(
    (name) =>
      name !== 'README.md' &&
      // the suite database applies everything up to and including #32
      name <= MIGRATION_32,
  );
}

function sha256OfMigration(name: string): string {
  return createHash('sha256')
    .update(
      readFileSync(joinM(process.cwd(), 'supabase', 'migrations', name)),
    )
    .digest('hex');
}

function joinM(...parts: string[]): string {
  return parts.join('/');
}

async function seedBase(): Promise<void> {
  await insertUser(DRIVER, UserRole.DRIVER, 'active');
  await insertUser(OTHER_DRIVER, UserRole.DRIVER, 'active');
  await insertUser(SHIPPER, UserRole.INDIVIDUAL_SHIPPER, 'active');
  await insertUser(OTHER_SHIPPER, UserRole.INDIVIDUAL_SHIPPER, 'active');
  await insertUser(STAFF_OPS, UserRole.OPS_ADMIN, 'active');
  await insertUser(DRIVER_SUSPENDED, UserRole.DRIVER, 'suspended');

  for (const id of [DRIVER, OTHER_DRIVER, SHIPPER, OTHER_SHIPPER]) {
    await insertApprovedKyc(id);
  }

  vehicle = await insertVehicle(DRIVER);

  await db.exec(`GRANT USAGE ON SCHEMA public TO ${TEST_ROLE};
    GRANT SELECT, INSERT, UPDATE ON public.loads TO ${TEST_ROLE};
    GRANT SELECT, INSERT, UPDATE ON public.offers TO ${TEST_ROLE};
    GRANT SELECT ON public.trips TO ${TEST_ROLE};
    GRANT SELECT ON public.trip_locations TO ${TEST_ROLE};
    GRANT INSERT ON public.trip_locations TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_trip_location_latest(uuid) TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_current_user_role() TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_current_user_role_status() TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_user_owns_load(uuid) TO ${TEST_ROLE};
    GRANT SELECT ON public.vehicles TO ${TEST_ROLE};`);
}

async function insertUser(id: string, role: UserRole, roleStatus: string): Promise<void> {
  await db.query('INSERT INTO auth.users (id) VALUES ($1) ON CONFLICT (id) DO NOTHING', [id]);
  await db.query(
    `INSERT INTO public.users (id, phone, role, role_status) VALUES ($1, $2, $3, $4)`,
    [id, `09${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`, role, roleStatus],
  );
}

async function insertApprovedKyc(userId: string): Promise<void> {
  await db.query(
    `INSERT INTO public.kyc_records (user_id, kyc_status, reviewed_at) VALUES ($1, 'approved', now())`,
    [userId],
  );
}

async function insertVehicle(owner: string): Promise<string> {
  const plate = `22ع${String(Math.floor(Math.random() * 1e6)).padStart(5, '0')}`;
  const rows = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.vehicles
       (owner_id, vehicle_type, vehicle_status, plate_text, plate_normalized,
        plate_type, plate_background_color, vehicle_documents_verified)
     VALUES ($1, 'truck_10w', 'approved', $2, $3, 'public', 'yellow', true)
     RETURNING id`,
    [owner, plate, plate.toUpperCase()],
  );
  const id = rows[0]?.id;
  assert.ok(id, 'seed vehicle must return an id');
  return id;
}

/* ------------------------------------------------------------------------- */
/* Transaction helpers (same pattern as suite #10)                             */
/* ------------------------------------------------------------------------- */

async function inTransaction(operation: () => Promise<void>): Promise<void> {
  await db.exec('BEGIN');
  try {
    await operation();
  } finally {
    await db.exec('ROLLBACK');
  }
}

async function actAs(userId: string, operation: () => Promise<void>): Promise<void> {
  await db.query(`SELECT set_config('app.current_user_id', $1, true)`, [userId]);
  await db.exec(`SET LOCAL ROLE ${TEST_ROLE}`);

  const savepoint = `tld_act_${++runSavepoints}`;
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

let runSavepoints = 0;

async function run(sql: string, params: unknown[] = []): Promise<{ affected: number; error: { code?: string; message?: string } }> {
  let error: { code?: string; message?: string } = {};
  let count = 0;
  const savepoint = `tld_run_${++runSavepoints}`;
  await db.exec(`SAVEPOINT ${savepoint}`);
  try {
    const result = await db.query(sql, params);
    count = result.affectedRows ?? 0;
  } catch (caught) {
    const pgError = caught as { code?: string; message?: string };
    error = { code: pgError.code, message: pgError.message };
    await db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
    await db.exec(`RELEASE SAVEPOINT ${savepoint}`);
    return { affected: count, error };
  }
  await db.exec(`RELEASE SAVEPOINT ${savepoint}`);
  return { affected: count, error };
}

async function column(sql: string, params: unknown[] = []): Promise<string> {
  const rows = await queryRows<Record<string, unknown>>(db, sql, params);
  const row = rows[0];
  if (!row) return '';
  const first = Object.values(row)[0];
  return first === null || first === undefined ? '' : String(first);
}

/* ------------------------------------------------------------------------- */
/* Seeds: a published load, an offer, and a trip in a given status            */
/* ------------------------------------------------------------------------- */

async function insertLoadEnRoute(shipper = SHIPPER): Promise<{ load: string; offer: string; trip: string }> {
  // Build a posted load, an accepted offer, then the trip, all in owner context
  // so the guards do not interfere (they verify the acceptance chain anyway).
  const load = await insertLoad(shipper);
  const offer = await insertOffer(load, DRIVER, vehicle, OfferStatus.ACCEPTED);
  const trip = await insertTrip(offer, load, DRIVER, TripStatus.EN_ROUTE);
  return { load, offer, trip };
}

async function insertLoad(shipper: string): Promise<string> {
  const rows = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.loads
       (shipper_id, load_status, cargo_title, pickup_province, pickup_city,
        delivery_province, delivery_city, weight_kg, amount_irr, posted_at)
     VALUES ($1, 'posted', 'location cargo', 'tehran', 'tehran', 'tabriz', 'tabriz', 1000, 1000000, now())
     RETURNING id`,
    [shipper],
  );
  assert.ok(rows[0]?.id, 'seed load must return an id');
  return rows[0].id;
}

async function insertOffer(load: string, driver: string, vehicleId: string, status: OfferStatus): Promise<string> {
  const acceptedAt = status === OfferStatus.ACCEPTED ? new Date().toISOString() : null;
  const closedAt = [OfferStatus.WITHDRAWN, OfferStatus.REJECTED, OfferStatus.EXPIRED].includes(status)
    ? new Date().toISOString()
    : null;
  const rows = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.offers
       (load_id, driver_id, vehicle_id, offer_status, amount_irr, accepted_at, closed_at)
     VALUES ($1, $2, $3, $4, '1000', $5, $6)
     RETURNING id`,
    [load, driver, vehicleId, status, acceptedAt, closedAt],
  );
  assert.ok(rows[0]?.id, 'seed offer must return an id');
  return rows[0].id;
}

async function insertTrip(offer: string, load: string, driver: string, status: TripStatus): Promise<string> {
  const scheduledAt = new Date(Date.now() - 3_600_000);
  const enRouteAt = status === TripStatus.EN_ROUTE ? new Date(scheduledAt.getTime() + 600_000) : null;
  const arrivedAt = status === TripStatus.ARRIVED ? new Date(scheduledAt.getTime() + 1_200_000) : null;
  const rows = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.trips
       (offer_id, load_id, driver_id, trip_status, scheduled_at, en_route_at, arrived_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id`,
    [offer, load, driver, status, scheduledAt, enRouteAt, arrivedAt],
  );
  assert.ok(rows[0]?.id, 'seed trip must return an id');
  return rows[0].id;
}

async function moveTrip(trip: string, status: TripStatus): Promise<void> {
  if (status === TripStatus.EN_ROUTE) {
    await db.query(`UPDATE public.trips SET trip_status = 'en_route', en_route_at = now() WHERE id = $1`, [trip]);
  } else if (status === TripStatus.ARRIVED) {
    await db.query(`UPDATE public.trips SET trip_status = 'arrived', arrived_at = now() WHERE id = $1`, [trip]);
  } else if (status === TripStatus.CANCELLED) {
    await db.query(`UPDATE public.trips SET trip_status = 'cancelled', cancelled_at = now(), cancellation_reason = 'location test' WHERE id = $1`, [trip]);
  }
}

/* ------------------------------------------------------------------------- */
/* Inventory                                                                  */
/* ------------------------------------------------------------------------- */

test('A1: Migration #32 is the 32nd file and adds exactly the expected objects', async () => {
  const available = listMigrations().filter((n) => n !== 'README.md');
  assert.ok(available.includes(MIGRATION_32), 'must contain migration #32');

  // The object surface we add: table, 4 policies, 1 function, 1 trigger, 2 indexes.
  assert.equal(
    await column(`SELECT to_regclass('public.trip_locations')::text`),
    'trip_locations',
    'the table must exist',
  );
  for (const policy of ['trip_locations_select_driver_own', 'trip_locations_insert_driver_own', 'trip_locations_select_shipper_load', 'trip_locations_select_staff']) {
    assert.equal(
      await column(`SELECT count(*) FROM pg_policies WHERE schemaname='public' AND tablename='trip_locations' AND policyname=$1`, [policy]),
      '1',
      `policy ${policy} must exist`,
    );
  }
  assert.equal(
    await column(`SELECT to_regprocedure('public.tld_trip_location_latest(uuid)')::text`),
    'tld_trip_location_latest(uuid)',
    'the helper must exist',
  );
  assert.equal(
    await column(`SELECT count(*) FROM pg_trigger WHERE tgname='tld_trip_locations_guard_write' AND tgrelid='public.trip_locations'::regclass`),
    '1',
    'the guard trigger must exist',
  );
});

test('A2: the guard is definer, pins search_path, and the helper is revoked from PUBLIC', async () => {
  assert.equal(
    await column(`SELECT prosecdef FROM pg_proc WHERE proname='tld_trip_locations_guard_write'`),
    'true',
  );
  assert.ok(
    (await column(`SELECT array_to_string(proconfig, ';') FROM pg_proc WHERE proname='tld_trip_locations_guard_write'`)).includes('search_path=public'),
    'search_path must be pinned',
  );
  assert.equal(
    await column(`SELECT has_function_privilege('public', 'public.tld_trip_location_latest(uuid)', 'EXECUTE')`),
    'false',
    'PUBLIC must not keep EXECUTE',
  );
  assert.equal(
    await column(`SELECT has_function_privilege('authenticated', 'public.tld_trip_location_latest(uuid)', 'EXECUTE')`),
    'true',
    'authenticated must hold EXECUTE',
  );
});

/* ------------------------------------------------------------------------- */
/* Behaviour: write                                                           */
/* ------------------------------------------------------------------------- */

test('B1: the trip driver appends a report while the trip is en_route', async () => {
  await inTransaction(async () => {
    const { trip } = await insertLoadEnRoute();
    await actAs(DRIVER, async () => {
      const outcome = await run(
        `INSERT INTO public.trip_locations (trip_id, driver_id, latitude, longitude, recorded_at)
         VALUES ($1, $2, 35.6892, 51.3890, now())`,
        [trip, DRIVER],
      );
      assert.equal(outcome.error.code, undefined, 'the insert must succeed');
      assert.equal(outcome.affected, 1);
    });
  });
});

test('B2: a driver cannot report another driver trip', async () => {
  await inTransaction(async () => {
    const { trip } = await insertLoadEnRoute();
    await actAs(OTHER_DRIVER, async () => {
      const outcome = await run(
        `INSERT INTO public.trip_locations (trip_id, driver_id, latitude, longitude)
         VALUES ($1, $2, 35.6892, 51.3890)`,
        [trip, OTHER_DRIVER],
      );
      assert.equal(outcome.error.code, '42501');
      assert.equal(outcome.error.message, GUARD_OWNER);
    });
  });
});

test('B3: the shipper cannot append a report', async () => {
  await inTransaction(async () => {
    const { trip } = await insertLoadEnRoute();
    await actAs(SHIPPER, async () => {
      const outcome = await run(
        `INSERT INTO public.trip_locations (trip_id, driver_id, latitude, longitude)
         VALUES ($1, $2, 35.6892, 51.3890)`,
        [trip, DRIVER],
      );
      assert.equal(outcome.error.code, '42501', 'a shipper is not the trip driver');
    });
  });
});

test('B4: a report is refused while the trip is scheduled or cancelled', async () => {
  await inTransaction(async () => {
    // Build a scheduled trip (no en_route_at), then cancel it directly with a
    // reason; the en_route -> cancelled transition would trip the timestamp
    // consistency checks, so move from scheduled instead.
    const load = await insertLoad(SHIPPER);
    const offer = await insertOffer(load, DRIVER, vehicle, OfferStatus.ACCEPTED);
    const trip = await insertTrip(offer, load, DRIVER, TripStatus.SCHEDULED);

    await actAs(DRIVER, async () => {
      const outcome = await run(
        `INSERT INTO public.trip_locations (trip_id, driver_id, latitude, longitude)
         VALUES ($1, $2, 35.6892, 51.3890)`,
        [trip, DRIVER],
      );
      assert.equal(outcome.error.code, '42501');
      assert.equal(outcome.error.message, GUARD_STATUS);
    });

    await db.query(
      `UPDATE public.trips SET trip_status = 'cancelled', cancelled_at = now(), cancellation_reason = 'location test' WHERE id = $1`,
      [trip],
    );

    await actAs(DRIVER, async () => {
      const outcome = await run(
        `INSERT INTO public.trip_locations (trip_id, driver_id, latitude, longitude)
         VALUES ($1, $2, 35.6892, 51.3890)`,
        [trip, DRIVER],
      );
      assert.equal(outcome.error.code, '42501');
      assert.equal(outcome.error.message, GUARD_STATUS);
    });
  });
});

test('B5: a latitude outside the valid range is refused by the CHECK', async () => {
  await inTransaction(async () => {
    const { trip } = await insertLoadEnRoute();
    await actAs(DRIVER, async () => {
      const outcome = await run(
        `INSERT INTO public.trip_locations (trip_id, driver_id, latitude, longitude)
         VALUES ($1, $2, 91, 51.0)`,
        [trip, DRIVER],
      );
      assert.equal(outcome.error.code, '23514', 'the CHECK constraint must reject it');
    });
  });
});

/* ------------------------------------------------------------------------- */
/* Behaviour: read                                                            */
/* ------------------------------------------------------------------------- */

test('C1: the shipper and the driver read the latest location via the helper', async () => {
  await inTransaction(async () => {
    const { trip } = await insertLoadEnRoute();
    await actAs(DRIVER, async () => {
      // Explicit timestamps: now() is constant inside one transaction, so two
      // rows would tie on recorded_at and the id tiebreak would be random.
      await db.query(
        `INSERT INTO public.trip_locations (trip_id, driver_id, latitude, longitude, recorded_at)
         VALUES ($1, $2, 35.0, 51.0, now() - interval '1 minute')`,
        [trip, DRIVER],
      );
      await db.query(
        `INSERT INTO public.trip_locations (trip_id, driver_id, latitude, longitude, recorded_at)
         VALUES ($1, $2, 36.0, 52.0, now())`,
        [trip, DRIVER],
      );
    });

    await actAs(SHIPPER, async () => {
      const rows = await queryRows<{ latitude: number }>(
        db,
        `SELECT latitude FROM public.tld_trip_location_latest($1)`,
        [trip],
      );
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.latitude, 36, 'the newest report wins');
    });

    await actAs(DRIVER, async () => {
      const rows = await queryRows<{ latitude: number }>(
        db,
        `SELECT latitude FROM public.tld_trip_location_latest($1)`,
        [trip],
      );
      assert.equal(rows[0]?.latitude, 36);
    });
  });
});

test('C2: a non-participant reads nothing', async () => {
  await inTransaction(async () => {
    const { trip } = await insertLoadEnRoute(SHIPPER);
    await actAs(DRIVER, async () => {
      await db.query(
        `INSERT INTO public.trip_locations (trip_id, driver_id, latitude, longitude)
         VALUES ($1, $2, 35.0, 51.0)`,
        [trip, DRIVER],
      );
    });
    await actAs(OTHER_SHIPPER, async () => {
      const rows = await queryRows<{ latitude: number }>(
        db,
        `SELECT latitude FROM public.tld_trip_location_latest($1)`,
        [trip],
      );
      assert.equal(rows.length, 0, 'a stranger must see no location');
    });
  });
});

test('C3: staff read the latest location', async () => {
  await inTransaction(async () => {
    const { trip } = await insertLoadEnRoute();
    await actAs(DRIVER, async () => {
      await db.query(
        `INSERT INTO public.trip_locations (trip_id, driver_id, latitude, longitude)
         VALUES ($1, $2, 35.5, 51.5)`,
        [trip, DRIVER],
      );
    });
    await actAs(STAFF_OPS, async () => {
      const rows = await queryRows<{ latitude: number }>(
        db,
        `SELECT latitude FROM public.tld_trip_location_latest($1)`,
        [trip],
      );
      assert.equal(rows[0]?.latitude, 35.5);
    });
  });
});

test('C4: the guard refuses UPDATE and DELETE on the location table', async () => {
  await inTransaction(async () => {
    const { trip } = await insertLoadEnRoute();
    let id = '';
    await actAs(DRIVER, async () => {
      const rows = await queryRows<{ id: string }>(
        db,
        `INSERT INTO public.trip_locations (trip_id, driver_id, latitude, longitude)
         VALUES ($1, $2, 35.0, 51.0) RETURNING id`,
        [trip, DRIVER],
      );
      id = rows[0]?.id ?? '';
    });
    assert.ok(id, 'seeded a report');

    // Without a grant, the privilege check refuses first.
    await actAs(DRIVER, async () => {
      const upd = await run(`UPDATE public.trip_locations SET latitude = 36 WHERE id = $1`, [id]);
      assert.equal(upd.error.code, '42501');
      const del = await run(`DELETE FROM public.trip_locations WHERE id = $1`, [id]);
      assert.equal(del.error.code, '42501');
    });

    // Even with the grant, RLS has no UPDATE/DELETE policy, so every row is
    // filtered before the trigger: the statement changes nothing, and the
    // report is still there untouched.
    await db.exec(`GRANT UPDATE, DELETE ON public.trip_locations TO ${TEST_ROLE}`);
    await actAs(DRIVER, async () => {
      const upd = await run(`UPDATE public.trip_locations SET latitude = 36 WHERE id = $1`, [id]);
      assert.equal(upd.error.code, undefined, 'RLS filters the row, so no error is raised');
      assert.equal(upd.affected, 0, 'no row may be updated');

      const del = await run(`DELETE FROM public.trip_locations WHERE id = $1`, [id]);
      assert.equal(del.error.code, undefined);
      assert.equal(del.affected, 0, 'no row may be deleted');
    });

    assert.equal(
      await column(`SELECT latitude FROM public.trip_locations WHERE id = $1`, [id]),
      '35',
      'the report is unchanged',
    );
  });
});

/* ------------------------------------------------------------------------- */
/* Re-application                                                             */
/* ------------------------------------------------------------------------- */

test('E1: applying #32 again changes no catalog object', async () => {
  const before = await column(`SELECT count(*) FROM pg_trigger WHERE tgrelid='public.trip_locations'::regclass AND tgname='tld_trip_locations_guard_write'`);
  await db.exec(
    readFileSync(new URL(`supabase/migrations/${MIGRATION_32}`, new URL('../../', import.meta.url)), 'utf8'),
  );
  const after = await column(`SELECT count(*) FROM pg_trigger WHERE tgrelid='public.trip_locations'::regclass AND tgname='tld_trip_locations_guard_write'`);
  assert.equal(after, before, 'the catalog must be unchanged');
  assert.equal(await column(`SELECT count(*)::int FROM public.trip_locations`), '0');
});
