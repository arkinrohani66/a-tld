import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { PGlite } from '@electric-sql/pglite';
import { VehicleStatus } from '@tld/contracts';
import {
  applyMigrations,
  applySqlFixture,
  createDatabase,
  listMigrations,
  queryRows,
} from './helpers/pglite.js';

/**
 * Migration #5: fleet insert, ownership and authenticated-grant hardening.
 *
 * PGlite/WASM approximation with stub auth, not Supabase JWT RLS. auth.uid()
 * reads app.current_user_id from helpers/auth-stub.sql, which is test-only and
 * never deployed. The suite applies exactly Migrations #1 to #5; it never
 * discovers the directory, so a new migration cannot silently change what this
 * file asserts.
 *
 * Identity ordering rule: seeds run in owner context (no SET ROLE, no
 * app.current_user_id). A client-context case is wrapped in BEGIN, then
 * SET LOCAL ROLE tld_test_user, then set_config with is_local = true, so the
 * identity cannot leak into the next case. A raise aborts the transaction, so
 * a case that needs another statement after an expected error rolls back to a
 * SAVEPOINT first.
 */

const MIGRATION_01 = '20261205172551_core_extensions_enums_and_helpers.sql';
const MIGRATION_02 = '20261206080455_identity_roles_kyc.sql';
const MIGRATION_03 = '20261206094818_fleet_vehicles_trailers.sql';
const MIGRATION_04 = '20261206102126_fleet_review_columns_and_guard_trigger.sql';
const MIGRATION_05 = '20261206122345_fleet_write_hardening.sql';
const TEST_ROLE = 'tld_test_user';

const MIGRATIONS = [MIGRATION_01, MIGRATION_02, MIGRATION_03, MIGRATION_04, MIGRATION_05];

const TLD_FUNCTIONS = [
  'tld_current_user_role',
  'tld_current_user_role_status',
  'tld_fleet_guard_review',
  'tld_is_canonical_bigint_text',
  'tld_is_within_bigint',
  'tld_kyc_guard_review',
  'tld_updated_at_touch',
  'tld_users_guard_privileged_columns',
];

const DRIVER_A = '11111111-1111-4111-8111-111111111111';
const DRIVER_D = '44444444-4444-4444-8444-444444444444';
const STAFF = '55555555-5555-4555-8555-555555555555';
const SUPER = '66666666-6666-4666-8666-666666666666';

const OWNER_ID_MESSAGE = 'fleet owner_id may be changed only by the backend service role';
const REVIEWER_STAFF_MESSAGE = 'reviewer columns may be changed only by staff';
const RLS_MESSAGE = /row-level security/i;

let db: PGlite;
let appliedMigrations: string[] = [];
let plateSeq = 0;

function nextPlate(): string {
  plateSeq += 1;
  return `HW${String(plateSeq).padStart(6, '0')}`;
}

async function columnsOf(table: string) {
  return queryRows<{ column_name: string; is_nullable: string }>(
    db,
    `SELECT column_name, is_nullable
       FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = $1
      ORDER BY ordinal_position`,
    [table],
  );
}

async function triggerNames(table: string): Promise<string[]> {
  const rows = await queryRows<{ tgname: string }>(
    db,
    `SELECT tgname
       FROM pg_trigger
      WHERE tgrelid = $1::regclass AND NOT tgisinternal
      ORDER BY tgname`,
    [`public.${table}`],
  );
  return rows.map((row) => row.tgname);
}

async function tldFunctionNames(): Promise<string[]> {
  const rows = await queryRows<{ proname: string }>(
    db,
    `SELECT DISTINCT p.proname
       FROM pg_proc p
      WHERE p.pronamespace = 'public'::regnamespace
        AND NOT EXISTS (
          SELECT 1 FROM pg_depend d
           WHERE d.classid = 'pg_proc'::regclass
             AND d.objid = p.oid
             AND d.deptype = 'e'
        )
      ORDER BY p.proname`,
  );
  return rows.map((row) => row.proname);
}

