import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { PGlite } from '@electric-sql/pglite';
import { PlateBackgroundColor, PlateType, VehicleStatus, VehicleType } from '@tld/contracts';
import {
  applyMigrations,
  applySqlFixture,
  createDatabase,
  listMigrations,
  queryRows,
} from './helpers/pglite.js';

/**
 * Migration #3: public.vehicles, public.trailers, their indexes and RLS.
 *
 * Engine: local in-process PGlite/WASM — the Supabase auth schema is a stub,
 * not real Supabase auth. auth.uid() reads app.current_user_id from
 * helpers/auth-stub.sql, which is test-only scaffolding and never deployed.
 * These tests prove the policies behave as written for a non-owner role; they
 * do not prove Supabase JWT verification.
 *
 * Transaction rule for every Group F case (and for any case that mixes
 * contexts):
 *   BEGIN -> owner-context seed -> SET LOCAL ROLE tld_test_user ->
 *   set_config('app.current_user_id', ..., true) -> assertions -> ROLLBACK
 * Never seed after SET LOCAL ROLE. When a case needs an owner-context change
 * mid-transaction (F4, C13), RESET ROLE and clear app.current_user_id first,
 * make the change, then SET LOCAL ROLE again. A statement that raises aborts
 * the transaction, so every expected error is followed by ROLLBACK TO SAVEPOINT
 * before another statement runs; otherwise the next statement fails with 25P02.
 */

const MIGRATION_01 = '20261205172551_core_extensions_enums_and_helpers.sql';
const MIGRATION_02 = '20261206080455_identity_roles_kyc.sql';
const TEST_ROLE = 'tld_test_user';

const VEHICLE_COLUMNS = [
  'id',
  'owner_id',
  'vehicle_type',
  'vehicle_status',
  'plate_text',
  'plate_normalized',
  'plate_type',
  'plate_background_color',
  'vehicle_documents_verified',
  'make',
  'model_name',
  'manufacture_year',
  'capacity_kg',
  'notes',
  'created_at',
  'updated_at',
];

const TRAILER_COLUMNS = [
  'id',
  'owner_id',
  'trailer_type',
  'vehicle_status',
  'plate_text',
  'plate_normalized',
  'plate_type',
  'plate_background_color',
  'vehicle_documents_verified',
  'capacity_kg',
  'notes',
  'created_at',
  'updated_at',
];

const VEHICLE_POLICIES: Record<string, string> = {
  vehicles_delete_staff: 'DELETE',
  vehicles_insert_own: 'INSERT',
  vehicles_select_own: 'SELECT',
  vehicles_select_staff: 'SELECT',
  vehicles_update_own: 'UPDATE',
  vehicles_update_staff: 'UPDATE',
};

const TRAILER_POLICIES: Record<string, string> = {
  trailers_delete_staff: 'DELETE',
  trailers_insert_own: 'INSERT',
  trailers_select_own: 'SELECT',
  trailers_select_staff: 'SELECT',
  trailers_update_own: 'UPDATE',
  trailers_update_staff: 'UPDATE',
};

const TLD_FUNCTIONS = [
  'tld_current_user_role',
  'tld_current_user_role_status',
  'tld_is_canonical_bigint_text',
  'tld_is_within_bigint',
  'tld_kyc_guard_review',
  'tld_updated_at_touch',
  'tld_users_guard_privileged_columns',
];

const DRIVER_A = '11111111-1111-4111-8111-111111111111';
const STAFF = '55555555-5555-4555-8555-555555555555';
const SUPER = '66666666-6666-4666-8666-666666666666';

let db: PGlite;
let migration03: string;
let appliedMigrations: string[] = [];

let plateSeq = 0;

/** Distinct non-empty plate values: the unique indexes span the whole table. */
function nextPlate(): string {
  plateSeq += 1;
  return `PLT${String(plateSeq).padStart(6, '0')}`;
}

async function columnsOf(table: string) {
  return queryRows<{
    column_name: string;
    data_type: string;
    udt_name: string;
    is_nullable: string;
    column_default: string | null;
  }>(
    db,
    `SELECT column_name, data_type, udt_name, is_nullable, column_default
       FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = $1
      ORDER BY ordinal_position`,
    [table],
  );
}

async function policyRows(table: string) {
  return queryRows<{ policyname: string; cmd: string }>(
    db,
    `SELECT policyname, cmd
       FROM pg_policies
      WHERE schemaname = 'public' AND tablename = $1
      ORDER BY policyname`,
    [table],
  );
}

async function fleetPolicyCount(): Promise<number> {
  const rows = await queryRows<{ count: string }>(
    db,
    `SELECT count(*)::text AS count
       FROM pg_policies
      WHERE schemaname = 'public' AND tablename IN ('vehicles', 'trailers')`,
  );
  return Number(rows[0]?.count ?? '-1');
}

