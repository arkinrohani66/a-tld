import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { PGlite } from '@electric-sql/pglite';
import { OfferStatus, TripStatus, UserRole } from '@tld/contracts';
import { applyMigrations, applySqlFixture, createDatabase, queryRows } from './helpers/pglite.js';

/**
 * Migration #34: trip chat (public.trip_messages).
 *
 * engine: local in-process PGlite/WASM with the stub auth schema. Every
 * behavioural case runs BEGIN ... ROLLBACK and sets the caller with a
 * transaction-local set_config before SET LOCAL ROLE.
 *
 * Proves the contract: only the trip's two parties may send, read only their
 * own trip, staff read, and the table is append-only.
 */

const TEST_ROLE = 'tld_test_user';

const DRIVER = '11111111-1111-4111-8111-111111111111';
const OTHER_DRIVER = '22222222-2222-4222-8222-222222222222';
const SHIPPER = '33333333-3333-4333-8333-333333333333';
const OTHER_SHIPPER = '44444444-4444-4444-8444-444444444444';
const STAFF_OPS = '55555555-5555-4555-8555-555555555555';

const GUARD_PARTIES = 'only the trip parties may send a message';

let db: PGlite;
let vehicle: string;

before(async () => {
  db = await createDatabase();
  await applySqlFixture(db, 'auth-stub.sql');
  await applyMigrations(db);

  await insertUser(DRIVER, UserRole.DRIVER);
  await insertUser(OTHER_DRIVER, UserRole.DRIVER);
  await insertUser(SHIPPER, UserRole.INDIVIDUAL_SHIPPER);
  await insertUser(OTHER_SHIPPER, UserRole.INDIVIDUAL_SHIPPER);
  await insertUser(STAFF_OPS, UserRole.OPS_ADMIN);

  for (const id of [DRIVER, OTHER_DRIVER, SHIPPER, OTHER_SHIPPER]) {
    await db.query(
      `INSERT INTO public.kyc_records (user_id, kyc_status, reviewed_at) VALUES ($1, 'approved', now())`,
      [id],
    );
  }

  vehicle = await insertVehicle(DRIVER);

  await db.exec(`GRANT USAGE ON SCHEMA public TO ${TEST_ROLE};
    GRANT SELECT, INSERT, UPDATE ON public.loads TO ${TEST_ROLE};
    GRANT SELECT, INSERT, UPDATE ON public.offers TO ${TEST_ROLE};
    GRANT SELECT ON public.trips TO ${TEST_ROLE};
    GRANT SELECT, INSERT ON public.trip_messages TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_current_user_role() TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_current_user_role_status() TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_current_user_has_approved_kyc() TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_user_is_active_approved_shipper(uuid) TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_user_owns_load(uuid) TO ${TEST_ROLE};
    GRANT SELECT ON public.vehicles TO ${TEST_ROLE};`);
});

after(async () => {
  await db.close();
});