async function policyRows(table: string) {
  return queryRows<{ policyname: string; cmd: string; qual: string | null; with_check: string | null }>(
    db,
    `SELECT policyname, cmd, qual, with_check
       FROM pg_policies
      WHERE schemaname = 'public' AND tablename = $1
      ORDER BY policyname`,
    [table],
  );
}

async function scalarNumber(sql: string, params: unknown[] = []): Promise<number> {
  const rows = await queryRows<{ n: string }>(db, sql, params);
  return Number(rows[0]?.n ?? '-1');
}

async function affected(sql: string, params: unknown[] = []): Promise<number> {
  const result = await db.query(sql, params);
  return result.affectedRows ?? 0;
}

async function expectPrivilegeError(
  operation: () => Promise<unknown>,
  message: string | RegExp,
  label: string,
): Promise<void> {
  await assert.rejects(operation, (error: unknown) => {
    const pgError = error as { code?: string; message?: string };
    assert.equal(pgError.code, '42501', `${label}: expected SQLSTATE 42501`);
    if (typeof message === 'string') {
      assert.ok(
        (pgError.message ?? '').includes(message),
        `${label}: expected message to contain ${JSON.stringify(message)}, got ${JSON.stringify(pgError.message)}`,
      );
    } else {
      assert.match(pgError.message ?? '', message, `${label}: unexpected message`);
    }
    return true;
  }, `${label}: expected the statement to be refused`);
}

async function inTransaction<T>(fn: () => Promise<T>): Promise<T> {
  await db.exec('BEGIN');
  try {
    return await fn();
  } finally {
    await db.exec('ROLLBACK');
  }
}

/** Client context for the duration of fn; the caller opened the transaction. */
async function actAs<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  await db.query("SELECT set_config('app.current_user_id', $1, true)", [userId]);
  await db.exec(`SET LOCAL ROLE ${TEST_ROLE}`);
  return fn();
}

async function asOwner<T>(fn: () => Promise<T>): Promise<T> {
  await db.exec('RESET ROLE');
  await db.query("SELECT set_config('app.current_user_id', '', true)");
  return fn();
}

interface SeedOptions {
  owner?: string;
  status?: VehicleStatus;
  verified?: boolean;
  reviewedBy?: string | null;
  reviewedAt?: string | null;
  note?: string | null;
}

async function insertVehicle(options: SeedOptions = {}): Promise<string> {
  const rows = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.vehicles
       (owner_id, vehicle_type, vehicle_status, plate_text, plate_normalized,
        plate_type, plate_background_color, vehicle_documents_verified,
        reviewed_by, reviewed_at, review_note)
     VALUES ($1, 'truck_10w', $2, '12 ب 345 67', $3, 'public', 'yellow', $4, $5, $6, $7)
     RETURNING id`,
    [
      options.owner ?? DRIVER_A,
      options.status ?? VehicleStatus.PENDING_DOCS,
      nextPlate(),
      options.verified ?? false,
      options.reviewedBy ?? null,
      options.reviewedAt ?? null,
      options.note ?? null,
    ],
  );
  const id = rows[0]?.id;
  assert.ok(id, 'vehicle insert must return an id');
  return id;
}

async function insertTrailer(options: SeedOptions = {}): Promise<string> {
  const rows = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.trailers
       (owner_id, trailer_type, vehicle_status, vehicle_documents_verified,
        reviewed_by, reviewed_at, review_note)
     VALUES ($1, 'semi_trailer', $2, $3, $4, $5, $6)
     RETURNING id`,
    [
      options.owner ?? DRIVER_A,
      options.status ?? VehicleStatus.PENDING_DOCS,
      options.verified ?? false,
      options.reviewedBy ?? null,
      options.reviewedAt ?? null,
      options.note ?? null,
    ],
  );
  const id = rows[0]?.id;
  assert.ok(id, 'trailer insert must return an id');
  return id;
}