async function indexRows() {
  return queryRows<{ indexname: string; indexdef: string }>(
    db,
    `SELECT indexname, indexdef
       FROM pg_indexes
      WHERE schemaname = 'public' AND tablename IN ('vehicles', 'trailers')
      ORDER BY indexname`,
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

async function scalarNumber(sql: string, params: unknown[] = []): Promise<number> {
  const rows = await queryRows<{ n: string }>(db, sql, params);
  return Number(rows[0]?.n ?? '-1');
}

async function affected(sql: string, params: unknown[] = []): Promise<number> {
  const result = await db.query(sql, params);
  return result.affectedRows ?? 0;
}

interface VehicleOptions {
  owner?: string;
  type?: VehicleType;
  status?: VehicleStatus;
  plateText?: string;
  plate?: string;
  verified?: boolean;
  year?: number | null;
  capacity?: number | null;
}

async function insertVehicle(options: VehicleOptions = {}): Promise<string> {
  const rows = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.vehicles
       (owner_id, vehicle_type, vehicle_status, plate_text, plate_normalized,
        plate_type, plate_background_color, vehicle_documents_verified, manufacture_year, capacity_kg)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     RETURNING id`,
    [
      options.owner ?? DRIVER_A,
      options.type ?? VehicleType.TRUCK_10W,
      options.status ?? VehicleStatus.PENDING_DOCS,
      options.plateText ?? '12 ب 345 67',
      options.plate ?? nextPlate(),
      PlateType.PUBLIC,
      PlateBackgroundColor.YELLOW,
      options.verified ?? false,
      options.year ?? null,
      options.capacity ?? null,
    ],
  );
  const id = rows[0]?.id;
  assert.ok(id, 'vehicle insert must return an id');
  return id;
}

interface TrailerOptions {
  owner?: string;
  type?: VehicleType;
  status?: VehicleStatus;
  plateText?: string | null;
  plate?: string | null;
  plateType?: PlateType | null;
  color?: PlateBackgroundColor | null;
  verified?: boolean;
  capacity?: number | null;
}

async function insertTrailer(options: TrailerOptions = {}): Promise<string> {
  const plateNull = options.plate === null || options.plateText === null;
  const rows = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.trailers
       (owner_id, trailer_type, vehicle_status, plate_text, plate_normalized,
        plate_type, plate_background_color, vehicle_documents_verified, capacity_kg)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING id`,
    [
      options.owner ?? DRIVER_A,
      options.type ?? VehicleType.SEMI_TRAILER,
      options.status ?? VehicleStatus.PENDING_DOCS,
      options.plateText ?? (plateNull ? null : '22 ب 111 11'),
      options.plate ?? (plateNull ? null : nextPlate()),
      options.plateType ?? (plateNull ? null : PlateType.PUBLIC),
      options.color ?? (plateNull ? null : PlateBackgroundColor.YELLOW),
      options.verified ?? false,
      options.capacity ?? null,
    ],
  );
  const id = rows[0]?.id;
  assert.ok(id, 'trailer insert must return an id');
  return id;
}

async function inTransaction<T>(fn: () => Promise<T>): Promise<T> {
  await db.exec('BEGIN');
  try {
    return await fn();
  } finally {
    await db.exec('ROLLBACK');
  }
}

/**
 * Switches the session to the non-owner test role with a transaction-local
 * current user. Must be called inside a transaction; ROLLBACK reverts both the
 * role and the GUC, so no identity leaks into the next case.
 */
async function actAs<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  await db.query("SELECT set_config('app.current_user_id', $1, true)", [userId]);
  await db.exec(`SET LOCAL ROLE ${TEST_ROLE}`);
  return fn();
}

/** Back to the owning session role mid-transaction, with no current user. */
async function asOwner<T>(fn: () => Promise<T>): Promise<T> {
  await db.exec('RESET ROLE');
  await db.query("SELECT set_config('app.current_user_id', '', true)");
  return fn();
}

async function savepoint(name: string): Promise<void> {
  await db.exec(`SAVEPOINT ${name}`);
}

async function rollbackToSavepoint(name: string): Promise<void> {
  await db.exec(`ROLLBACK TO SAVEPOINT ${name}`);
}

async function expectSqlState(
  operation: () => Promise<unknown>,
  code: string,
  label: string,
  constraint?: string,
): Promise<void> {
  await assert.rejects(operation, (error: unknown) => {
    const pgError = error as { code?: string; constraint?: string };
    assert.equal(pgError.code, code, `${label}: expected SQLSTATE ${code}`);
    if (constraint !== undefined) {
      assert.equal(pgError.constraint, constraint, `${label}: expected constraint ${constraint}`);
    }
    return true;
  });
}

async function expectRlsDenied(operation: () => Promise<unknown>, label: string): Promise<void> {
  await assert.rejects(operation, (error: unknown) => {
    const pgError = error as { code?: string; message?: string };
    assert.equal(pgError.code, '42501', `${label}: expected insufficient_privilege`);
    assert.match(pgError.message ?? '', /row-level security/i, `${label}: expected an RLS denial`);
    return true;
  });
}

async function expectPrivilegeError(
  operation: () => Promise<unknown>,
  label: string,
): Promise<void> {
  await assert.rejects(operation, (error: unknown) => {
    const pgError = error as { code?: string };
    assert.equal(pgError.code, '42501', `${label}: expected insufficient_privilege`);
    return true;
  });
}