async function insertUser(id: string, role: UserRole): Promise<void> {
  await db.query('INSERT INTO auth.users (id) VALUES ($1) ON CONFLICT (id) DO NOTHING', [id]);
  await db.query(
    `INSERT INTO public.users (id, phone, role, role_status) VALUES ($1, $2, $3, 'active')`,
    [id, `09${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`, role],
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

async function inTransaction(operation: () => Promise<void>): Promise<void> {
  await db.exec('BEGIN');
  try {
    await operation();
  } finally {
    await db.exec('ROLLBACK');
  }
}

let runSavepoints = 0;

async function actAs(userId: string, operation: () => Promise<void>): Promise<void> {
  await db.query(`SELECT set_config('app.current_user_id', $1, true)`, [userId]);
  await db.exec(`SET LOCAL ROLE ${TEST_ROLE}`);

  const savepoint = `tld_act_${++runSavepoints}`;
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

async function run(sql: string, params: unknown[] = []): Promise<{ error: { code?: string; message?: string } }> {
  const savepoint = `tld_run_${++runSavepoints}`;
  await db.exec(`SAVEPOINT ${savepoint}`);
  try {
    await db.query(sql, params);
  } catch (caught) {
    const pgError = caught as { code?: string; message?: string };
    await db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
    await db.exec(`RELEASE SAVEPOINT ${savepoint}`);
    return { error: pgError };
  }
  await db.exec(`RELEASE SAVEPOINT ${savepoint}`);
  return { error: {} };
}

/** A posted load, an accepted offer and an en_route trip, in owner context. */
async function seedTrip(shipper = SHIPPER, driver = DRIVER): Promise<string> {
  const loadRows = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.loads
       (shipper_id, load_status, cargo_title, pickup_province, pickup_city,
        delivery_province, delivery_city, weight_kg, amount_irr, posted_at)
     VALUES ($1, 'posted', 'chat cargo', 'tehran', 'tehran', 'tabriz', 'tabriz', 1000, 1000000, now())
     RETURNING id`,
    [shipper],
  );
  const load = loadRows[0]!.id;
  const offerRows = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.offers (load_id, driver_id, vehicle_id, offer_status, amount_irr, accepted_at)
     VALUES ($1, $2, $3, $4, '1000', now()) RETURNING id`,
    [load, driver, vehicle, OfferStatus.ACCEPTED],
  );
  const offer = offerRows[0]!.id;
  const tripRows = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.trips (offer_id, load_id, driver_id, trip_status, scheduled_at, en_route_at)
     VALUES ($1, $2, $3, $4, now() - interval '1 hour', now()) RETURNING id`,
    [offer, load, driver, TripStatus.EN_ROUTE],
  );
  return tripRows[0]!.id;
}

test('B1: the driver and the shipper each send a message; the other reads both', async () => {
  await inTransaction(async () => {
    const trip = await seedTrip();

    await actAs(DRIVER, async () => {
      const outcome = await run(
        `INSERT INTO public.trip_messages (trip_id, sender_id, body) VALUES ($1, $2, 'بار را بارگیری کردم')`,
        [trip, DRIVER],
      );
      assert.equal(outcome.error.code, undefined, outcome.error.message);
    });

    await actAs(SHIPPER, async () => {
      const outcome = await run(
        `INSERT INTO public.trip_messages (trip_id, sender_id, body) VALUES ($1, $2, 'ممنون، منتظر تحویلم')`,
        [trip, SHIPPER],
      );
      assert.equal(outcome.error.code, undefined, outcome.error.message);

      const rows = await queryRows<{ body: string }>(
        db,
        `SELECT body FROM public.trip_messages WHERE trip_id = $1 ORDER BY created_at`,
        [trip],
      );
      assert.equal(rows.length, 2, 'both parties see the whole thread');
    });
  });
});

test('B2: a stranger cannot send, and their read is empty', async () => {
  await inTransaction(async () => {
    const trip = await seedTrip();

    await actAs(OTHER_SHIPPER, async () => {
      const outcome = await run(
        `INSERT INTO public.trip_messages (trip_id, sender_id, body) VALUES ($1, $2, 'salam')`,
        [trip, OTHER_SHIPPER],
      );
      assert.equal(outcome.error.code, '42501');
      assert.equal(outcome.error.message, GUARD_PARTIES);

      const rows = await queryRows<{ id: string }>(
        db,
        `SELECT id FROM public.trip_messages WHERE trip_id = $1`,
        [trip],
      );
      assert.equal(rows.length, 0, 'RLS hides the thread from a stranger');
    });
  });
});

test('B3: the sender must be the caller, never a forged id', async () => {
  await inTransaction(async () => {
    const trip = await seedTrip();

    await actAs(SHIPPER, async () => {
      const outcome = await run(
        `INSERT INTO public.trip_messages (trip_id, sender_id, body) VALUES ($1, $2, 'forged')`,
        [trip, DRIVER],
      );
      assert.equal(outcome.error.code, '42501');
      assert.equal(outcome.error.message, GUARD_PARTIES);
    });
  });
});

test('B4: staff read the thread but send nothing', async () => {
  await inTransaction(async () => {
    const trip = await seedTrip();
    await db.query(
      `INSERT INTO public.trip_messages (trip_id, sender_id, body) VALUES ($1, $2, 'driver says hi')`,
      [trip, DRIVER],
    );

    await actAs(STAFF_OPS, async () => {
      const rows = await queryRows<{ body: string }>(
        db,
        `SELECT body FROM public.trip_messages WHERE trip_id = $1`,
        [trip],
      );
      assert.equal(rows.length, 1, 'staff reads for operations');

      const outcome = await run(
        `INSERT INTO public.trip_messages (trip_id, sender_id, body) VALUES ($1, $2, 'staff writing')`,
        [trip, STAFF_OPS],
      );
      assert.equal(outcome.error.code, '42501', 'staff is not a trip party');
    });
  });
});

test('C1: the table is append-only for clients', async () => {
  await inTransaction(async () => {
    const trip = await seedTrip();
    const rows = await queryRows<{ id: string }>(
      db,
      `INSERT INTO public.trip_messages (trip_id, sender_id, body) VALUES ($1, $2, 'x') RETURNING id`,
      [trip, DRIVER],
    );
    const id = rows[0]!.id;

    // Without a grant the privilege check refuses first.
    await actAs(DRIVER, async () => {
      const upd = await run(`UPDATE public.trip_messages SET body = 'edited' WHERE id = $1`, [id]);
      assert.equal(upd.error.code, '42501');
      const del = await run(`DELETE FROM public.trip_messages WHERE id = $1`, [id]);
      assert.equal(del.error.code, '42501');
    });

    // With the grant, RLS still filters every row (no UPDATE/DELETE policy),
    // so the statement changes nothing and the message survives untouched.
    await db.exec(`GRANT UPDATE, DELETE ON public.trip_messages TO ${TEST_ROLE}`);

    await actAs(DRIVER, async () => {
      const upd = await run(`UPDATE public.trip_messages SET body = 'edited' WHERE id = $1`, [id]);
      assert.equal(upd.error.code, undefined);
      const del = await run(`DELETE FROM public.trip_messages WHERE id = $1`, [id]);
      assert.equal(del.error.code, undefined);
    });

    const after = await queryRows<{ body: string }>(
      db,
      `SELECT body FROM public.trip_messages WHERE id = $1`,
      [id],
    );
    assert.equal(after[0]?.body, 'x', 'the message is unchanged');
  });
});

test('C2: an empty or over-long body is refused by the CHECK', async () => {
  await inTransaction(async () => {
    const trip = await seedTrip();

    for (const body of ['', 'x'.repeat(2001)]) {
      const outcome = await run(
        `INSERT INTO public.trip_messages (trip_id, sender_id, body) VALUES ($1, $2, $3)`,
        [trip, DRIVER, body],
      );
      assert.equal(outcome.error.code, '23514', 'the length CHECK must reject it');
    }
  });
});

test('E1: applying #34 a second time changes nothing', async () => {
  const before = await queryRows<{ c: string }>(
    db,
    `SELECT count(*)::text AS c FROM pg_trigger WHERE tgname = 'tld_trip_messages_guard_write'`,
  );
  await db.exec(
    (await import('node:fs')).readFileSync(
      new URL('../migrations/20261217090000_trip_chat.sql', import.meta.url),
      'utf8',
    ),
  );
  const rows = await queryRows<{ c: string }>(db, `SELECT count(*)::text AS c FROM public.trip_messages`);
  assert.equal(before[0]?.c, '1', 'one guard trigger');
  assert.equal(rows[0]?.c, '0', 'the table is still empty');
});