async function ownerOf(table: 'vehicles' | 'trailers', id: string): Promise<string | null> {
  const rows = await queryRows<{ owner_id: string }>(
    db,
    `SELECT owner_id FROM public.${table} WHERE id = $1`,
    [id],
  );
  return rows[0]?.owner_id ?? null;
}

before(async () => {
  db = await createDatabase();
  await applySqlFixture(db, 'auth-stub.sql');

  const available = listMigrations();
  assert.ok(available.length >= 5, 'this suite expects at least Migrations #1 to #5');
  assert.deepEqual(available.slice(0, 5), MIGRATIONS, 'Migrations #1 to #5 must be the first five, in order');
  assert.match(MIGRATION_05, /^\d{14}_fleet_write_hardening\.sql$/);

  appliedMigrations = await applyMigrations(db, { only: MIGRATIONS });
  assert.deepEqual(appliedMigrations, MIGRATIONS);

  await db.exec(`GRANT USAGE ON SCHEMA public TO ${TEST_ROLE};
    GRANT SELECT, INSERT, UPDATE, DELETE
      ON public.users, public.kyc_records, public.vehicles, public.trailers
      TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_current_user_role(),
      public.tld_current_user_role_status() TO ${TEST_ROLE};`);

  await db.exec(`DO $$
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
      CREATE ROLE anon NOLOGIN;
    END IF;
  END
  $$;`);

  await db.exec(`INSERT INTO auth.users (id, email) VALUES
      ('${DRIVER_A}', 'a@tld.test'),
      ('${DRIVER_D}', 'd@tld.test'),
      ('${STAFF}', 's@tld.test'),
      ('${SUPER}', 'su@tld.test');
    INSERT INTO public.users (id, phone, role, role_status) VALUES
      ('${DRIVER_A}', '09120000001', 'driver', 'active'),
      ('${DRIVER_D}', '09120000004', 'driver', 'active'),
      ('${STAFF}', '09120000005', 'ops_admin', 'active'),
      ('${SUPER}', '09120000006', 'super_admin', 'active');`);
});

after(async () => {
  await db.close();
});

// ---------------------------------------------------------------- Group A

test('A1: the suite applied exactly Migrations #1 to #5 in order', async () => {
  assert.deepEqual(appliedMigrations, MIGRATIONS);
  assert.equal(await scalarNumber(`SELECT count(*)::text AS n FROM pg_type WHERE typname = 'user_role'`), 1);
});

test('A2: public.tld_% function set is exactly eight, with no new function', async () => {
  assert.deepEqual(await tldFunctionNames(), TLD_FUNCTIONS);
});