before(async () => {
  db = await createDatabase();

  await applySqlFixture(db, 'auth-stub.sql');

  const migrations = listMigrations();
  assert.ok(migrations.length >= 3, 'this suite expects Migrations #1, #2 and #3');
  assert.equal(migrations[0], MIGRATION_01);
  assert.equal(migrations[1], MIGRATION_02);
  migration03 = migrations[2] as string;
  assert.match(migration03, /^\d{14}_fleet_vehicles_trailers\.sql$/);

  appliedMigrations = await applyMigrations(db, {
    only: [MIGRATION_01, MIGRATION_02, migration03],
  });

  // Mirror of the grants in 02_migration_02_identity_roles_kyc.test.ts:225-229,
  // plus the fleet tables. Migration #3 grants nothing itself: Supabase grants
  // the authenticated role through its default privileges, which PGlite lacks.
  await db.exec(`
    GRANT USAGE ON SCHEMA public TO ${TEST_ROLE};
    GRANT SELECT, INSERT, UPDATE ON public.users, public.kyc_records TO ${TEST_ROLE};
    GRANT DELETE ON public.users TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_current_user_role() TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_current_user_role_status() TO ${TEST_ROLE};
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.vehicles, public.trailers TO ${TEST_ROLE};
  `);

  const engine = await queryRows<{ server_version: string }>(db, 'SHOW server_version');
  const version = await queryRows<{ version: string }>(db, 'SELECT version() AS version');
  console.log(
    '# engine: local in-process PGlite/WASM — auth schema is a stub, not real Supabase auth',
  );
  console.log(
    `# SHOW server_version: ${engine[0]?.server_version ?? 'unknown'} | SELECT version(): ${
      version[0]?.version ?? 'unknown'
    }`,
  );

  await db.query('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [
    DRIVER_A,
    '09120000001@tld.test',
  ]);
  await db.query('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [
    STAFF,
    '09120000005@tld.test',
  ]);
  await db.query('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [
    SUPER,
    '09120000006@tld.test',
  ]);

  await db.query(
    `INSERT INTO public.users (id, phone, role, role_status)
     VALUES ($1, '09120000001', 'driver', 'active'),
            ($2, '09120000005', 'ops_admin', 'active'),
            ($3, '09120000006', 'super_admin', 'active')`,
    [DRIVER_A, STAFF, SUPER],
  );
});

after(async () => {
  await db.close();
});

// ---------------------------------------------------------------------------
// Group A: application
// ---------------------------------------------------------------------------

test('A1: Migration #3 applies after Migrations #1 and #2', () => {
  assert.deepEqual(appliedMigrations, [MIGRATION_01, MIGRATION_02, migration03]);
});

test('A2: Migration #3 applies a second time without duplicating objects', async () => {
  const policiesBefore = await fleetPolicyCount();
  const indexesBefore = (await indexRows()).length;
  assert.equal(policiesBefore, 12);
  assert.equal(indexesBefore, 6, 'four created indexes plus the two primary keys');

  await applyMigrations(db, { only: [migration03] });

  assert.equal(await fleetPolicyCount(), policiesBefore, 're-application must not add policies');
  assert.equal((await indexRows()).length, indexesBefore, 're-application must not add indexes');
  assert.deepEqual(await tldFunctionNames(), TLD_FUNCTIONS, 'no function may be added');
  assert.deepEqual(await triggerNames('vehicles'), ['vehicles_updated_at']);
  assert.deepEqual(await triggerNames('trailers'), ['trailers_updated_at']);
});

test('A3: this suite applies exactly Migrations #1 to #3, with no Migration #4 object', async () => {
  assert.deepEqual(appliedMigrations, [MIGRATION_01, MIGRATION_02, migration03]);

  const functions = await tldFunctionNames();
  assert.ok(
    !functions.includes('tld_fleet_guard_review'),
    'public.tld_fleet_guard_review belongs to Migration #4 and must not exist here',
  );

  assert.ok(
    !(await triggerNames('vehicles')).includes('tld_fleet_guard_review'),
    'the vehicles trigger set must not carry the Migration #4 guard',
  );
});

// ---------------------------------------------------------------------------
// Group B: structure
// ---------------------------------------------------------------------------

test('B1: vehicles has exactly 16 named columns', async () => {
  const columns = await columnsOf('vehicles');
  assert.deepEqual(
    columns.map((column) => column.column_name),
    VEHICLE_COLUMNS,
  );
  assert.equal(columns.length, 16);
});

test('B2: vehicle enum columns use the Migration #1 enum types', async () => {
  const byName = new Map((await columnsOf('vehicles')).map((column) => [column.column_name, column]));
  assert.equal(byName.get('vehicle_type')?.udt_name, 'vehicle_type');
  assert.equal(byName.get('vehicle_type')?.data_type, 'USER-DEFINED');
  assert.equal(byName.get('vehicle_status')?.udt_name, 'vehicle_status');
  assert.equal(byName.get('plate_type')?.udt_name, 'plate_type');
  assert.equal(byName.get('plate_background_color')?.udt_name, 'plate_background_color');
  assert.equal(byName.get('owner_id')?.udt_name, 'uuid');
  assert.equal(byName.get('plate_text')?.data_type, 'text');
  assert.equal(byName.get('plate_normalized')?.data_type, 'text');
  assert.equal(byName.get('capacity_kg')?.data_type, 'integer');
  assert.equal(byName.get('manufacture_year')?.data_type, 'smallint');
});

test('B3: vehicles plate columns and owner are NOT NULL', async () => {
  const byName = new Map((await columnsOf('vehicles')).map((column) => [column.column_name, column]));
  assert.equal(byName.get('owner_id')?.is_nullable, 'NO');
  assert.equal(byName.get('plate_text')?.is_nullable, 'NO');
  assert.equal(byName.get('plate_normalized')?.is_nullable, 'NO');
  assert.equal(byName.get('vehicle_type')?.is_nullable, 'NO');
  assert.equal(byName.get('vehicle_status')?.is_nullable, 'NO');
  assert.match(byName.get('vehicle_status')?.column_default ?? '', /^'pending_docs'::vehicle_status$/);
  assert.match(byName.get('vehicle_documents_verified')?.column_default ?? '', /^false$/);
});

test('B4: trailers has exactly 13 named columns', async () => {
  const columns = await columnsOf('trailers');
  assert.deepEqual(
    columns.map((column) => column.column_name),
    TRAILER_COLUMNS,
  );
  assert.equal(columns.length, 13);
});

test('B5: trailer plate fields are nullable, trailer_type is not', async () => {
  const byName = new Map((await columnsOf('trailers')).map((column) => [column.column_name, column]));
  assert.equal(byName.get('trailer_type')?.is_nullable, 'NO');
  assert.equal(byName.get('trailer_type')?.udt_name, 'vehicle_type');
  assert.equal(byName.get('plate_text')?.is_nullable, 'YES');
  assert.equal(byName.get('plate_normalized')?.is_nullable, 'YES');
  assert.equal(byName.get('plate_type')?.is_nullable, 'YES');
  assert.equal(byName.get('plate_background_color')?.is_nullable, 'YES');
  assert.match(byName.get('vehicle_status')?.column_default ?? '', /^'pending_docs'::vehicle_status$/);
});

test('B6: vehicles carries exactly the updated_at trigger', async () => {
  assert.deepEqual(await triggerNames('vehicles'), ['vehicles_updated_at']);
});

test('B7: trailers carries exactly the updated_at trigger', async () => {
  assert.deepEqual(await triggerNames('trailers'), ['trailers_updated_at']);
});

test('B8: the four named indexes exist, the plate ones unique and partial', async () => {
  const rows = await indexRows();
  const byName = new Map(rows.map((row) => [row.indexname, row.indexdef]));

  for (const name of [
    'vehicles_owner_id_idx',
    'trailers_owner_id_idx',
    'vehicles_plate_normalized_active_uniq',
    'trailers_plate_normalized_active_uniq',
  ]) {
    assert.ok(byName.has(name), `${name} must exist`);
  }

  assert.doesNotMatch(byName.get('vehicles_owner_id_idx') ?? '', /UNIQUE/);
  assert.doesNotMatch(byName.get('trailers_owner_id_idx') ?? '', /UNIQUE/);

  for (const name of [
    'vehicles_plate_normalized_active_uniq',
    'trailers_plate_normalized_active_uniq',
  ]) {
    const definition = byName.get(name) ?? '';
    assert.match(definition, /CREATE UNIQUE INDEX/, `${name} must be unique`);
    assert.match(definition, /WHERE/, `${name} must be partial`);
  }
  assert.match(
    byName.get('vehicles_plate_normalized_active_uniq') ?? '',
    /vehicle_status <> 'retired'/,
  );
});

test('B9: no new functions; the seven tld_ helpers are unchanged', async () => {
  assert.deepEqual(await tldFunctionNames(), TLD_FUNCTIONS);
});

// ---------------------------------------------------------------------------
// Group C: constraints
// ---------------------------------------------------------------------------

test('C1: vehicles plate_text blank is rejected', async () => {
  await inTransaction(async () => {
    await expectSqlState(
      () =>
        db.query(
          `INSERT INTO public.vehicles (owner_id, vehicle_type, plate_text, plate_normalized, plate_type, plate_background_color)
           VALUES ($1, 'truck_10w', '', $2, 'public', 'yellow')`,
          [DRIVER_A, nextPlate()],
        ),
      '23514',
      'C1',
      'vehicles_plate_text_nonempty',
    );
  });
});

test('C2: vehicles plate_text of spaces only is rejected', async () => {
  await inTransaction(async () => {
    await expectSqlState(
      () =>
        db.query(
          `INSERT INTO public.vehicles (owner_id, vehicle_type, plate_text, plate_normalized, plate_type, plate_background_color)
           VALUES ($1, 'truck_10w', '   ', $2, 'public', 'yellow')`,
          [DRIVER_A, nextPlate()],
        ),
      '23514',
      'C2',
      'vehicles_plate_text_nonempty',
    );
  });
});

test('C3: plate_normalized blank is rejected, dashes are accepted', async () => {
  await inTransaction(async () => {
    await savepoint('c3');
    await expectSqlState(
      () =>
        db.query(
          `INSERT INTO public.vehicles (owner_id, vehicle_type, plate_text, plate_normalized, plate_type, plate_background_color)
           VALUES ($1, 'truck_10w', '10 ع 205 20', '', 'public', 'yellow')`,
          [DRIVER_A],
        ),
      '23514',
      'C3 blank',
      'vehicles_plate_normalized_nonempty',
    );
    await rollbackToSavepoint('c3');

    const rows = await affected(
      `INSERT INTO public.vehicles (owner_id, vehicle_type, plate_text, plate_normalized, plate_type, plate_background_color)
       VALUES ($1, 'truck_10w', '10 ع 205 20', '10-ع-205-20', 'public', 'yellow')`,
      [DRIVER_A],
    );
    assert.equal(rows, 1, 'normalized plate with dashes must be accepted');
  });
});

test('C4: manufacture_year accepts 1300-1430 and NULL only', async () => {
  await inTransaction(async () => {
    const insertYear = (year: number | null) =>
      db.query(
        `INSERT INTO public.vehicles
           (owner_id, vehicle_type, plate_text, plate_normalized, plate_type, plate_background_color, manufacture_year)
         VALUES ($1, 'truck_10w', '12 ب 345 67', $2, 'public', 'yellow', $3)`,
        [DRIVER_A, nextPlate(), year],
      );

    await savepoint('c4');
    await expectSqlState(() => insertYear(1299), '23514', 'C4 1299', 'vehicles_manufacture_year_range');
    await rollbackToSavepoint('c4');
    assert.equal(await affected(`INSERT INTO public.vehicles
        (owner_id, vehicle_type, plate_text, plate_normalized, plate_type, plate_background_color, manufacture_year)
      VALUES ($1, 'truck_10w', '12 ب 345 67', $2, 'public', 'yellow', 1300)`, [
      DRIVER_A,
      nextPlate(),
    ]), 1, '1300 must be accepted');

    assert.equal(await affected(`INSERT INTO public.vehicles
        (owner_id, vehicle_type, plate_text, plate_normalized, plate_type, plate_background_color, manufacture_year)
      VALUES ($1, 'truck_10w', '12 ب 345 67', $2, 'public', 'yellow', 1430)`, [
      DRIVER_A,
      nextPlate(),
    ]), 1, '1430 must be accepted');

    await savepoint('c4b');
    await expectSqlState(() => insertYear(1431), '23514', 'C4 1431', 'vehicles_manufacture_year_range');
    await rollbackToSavepoint('c4b');

    assert.equal(await affected(`INSERT INTO public.vehicles
        (owner_id, vehicle_type, plate_text, plate_normalized, plate_type, plate_background_color, manufacture_year)
      VALUES ($1, 'truck_10w', '12 ب 345 67', $2, 'public', 'yellow', NULL)`, [
      DRIVER_A,
      nextPlate(),
    ]), 1, 'NULL year must be accepted');
  });
});