test('A3: Migration #5 adds no table and no column', async () => {
  const tables = await queryRows<{ table_name: string }>(
    db,
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`,
  );
  assert.deepEqual(tables.map((row) => row.table_name), ['kyc_records', 'trailers', 'users', 'vehicles']);
  assert.equal((await columnsOf('vehicles')).length, 19);
  assert.equal((await columnsOf('trailers')).length, 16);
});

test('A4: fleet policy names and count are unchanged, insert policies replaced in place', async () => {
  const vehicles = await policyRows('vehicles');
  const trailers = await policyRows('trailers');
  assert.deepEqual(vehicles.map((row) => row.policyname), [
    'vehicles_delete_staff',
    'vehicles_insert_own',
    'vehicles_select_own',
    'vehicles_select_staff',
    'vehicles_update_own',
    'vehicles_update_staff',
  ]);
  assert.deepEqual(trailers.map((row) => row.policyname), [
    'trailers_delete_staff',
    'trailers_insert_own',
    'trailers_select_own',
    'trailers_select_staff',
    'trailers_update_own',
    'trailers_update_staff',
  ]);
});

test('A5: vehicles_insert_own carries all six conditions and is FOR INSERT', async () => {
  const rows = await policyRows('vehicles');
  const insert = rows.find((row) => row.policyname === 'vehicles_insert_own');
  assert.ok(insert, 'vehicles_insert_own must exist');
  assert.equal(insert.cmd, 'INSERT');
  const check = insert.with_check ?? '';
  assert.match(check, /owner_id = auth\.uid\(\)/);
  assert.match(check, /vehicle_status = 'pending_docs'::vehicle_status/);
  assert.match(check, /vehicle_documents_verified = false/);
  assert.match(check, /reviewed_by IS NULL/);
  assert.match(check, /reviewed_at IS NULL/);
  assert.match(check, /review_note IS NULL/);
});

test('A6: trailers_insert_own carries all six conditions and is FOR INSERT', async () => {
  const rows = await policyRows('trailers');
  const insert = rows.find((row) => row.policyname === 'trailers_insert_own');
  assert.ok(insert, 'trailers_insert_own must exist');
  assert.equal(insert.cmd, 'INSERT');
  const check = insert.with_check ?? '';
  assert.match(check, /owner_id = auth\.uid\(\)/);
  assert.match(check, /vehicle_status = 'pending_docs'::vehicle_status/);
  assert.match(check, /vehicle_documents_verified = false/);
  assert.match(check, /reviewed_by IS NULL/);
  assert.match(check, /reviewed_at IS NULL/);
  assert.match(check, /review_note IS NULL/);
});

test('A7: Migration #5 applies a second time without error and without duplicate objects', async () => {
  await assert.doesNotReject(
    () => applyMigrations(db, { only: [MIGRATION_05] }),
    'a second application must be a no-op',
  );
  assert.deepEqual(await tldFunctionNames(), TLD_FUNCTIONS);
  assert.equal((await policyRows('vehicles')).length, 6);
  assert.equal((await policyRows('trailers')).length, 6);
});

// ---------------------------------------------------------------- Group B

test('B1: a driver may insert own vehicle with no reviewer metadata', async () => {
  await inTransaction(async () => {
    const rows = await actAs(DRIVER_A, () =>
      affected(
        `INSERT INTO public.vehicles
           (owner_id, vehicle_type, vehicle_status, plate_text, plate_normalized,
            plate_type, plate_background_color, vehicle_documents_verified)
         VALUES ($1, 'truck_10w', 'pending_docs', '11 ب 111 11', 'B1', 'private', 'white', false)`,
        [DRIVER_A],
      ),
    );
    assert.equal(rows, 1);
  });
});

test('B2: a driver may not insert own vehicle with reviewed_by = self (RLS WITH CHECK)', async () => {
  await inTransaction(async () => {
    await expectPrivilegeError(
      () =>
        actAs(DRIVER_A, () =>
          affected(
            `INSERT INTO public.vehicles
               (owner_id, vehicle_type, vehicle_status, plate_text, plate_normalized,
                plate_type, plate_background_color, vehicle_documents_verified, reviewed_by)
             VALUES ($1, 'truck_10w', 'pending_docs', '22 ب 222 22', 'B2', 'private', 'white', false, $1)`,
            [DRIVER_A],
          ),
        ),
      RLS_MESSAGE,
      'B2',
    );
  });
});

test('B3: a driver may not insert own vehicle with reviewed_at = now()', async () => {
  await inTransaction(async () => {
    await expectPrivilegeError(
      () =>
        actAs(DRIVER_A, () =>
          affected(
            `INSERT INTO public.vehicles
               (owner_id, vehicle_type, vehicle_status, plate_text, plate_normalized,
                plate_type, plate_background_color, vehicle_documents_verified, reviewed_at)
             VALUES ($1, 'truck_10w', 'pending_docs', '33 ب 333 33', 'B3', 'private', 'white', false, now())`,
            [DRIVER_A],
          ),
        ),
      RLS_MESSAGE,
      'B3',
    );
  });
});

test('B4: a driver may not insert own vehicle with a review_note', async () => {
  await inTransaction(async () => {
    await expectPrivilegeError(
      () =>
        actAs(DRIVER_A, () =>
          affected(
            `INSERT INTO public.vehicles
               (owner_id, vehicle_type, vehicle_status, plate_text, plate_normalized,
                plate_type, plate_background_color, vehicle_documents_verified, review_note)
             VALUES ($1, 'truck_10w', 'pending_docs', '44 ب 444 44', 'B4', 'private', 'white', false, 'forged')`,
            [DRIVER_A],
          ),
        ),
      RLS_MESSAGE,
      'B4',
    );
  });
});

test('B5: a forged insert refuses, and a valid insert still succeeds after the rollback', async () => {
  await inTransaction(async () => {
    await db.exec('SAVEPOINT b5');
    await expectPrivilegeError(
      () =>
        actAs(DRIVER_A, () =>
          affected(
            `INSERT INTO public.vehicles
               (owner_id, vehicle_type, vehicle_status, plate_text, plate_normalized,
                plate_type, plate_background_color, vehicle_documents_verified, review_note)
             VALUES ($1, 'truck_10w', 'pending_docs', '55 ب 555 55', 'B5', 'private', 'white', false, 'forged')`,
            [DRIVER_A],
          ),
        ),
      RLS_MESSAGE,
      'B5 forged',
    );
    await db.exec('ROLLBACK TO SAVEPOINT b5');
    const rows = await actAs(DRIVER_A, () =>
      affected(
        `INSERT INTO public.vehicles
           (owner_id, vehicle_type, vehicle_status, plate_text, plate_normalized,
            plate_type, plate_background_color, vehicle_documents_verified)
         VALUES ($1, 'truck_10w', 'pending_docs', '66 ب 666 66', 'B5-ok', 'private', 'white', false)`,
        [DRIVER_A],
      ),
    );
    assert.equal(rows, 1);
  });
});

// ---------------------------------------------------------------- Group C

test('C1: a driver may insert own trailer with no reviewer metadata', async () => {
  await inTransaction(async () => {
    const rows = await actAs(DRIVER_A, () =>
      affected(
        `INSERT INTO public.trailers (owner_id, trailer_type, vehicle_status, vehicle_documents_verified)
         VALUES ($1, 'semi_trailer', 'pending_docs', false)`,
        [DRIVER_A],
      ),
    );
    assert.equal(rows, 1);
  });
});

test('C2: a driver may not insert own trailer with reviewed_by = self', async () => {
  await inTransaction(async () => {
    await expectPrivilegeError(
      () =>
        actAs(DRIVER_A, () =>
          affected(
            `INSERT INTO public.trailers
               (owner_id, trailer_type, vehicle_status, vehicle_documents_verified, reviewed_by)
             VALUES ($1, 'semi_trailer', 'pending_docs', false, $1)`,
            [DRIVER_A],
          ),
        ),
      RLS_MESSAGE,
      'C2',
    );
  });
});

test('C3: a driver may not insert own trailer with reviewed_at = now()', async () => {
  await inTransaction(async () => {
    await expectPrivilegeError(
      () =>
        actAs(DRIVER_A, () =>
          affected(
            `INSERT INTO public.trailers
               (owner_id, trailer_type, vehicle_status, vehicle_documents_verified, reviewed_at)
             VALUES ($1, 'semi_trailer', 'pending_docs', false, now())`,
            [DRIVER_A],
          ),
        ),
      RLS_MESSAGE,
      'C3',
    );
  });
});

test('C4: a driver may not insert own trailer with a review_note', async () => {
  await inTransaction(async () => {
    await expectPrivilegeError(
      () =>
        actAs(DRIVER_A, () =>
          affected(
            `INSERT INTO public.trailers
               (owner_id, trailer_type, vehicle_status, vehicle_documents_verified, review_note)
             VALUES ($1, 'semi_trailer', 'pending_docs', false, 'forged')`,
            [DRIVER_A],
          ),
        ),
      RLS_MESSAGE,
      'C4',
    );
  });
});

test('C5: a forged trailer insert refuses, and a valid trailer insert still succeeds', async () => {
  await inTransaction(async () => {
    await db.exec('SAVEPOINT c5');
    await expectPrivilegeError(
      () =>
        actAs(DRIVER_A, () =>
          affected(
            `INSERT INTO public.trailers
               (owner_id, trailer_type, vehicle_status, vehicle_documents_verified, review_note)
             VALUES ($1, 'semi_trailer', 'pending_docs', false, 'forged')`,
            [DRIVER_A],
          ),
        ),
      RLS_MESSAGE,
      'C5 forged',
    );
    await db.exec('ROLLBACK TO SAVEPOINT c5');
    const rows = await actAs(DRIVER_A, () =>
      affected(
        `INSERT INTO public.trailers (owner_id, trailer_type, vehicle_status, vehicle_documents_verified)
         VALUES ($1, 'semi_trailer', 'pending_docs', false)`,
        [DRIVER_A],
      ),
    );
    assert.equal(rows, 1);
  });
});

// ---------------------------------------------------------------- Group F

test('F1: an ops_admin may not change vehicles.owner_id (trigger)', async () => {
  const id = await insertVehicle({ owner: DRIVER_A });
  await inTransaction(async () => {
    await expectPrivilegeError(
      () => actAs(STAFF, () => affected(`UPDATE public.vehicles SET owner_id = $1 WHERE id = $2`, [DRIVER_D, id])),
      OWNER_ID_MESSAGE,
      'F1',
    );
  });
  assert.equal(await ownerOf('vehicles', id), DRIVER_A);
});

test('F2: an ops_admin may not change trailers.owner_id (trigger)', async () => {
  const id = await insertTrailer({ owner: DRIVER_A });
  await inTransaction(async () => {
    await expectPrivilegeError(
      () => actAs(STAFF, () => affected(`UPDATE public.trailers SET owner_id = $1 WHERE id = $2`, [DRIVER_D, id])),
      OWNER_ID_MESSAGE,
      'F2',
    );
  });
  assert.equal(await ownerOf('trailers', id), DRIVER_A);
});

test('F3: a super_admin may not change vehicles.owner_id (trigger)', async () => {
  const id = await insertVehicle({ owner: DRIVER_A });
  await inTransaction(async () => {
    await expectPrivilegeError(
      () => actAs(SUPER, () => affected(`UPDATE public.vehicles SET owner_id = $1 WHERE id = $2`, [DRIVER_D, id])),
      OWNER_ID_MESSAGE,
      'F3',
    );
  });
  assert.equal(await ownerOf('vehicles', id), DRIVER_A);
});

test('F4: the owning driver may not hand a vehicle to another driver', async () => {
  const id = await insertVehicle({ owner: DRIVER_A });
  await inTransaction(async () => {
    await expectPrivilegeError(
      () => actAs(DRIVER_A, () => affected(`UPDATE public.vehicles SET owner_id = $1 WHERE id = $2`, [DRIVER_D, id])),
      OWNER_ID_MESSAGE,
      'F4',
    );
  });
  assert.equal(await ownerOf('vehicles', id), DRIVER_A);
});

test('F5: the backend service role may change vehicles.owner_id', async () => {
  const id = await insertVehicle({ owner: DRIVER_A });
  const rows = await affected(`UPDATE public.vehicles SET owner_id = $1 WHERE id = $2`, [DRIVER_D, id]);
  assert.equal(rows, 1);
  assert.equal(await ownerOf('vehicles', id), DRIVER_D);
});

test('F6: the backend service role may change trailers.owner_id', async () => {
  const id = await insertTrailer({ owner: DRIVER_A });
  const rows = await affected(`UPDATE public.trailers SET owner_id = $1 WHERE id = $2`, [DRIVER_D, id]);
  assert.equal(rows, 1);
  assert.equal(await ownerOf('trailers', id), DRIVER_D);
});

// ---------------------------------------------------------------- Group G

test('G1: a driver may not change reviewed_by on a pending vehicle', async () => {
  const id = await insertVehicle({ owner: DRIVER_A });
  await inTransaction(async () => {
    await expectPrivilegeError(
      () => actAs(DRIVER_A, () => affected(`UPDATE public.vehicles SET reviewed_by = $1 WHERE id = $2`, [DRIVER_A, id])),
      REVIEWER_STAFF_MESSAGE,
      'G1',
    );
  });
});

test('G2: a driver may not change review_note on a pending trailer', async () => {
  const id = await insertTrailer({ owner: DRIVER_A });
  await inTransaction(async () => {
    await expectPrivilegeError(
      () => actAs(DRIVER_A, () => affected(`UPDATE public.trailers SET review_note = 'note' WHERE id = $1`, [id])),
      REVIEWER_STAFF_MESSAGE,
      'G2',
    );
  });
});

test('G3: an ops_admin approves with own identity and timestamp', async () => {
  const id = await insertVehicle({ owner: DRIVER_A, status: VehicleStatus.UNDER_REVIEW });
  await inTransaction(async () => {
    const rows = await actAs(STAFF, () =>
      affected(`UPDATE public.vehicles SET vehicle_status = 'approved', reviewed_by = $1, reviewed_at = now() WHERE id = $2`, [
        STAFF,
        id,
      ]),
    );
    assert.equal(rows, 1);
    const stored = await queryRows<{ vehicle_status: string; reviewed_by: string; has_at: boolean }>(
      db,
      `SELECT vehicle_status, reviewed_by, reviewed_at IS NOT NULL AS has_at FROM public.vehicles WHERE id = $1`,
      [id],
    );
    assert.equal(stored[0]?.vehicle_status, 'approved');
    assert.equal(stored[0]?.reviewed_by, STAFF);
    assert.equal(stored[0]?.has_at, true);
  });
});

test('G4: an ops_admin rejects with own identity, clearing documents_verified', async () => {
  const id = await insertVehicle({ owner: DRIVER_A, status: VehicleStatus.UNDER_REVIEW, verified: true });
  await inTransaction(async () => {
    const rows = await actAs(STAFF, () =>
      affected(
        `UPDATE public.vehicles
            SET vehicle_status = 'pending_docs', vehicle_documents_verified = false,
                reviewed_by = $1, reviewed_at = now()
          WHERE id = $2`,
        [STAFF, id],
      ),
    );
    assert.equal(rows, 1);
  });
});

test('G5: approved -> suspended succeeds without rewiring reviewer metadata', async () => {
  const id = await insertVehicle({
    owner: DRIVER_A,
    status: VehicleStatus.APPROVED,
    verified: true,
    reviewedBy: STAFF,
    reviewedAt: new Date('2026-12-01T10:00:00Z').toISOString(),
  });
  const before = await queryRows<{ reviewed_by: string; reviewed_at: string }>(
    db,
    `SELECT reviewed_by, reviewed_at FROM public.vehicles WHERE id = $1`,
    [id],
  );
  await db.exec('BEGIN');
  try {
    const changed = await actAs(STAFF, () =>
      affected(`UPDATE public.vehicles SET vehicle_status = 'suspended' WHERE id = $1`, [id]),
    );
    assert.equal(changed, 1);
    await db.exec('COMMIT');
  } catch (error) {
    await db.exec('ROLLBACK');
    throw error;
  }
  const after = await queryRows<{ reviewed_by: string; reviewed_at: string }>(
    db,
    `SELECT reviewed_by, reviewed_at FROM public.vehicles WHERE id = $1`,
    [id],
  );
  assert.equal(after[0]?.reviewed_by, before[0]?.reviewed_by);
  assert.equal(new Date(after[0]?.reviewed_at ?? 0).getTime(), new Date(before[0]?.reviewed_at ?? 0).getTime());
});

test('G6: a non-staff reviewer write is still refused after the insert hardening', async () => {
  const id = await insertVehicle({ owner: DRIVER_A, note: null });
  await inTransaction(async () => {
    await expectPrivilegeError(
      () => actAs(DRIVER_A, () => affected(`UPDATE public.vehicles SET reviewed_at = now() WHERE id = $1`, [id])),
      REVIEWER_STAFF_MESSAGE,
      'G6',
    );
  });
});

test('G7: a service-role approval without reviewer fields succeeds and leaves reviewed_at NULL', async () => {
  const id = await insertVehicle({ owner: DRIVER_A, status: VehicleStatus.UNDER_REVIEW });
  await asOwner(async () => {
    const rows = await affected(`UPDATE public.vehicles SET vehicle_status = 'approved' WHERE id = $1`, [id]);
    assert.equal(rows, 1);
    const stored = await queryRows<{ reviewed_by: string | null; reviewed_at: string | null }>(
      db,
      `SELECT reviewed_by, reviewed_at FROM public.vehicles WHERE id = $1`,
      [id],
    );
    assert.equal(stored[0]?.reviewed_by, null);
    assert.equal(stored[0]?.reviewed_at, null);
  });
});

// ---------------------------------------------------------------- Group H

test('H1: authenticated has USAGE on schema public', async () => {
  assert.equal(await scalarNumber(`SELECT has_schema_privilege('authenticated', 'public', 'USAGE')::int AS n`), 1);
});

test('H2: public.users grants SELECT, UPDATE, DELETE and never INSERT', async () => {
  const privileges = await queryRows<{ priv: string; granted: boolean }>(
    db,
    `SELECT p AS priv, has_table_privilege('authenticated', 'public.users', p) AS granted
       FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) AS p ORDER BY p`,
  );
  assert.deepEqual(privileges, [
    { priv: 'DELETE', granted: true },
    { priv: 'INSERT', granted: false },
    { priv: 'SELECT', granted: true },
    { priv: 'UPDATE', granted: true },
  ]);
});

test('H3: public.kyc_records grants SELECT, INSERT, UPDATE and never DELETE', async () => {
  const privileges = await queryRows<{ priv: string; granted: boolean }>(
    db,
    `SELECT p AS priv, has_table_privilege('authenticated', 'public.kyc_records', p) AS granted
       FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) AS p ORDER BY p`,
  );
  assert.deepEqual(privileges, [
    { priv: 'DELETE', granted: false },
    { priv: 'INSERT', granted: true },
    { priv: 'SELECT', granted: true },
    { priv: 'UPDATE', granted: true },
  ]);
});

test('H4: public.vehicles grants SELECT, INSERT, UPDATE, DELETE', async () => {
  for (const privilege of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
    assert.equal(
      await scalarNumber(
        `SELECT has_table_privilege('authenticated', 'public.vehicles', $1)::int AS n`,
        [privilege],
      ),
      1,
      `vehicles: ${privilege} must be granted`,
    );
  }
});

test('H5: public.trailers grants SELECT, INSERT, UPDATE, DELETE', async () => {
  for (const privilege of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
    assert.equal(
      await scalarNumber(
        `SELECT has_table_privilege('authenticated', 'public.trailers', $1)::int AS n`,
        [privilege],
      ),
      1,
      `trailers: ${privilege} must be granted`,
    );
  }
});

test('H6: anon receives no privilege on any public table', async () => {
  const rows = await queryRows<{ tbl: string; priv: string; granted: boolean }>(
    db,
    `SELECT t AS tbl, p AS priv, has_table_privilege('anon', ('public.' || t)::regclass, p) AS granted
       FROM unnest(ARRAY['users','kyc_records','vehicles','trailers']) AS t
       CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) AS p
      WHERE has_table_privilege('anon', ('public.' || t)::regclass, p)`,
  );
  assert.deepEqual(rows, []);
});

test('H7: PUBLIC has no EXECUTE on any guard trigger function', async () => {
  for (const fn of ['tld_fleet_guard_review', 'tld_kyc_guard_review', 'tld_users_guard_privileged_columns']) {
    assert.equal(
      await scalarNumber(`SELECT has_function_privilege('anon', $1, 'EXECUTE')::int AS n`, [`public.${fn}()`]),
      0,
      `${fn}: PUBLIC must not hold EXECUTE`,
    );
  }
});