test('C5: capacity_kg must be positive or NULL', async () => {
  await inTransaction(async () => {
    await savepoint('c5');
    await expectSqlState(
      () =>
        db.query(
          `INSERT INTO public.vehicles (owner_id, vehicle_type, plate_text, plate_normalized, plate_type, plate_background_color, capacity_kg)
           VALUES ($1, 'truck_10w', '12 ب 345 67', $2, 'public', 'yellow', 0)`,
          [DRIVER_A, nextPlate()],
        ),
      '23514',
      'C5 zero',
      'vehicles_capacity_kg_positive',
    );
    await rollbackToSavepoint('c5');

    assert.equal(await affected(
      `INSERT INTO public.vehicles (owner_id, vehicle_type, plate_text, plate_normalized, plate_type, plate_background_color, capacity_kg)
       VALUES ($1, 'truck_10w', '12 ب 345 67', $2, 'public', 'yellow', 1)`,
      [DRIVER_A, nextPlate()],
    ), 1, 'capacity 1 must be accepted');

    assert.equal(await affected(
      `INSERT INTO public.vehicles (owner_id, vehicle_type, plate_text, plate_normalized, plate_type, plate_background_color, capacity_kg)
       VALUES ($1, 'truck_10w', '12 ب 345 67', $2, 'public', 'yellow', NULL)`,
      [DRIVER_A, nextPlate()],
    ), 1, 'NULL capacity must be accepted');
  });
});

test('C6: a trailer with plate_text but no plate_normalized is rejected', async () => {
  await inTransaction(async () => {
    await expectSqlState(
      () =>
        db.query(
          `INSERT INTO public.trailers (owner_id, trailer_type, plate_text)
           VALUES ($1, 'trailer', '22 ب 111 11')`,
          [DRIVER_A],
        ),
      '23514',
      'C6',
      'trailers_plate_consistency',
    );
  });
});

test('C7: a trailer with plate_normalized but no plate_text is rejected', async () => {
  await inTransaction(async () => {
    await expectSqlState(
      () =>
        db.query(
          `INSERT INTO public.trailers (owner_id, trailer_type, plate_normalized)
           VALUES ($1, 'trailer', $2)`,
          [DRIVER_A, nextPlate()],
        ),
      '23514',
      'C7',
      'trailers_plate_consistency',
    );
  });
});

test('C8: trailers plate fields are all empty or all set', async () => {
  await inTransaction(async () => {
    assert.equal(await affected(
      `INSERT INTO public.trailers (owner_id, trailer_type) VALUES ($1, 'trailer')`,
      [DRIVER_A],
    ), 1, 'all four plate fields NULL must be accepted');

    assert.equal(await affected(
      `INSERT INTO public.trailers
         (owner_id, trailer_type, plate_text, plate_normalized, plate_type, plate_background_color)
       VALUES ($1, 'semi_trailer', '22 ب 111 11', $2, 'public', 'yellow')`,
      [DRIVER_A, nextPlate()],
    ), 1, 'all four plate fields set must be accepted');
  });
});

test('C9: trailer capacity_kg must be positive or NULL', async () => {
  await inTransaction(async () => {
    await savepoint('c9');
    await expectSqlState(
      () =>
        db.query(
          `INSERT INTO public.trailers (owner_id, trailer_type, capacity_kg)
           VALUES ($1, 'trailer', 0)`,
          [DRIVER_A],
        ),
      '23514',
      'C9 zero',
      'trailers_capacity_kg_positive',
    );
    await rollbackToSavepoint('c9');

    assert.equal(await affected(
      `INSERT INTO public.trailers (owner_id, trailer_type, capacity_kg) VALUES ($1, 'trailer', NULL)`,
      [DRIVER_A],
    ), 1, 'NULL trailer capacity must be accepted');
  });
});

test('C10: vehicles rejects trailer and semi_trailer types', async () => {
  await inTransaction(async () => {
    await savepoint('c10');
    await expectSqlState(
      () =>
        db.query(
          `INSERT INTO public.vehicles (owner_id, vehicle_type, plate_text, plate_normalized, plate_type, plate_background_color)
           VALUES ($1, 'trailer', '12 ب 345 67', $2, 'public', 'yellow')`,
          [DRIVER_A, nextPlate()],
        ),
      '23514',
      'C10 trailer',
      'vehicles_motorized_type',
    );
    await rollbackToSavepoint('c10');

    assert.equal(await affected(
      `INSERT INTO public.vehicles (owner_id, vehicle_type, plate_text, plate_normalized, plate_type, plate_background_color)
       VALUES ($1, 'tractor_unit', '12 ب 345 67', $2, 'public', 'yellow')`,
      [DRIVER_A, nextPlate()],
    ), 1, 'tractor_unit must be accepted');
  });
});

test('C11: trailers accepts only trailer and semi_trailer types', async () => {
  await inTransaction(async () => {
    await savepoint('c11');
    await expectSqlState(
      () =>
        db.query(
          `INSERT INTO public.trailers (owner_id, trailer_type) VALUES ($1, 'truck_10w')`,
          [DRIVER_A],
        ),
      '23514',
      'C11 truck',
      'trailers_type_check',
    );
    await rollbackToSavepoint('c11');

    assert.equal(await affected(
      `INSERT INTO public.trailers (owner_id, trailer_type) VALUES ($1, 'semi_trailer')`,
      [DRIVER_A],
    ), 1, 'semi_trailer must be accepted');
  });
});

test('C12: a trailer with a plate type but no plate text is rejected', async () => {
  await inTransaction(async () => {
    await expectSqlState(
      () =>
        db.query(
          `INSERT INTO public.trailers (owner_id, trailer_type, plate_type)
           VALUES ($1, 'trailer', 'public')`,
          [DRIVER_A],
        ),
      '23514',
      'C12',
      'trailers_plate_consistency',
    );
  });
});

test('C13: duplicate live plate is rejected, retired rows do not reserve the plate', async () => {
  await inTransaction(async () => {
    const plate = nextPlate();
    const firstId = await insertVehicle({ plate });

    await savepoint('c13');
    await expectSqlState(
      () => insertVehicle({ plate }),
      '23505',
      'C13 duplicate',
      'vehicles_plate_normalized_active_uniq',
    );
    await rollbackToSavepoint('c13');

    await asOwner(async () => {
      await affected(`UPDATE public.vehicles SET vehicle_status = 'retired' WHERE id = $1`, [firstId]);
    });

    const rows = await affected(
      `INSERT INTO public.vehicles (owner_id, vehicle_type, plate_text, plate_normalized, plate_type, plate_background_color)
       VALUES ($1, 'truck_6w', '12 ب 345 67', $2, 'public', 'yellow')`,
      [DRIVER_A, plate],
    );
    assert.equal(rows, 1, 'a retired row must not block the same plate');
  });
});

// ---------------------------------------------------------------------------
// Group D: triggers
// ---------------------------------------------------------------------------

test('D1: inserting a vehicle sets created_at and updated_at', async () => {
  await inTransaction(async () => {
    const id = await insertVehicle();
    const rows = await queryRows<{ same: boolean; present: boolean }>(
      db,
      `SELECT created_at = updated_at AS same,
              (created_at IS NOT NULL AND updated_at IS NOT NULL) AS present
         FROM public.vehicles WHERE id = $1`,
      [id],
    );
    assert.equal(rows[0]?.present, true);
    assert.equal(rows[0]?.same, true);
  });
});

test('D2: updating a vehicle changes updated_at only', async () => {
  const id = await insertVehicle({ owner: DRIVER_A });
  try {
    const read = () =>
      queryRows<{ created: number; updated: number }>(
        db,
        `SELECT extract(epoch FROM created_at)::float8 AS created,
                extract(epoch FROM updated_at)::float8 AS updated
           FROM public.vehicles WHERE id = $1`,
        [id],
      );
    const beforeRow = (await read())[0];
    assert.ok(beforeRow, 'seeded vehicle must be readable');

    await new Promise((resolve) => setTimeout(resolve, 10));
    await affected(`UPDATE public.vehicles SET make = 'Volvo' WHERE id = $1`, [id]);

    const afterRow = (await read())[0];
    assert.ok(afterRow, 'updated vehicle must be readable');
    assert.equal(afterRow.created, beforeRow.created, 'created_at must not change');
    assert.ok(afterRow.updated > beforeRow.updated, 'updated_at must move forward');
  } finally {
    await affected(`DELETE FROM public.vehicles WHERE id = $1`, [id]);
  }
});

test('D3: updating a trailer changes updated_at', async () => {
  const id = await insertTrailer({ owner: DRIVER_A });
  try {
    const read = () =>
      queryRows<{ updated: number }>(
        db,
        `SELECT extract(epoch FROM updated_at)::float8 AS updated FROM public.trailers WHERE id = $1`,
        [id],
      );
    const beforeRow = (await read())[0];
    assert.ok(beforeRow);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await affected(`UPDATE public.trailers SET notes = 'edited' WHERE id = $1`, [id]);
    const afterRow = (await read())[0];
    assert.ok(afterRow);
    assert.ok(afterRow.updated > beforeRow.updated, 'updated_at must move forward');
  } finally {
    await affected(`DELETE FROM public.trailers WHERE id = $1`, [id]);
  }
});

// ---------------------------------------------------------------------------
// Group E: RLS surface
// ---------------------------------------------------------------------------

test('E1: RLS is enabled on vehicles', async () => {
  const rows = await queryRows<{ rls: boolean }>(
    db,
    `SELECT relrowsecurity AS rls FROM pg_class WHERE oid = 'public.vehicles'::regclass`,
  );
  assert.equal(rows[0]?.rls, true);
});

test('E2: RLS is enabled on trailers', async () => {
  const rows = await queryRows<{ rls: boolean }>(
    db,
    `SELECT relrowsecurity AS rls FROM pg_class WHERE oid = 'public.trailers'::regclass`,
  );
  assert.equal(rows[0]?.rls, true);
});

test('E3: vehicles policy names and commands', async () => {
  const rows = await policyRows('vehicles');
  assert.equal(rows.length, 6);
  assert.deepEqual(
    Object.fromEntries(rows.map((row) => [row.policyname, row.cmd])),
    VEHICLE_POLICIES,
  );
});

test('E4: trailers policy names and commands', async () => {
  const rows = await policyRows('trailers');
  assert.equal(rows.length, 6);
  assert.deepEqual(
    Object.fromEntries(rows.map((row) => [row.policyname, row.cmd])),
    TRAILER_POLICIES,
  );
});

test('E5: the fleet carries twelve policies in total', async () => {
  assert.equal(await fleetPolicyCount(), 12);
});

// ---------------------------------------------------------------------------
// Group F: driver and staff policies
// ---------------------------------------------------------------------------

test('F1: a driver may insert own vehicle but not one owned by someone else', async () => {
  await inTransaction(async () => {
    await actAs(DRIVER_A, async () => {
      const own = await affected(
        `INSERT INTO public.vehicles (owner_id, vehicle_type, plate_text, plate_normalized, plate_type, plate_background_color)
         VALUES ($1, 'truck_10w', '12 ب 345 67', $2, 'public', 'yellow')`,
        [DRIVER_A, nextPlate()],
      );
      assert.equal(own, 1, 'a driver may insert a vehicle owned by themselves');

      await savepoint('f1');
      await expectRlsDenied(
        () =>
          db.query(
            `INSERT INTO public.vehicles (owner_id, vehicle_type, plate_text, plate_normalized, plate_type, plate_background_color)
             VALUES ($1, 'truck_10w', '99 ب 999 99', $2, 'public', 'yellow')`,
            [STAFF, nextPlate()],
          ),
        'F1 other owner',
      );
      await rollbackToSavepoint('f1');
    });
  });
});

test('F2: a driver sees own vehicles only', async () => {
  await inTransaction(async () => {
    await insertVehicle({ owner: DRIVER_A });
    await insertVehicle({ owner: STAFF });

    await actAs(DRIVER_A, async () => {
      assert.equal(
        await scalarNumber('SELECT count(*)::text AS n FROM public.vehicles'),
        1,
        'the driver must see exactly one vehicle',
      );
      assert.equal(
        await scalarNumber('SELECT count(*)::text AS n FROM public.vehicles WHERE owner_id = $1', [
          STAFF,
        ]),
        0,
        'the driver must not see the staff vehicle',
      );
    });
  });
});

test('F3: a driver may edit own pending vehicle', async () => {
  await inTransaction(async () => {
    const id = await insertVehicle({ owner: DRIVER_A });
    await actAs(DRIVER_A, async () => {
      assert.equal(
        await affected(`UPDATE public.vehicles SET make = 'MAN' WHERE id = $1`, [id]),
        1,
      );
    });
  });
});

test('F4: a driver may not edit an approved vehicle', async () => {
  await inTransaction(async () => {
    const id = await insertVehicle({ owner: DRIVER_A });
    await asOwner(async () => {
      await affected(`UPDATE public.vehicles SET vehicle_status = 'approved' WHERE id = $1`, [id]);
    });

    await actAs(DRIVER_A, async () => {
      assert.equal(
        await affected(`UPDATE public.vehicles SET make = 'MAN' WHERE id = $1`, [id]),
        0,
        'USING must filter the approved row',
      );
    });
  });
});

test('F5: staff sees every vehicle', async () => {
  await inTransaction(async () => {
    const id = await insertVehicle({ owner: DRIVER_A });
    await insertVehicle({ owner: STAFF });

    await actAs(STAFF, async () => {
      assert.ok(
        await scalarNumber('SELECT count(*)::text AS n FROM public.vehicles') >= 2,
        'staff must see both vehicles',
      );
      assert.equal(
        await scalarNumber('SELECT count(*)::text AS n FROM public.vehicles WHERE id = $1', [id]),
        1,
        'staff must see the driver vehicle',
      );
    });
  });
});

test('F6: staff may approve and verify documents', async () => {
  await inTransaction(async () => {
    const id = await insertVehicle({ owner: DRIVER_A });
    await actAs(STAFF, async () => {
      assert.equal(
        await affected(
          `UPDATE public.vehicles SET vehicle_status = 'approved', vehicle_documents_verified = true WHERE id = $1`,
          [id],
        ),
        1,
      );
    });
  });
});

test('F7: only super_admin may delete a vehicle', async () => {
  await inTransaction(async () => {
    const first = await insertVehicle({ owner: DRIVER_A });
    const second = await insertVehicle({ owner: DRIVER_A });

    await actAs(SUPER, async () => {
      assert.equal(await affected(`DELETE FROM public.vehicles WHERE id = $1`, [first]), 1);
    });
    await actAs(STAFF, async () => {
      assert.equal(
        await affected(`DELETE FROM public.vehicles WHERE id = $1`, [second]),
        0,
        'ops_admin has no DELETE policy',
      );
    });
  });
});

test('F8: a driver may insert own trailer', async () => {
  await inTransaction(async () => {
    await actAs(DRIVER_A, async () => {
      assert.equal(
        await affected(
          `INSERT INTO public.trailers (owner_id, trailer_type) VALUES ($1, 'semi_trailer')`,
          [DRIVER_A],
        ),
        1,
      );
    });
  });
});

test('F9: a driver sees own trailers only', async () => {
  await inTransaction(async () => {
    await insertTrailer({ owner: DRIVER_A });
    await insertTrailer({ owner: STAFF });

    await actAs(DRIVER_A, async () => {
      assert.equal(await scalarNumber('SELECT count(*)::text AS n FROM public.trailers'), 1);
    });
  });
});

test('F10: a driver may not self-approve or self-verify on insert', async () => {
  await inTransaction(async () => {
    await actAs(DRIVER_A, async () => {
      await savepoint('f10a');
      await expectSqlState(
        () =>
          db.query(
            `INSERT INTO public.vehicles (owner_id, vehicle_type, vehicle_status, plate_text, plate_normalized, plate_type, plate_background_color)
             VALUES ($1, 'truck_10w', 'approved', '12 ب 345 67', $2, 'public', 'yellow')`,
            [DRIVER_A, nextPlate()],
          ),
        '42501',
        'F10 approved insert',
      );
      await rollbackToSavepoint('f10a');

      await expectSqlState(
        () =>
          db.query(
            `INSERT INTO public.vehicles (owner_id, vehicle_type, plate_text, plate_normalized, plate_type, plate_background_color, vehicle_documents_verified)
             VALUES ($1, 'truck_10w', '12 ب 345 67', $2, 'public', 'yellow', true)`,
            [DRIVER_A, nextPlate()],
          ),
        '42501',
        'F10 self-verified insert',
      );
    });
  });
});

test('F11: a driver may not set vehicle_documents_verified on update', async () => {
  await inTransaction(async () => {
    const id = await insertVehicle({ owner: DRIVER_A });
    await actAs(DRIVER_A, async () => {
      await expectPrivilegeError(
        () => db.query(`UPDATE public.vehicles SET vehicle_documents_verified = true WHERE id = $1`, [id]),
        'F11',
      );
    });
  });
});

test('F12: a driver may submit for review, then the row is frozen', async () => {
  await inTransaction(async () => {
    const id = await insertVehicle({ owner: DRIVER_A });
    await actAs(DRIVER_A, async () => {
      assert.equal(
        await affected(`UPDATE public.vehicles SET vehicle_status = 'under_review' WHERE id = $1`, [id]),
        1,
      );
      assert.equal(
        await affected(`UPDATE public.vehicles SET make = 'MAN' WHERE id = $1`, [id]),
        0,
        'once under_review the driver loses USING',
      );
    });
  });
});

test('F13: a driver may not approve own vehicle', async () => {
  await inTransaction(async () => {
    const id = await insertVehicle({ owner: DRIVER_A });
    await actAs(DRIVER_A, async () => {
      await expectPrivilegeError(
        () => db.query(`UPDATE public.vehicles SET vehicle_status = 'approved' WHERE id = $1`, [id]),
        'F13',
      );
    });
  });
});

test('F14: deleting a user who owns a vehicle raises a restrict violation', async () => {
  await inTransaction(async () => {
    await insertVehicle({ owner: DRIVER_A });
    await actAs(SUPER, async () => {
      await expectSqlState(
        () => db.query('DELETE FROM public.users WHERE id = $1', [DRIVER_A]),
        '23001',
        'F14',
      );
    });
  });
});

test('F15: the same self-approve and self-verify limits hold for trailers', async () => {
  await inTransaction(async () => {
    await actAs(DRIVER_A, async () => {
      await savepoint('f15a');
      await expectSqlState(
        () =>
          db.query(
            `INSERT INTO public.trailers (owner_id, trailer_type, vehicle_status)
             VALUES ($1, 'trailer', 'approved')`,
            [DRIVER_A],
          ),
        '42501',
        'F15 approved insert',
      );
      await rollbackToSavepoint('f15a');

      const id = await insertTrailerRowAsDriver();
      await expectPrivilegeError(
        () =>
          db.query(`UPDATE public.trailers SET vehicle_documents_verified = true WHERE id = $1`, [id]),
        'F15 self-verify',
      );
    });
  });
});

/** Driver-context trailer insert, used inside actAs blocks. */
async function insertTrailerRowAsDriver(): Promise<string> {
  const rows = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.trailers (owner_id, trailer_type)
     VALUES ($1, 'semi_trailer') RETURNING id`,
    [DRIVER_A],
  );
  const id = rows[0]?.id;
  assert.ok(id);
  return id;
}

test('F16: staff rejection resets documents_verified so the driver can resubmit', async () => {
  await inTransaction(async () => {
    const id = await insertVehicle({
      owner: DRIVER_A,
      status: VehicleStatus.UNDER_REVIEW,
      verified: true,
    });

    await actAs(STAFF, async () => {
      await savepoint('f16');
      await expectSqlState(
        () => db.query(`UPDATE public.vehicles SET vehicle_status = 'pending_docs' WHERE id = $1`, [id]),
        '42501',
        'F16 reject without reset',
      );
      await rollbackToSavepoint('f16');

      assert.equal(
        await affected(
          `UPDATE public.vehicles
              SET vehicle_status = 'pending_docs', vehicle_documents_verified = false
            WHERE id = $1`,
          [id],
        ),
        1,
        'rejection must drop the row to pending_docs with documents unverified',
      );
    });

    await actAs(DRIVER_A, async () => {
      assert.equal(
        await affected(`UPDATE public.vehicles SET make = 'Volvo' WHERE id = $1`, [id]),
        1,
        'the driver may correct a rejected vehicle',
      );
      assert.equal(
        await affected(`UPDATE public.vehicles SET vehicle_status = 'under_review' WHERE id = $1`, [id]),
        1,
        'the driver may resubmit it',
      );
    });
  });
});

test('F17: the same rejection reset holds for trailers', async () => {
  await inTransaction(async () => {
    const id = await insertTrailer({
      owner: DRIVER_A,
      status: VehicleStatus.UNDER_REVIEW,
      verified: true,
    });

    await actAs(STAFF, async () => {
      await savepoint('f17');
      await expectSqlState(
        () => db.query(`UPDATE public.trailers SET vehicle_status = 'pending_docs' WHERE id = $1`, [id]),
        '42501',
        'F17 reject without reset',
      );
      await rollbackToSavepoint('f17');

      assert.equal(
        await affected(
          `UPDATE public.trailers
              SET vehicle_status = 'pending_docs', vehicle_documents_verified = false
            WHERE id = $1`,
          [id],
        ),
        1,
      );
    });

    await actAs(DRIVER_A, async () => {
      assert.equal(
        await affected(`UPDATE public.trailers SET notes = 'corrected' WHERE id = $1`, [id]),
        1,
      );
    });
  });
});
