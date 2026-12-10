import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { PGlite } from '@electric-sql/pglite';
import { KycStatus, LoadStatus, UserRole, UserRoleStatus, VehicleType } from '@tld/contracts';
import {
  applyMigrations,
  applySqlFixture,
  createDatabase,
  listMigrations,
  queryRows,
} from './helpers/pglite.js';

/**
 * Migration #6: loads table and RLS.
 *
 * engine: local in-process PGlite/WASM — auth schema is a stub, not real Supabase auth.
 * Every behavioural case runs BEGIN ... ROLLBACK, seeds in owner context before
 * SET LOCAL ROLE, and uses transaction-local set_config. A raise aborts the
 * transaction, so a case that needs another statement after an expected error
 * rolls back to a SAVEPOINT first. auth.uid() reads app.current_user_id from
 * helpers/auth-stub.sql, which is test-only and never deployed.
 */

const MIGRATION_01 = '20261205172551_core_extensions_enums_and_helpers.sql';
const MIGRATION_02 = '20261206080455_identity_roles_kyc.sql';
const MIGRATION_03 = '20261206094818_fleet_vehicles_trailers.sql';
const MIGRATION_04 = '20261206102126_fleet_review_columns_and_guard_trigger.sql';
const MIGRATION_05 = '20261206122345_fleet_write_hardening.sql';
const MIGRATION_06 = '20261206162001_loads.sql';

const MIGRATIONS = [
  MIGRATION_01,
  MIGRATION_02,
  MIGRATION_03,
  MIGRATION_04,
  MIGRATION_05,
  MIGRATION_06,
];

const TEST_ROLE = 'tld_test_user';

const TLD_FUNCTIONS = [
  'tld_current_user_has_approved_kyc',
  'tld_current_user_role',
  'tld_current_user_role_status',
  'tld_fleet_guard_review',
  'tld_is_canonical_bigint_text',
  'tld_is_within_bigint',
  'tld_kyc_guard_review',
  'tld_loads_guard_write',
  'tld_updated_at_touch',
  'tld_users_guard_privileged_columns',
];

const LOAD_COLUMNS = [
  'id',
  'shipper_id',
  'load_status',
  'cargo_title',
  'cargo_description',
  'pickup_province',
  'pickup_city',
  'pickup_address',
  'delivery_province',
  'delivery_city',
  'delivery_address',
  'pickup_window_starts_at',
  'pickup_window_ends_at',
  'delivery_window_starts_at',
  'delivery_window_ends_at',
  'required_vehicle_type',
  'weight_kg',
  'amount_irr',
  'currency',
  'notes',
  'created_at',
  'updated_at',
] as const;

const LOAD_POLICY_NAMES = [
  'loads_delete_superadmin',
  'loads_insert_shipper_own',
  'loads_select_driver_posted',
  'loads_select_shipper_own',
  'loads_select_staff',
  'loads_update_ops',
  'loads_update_shipper_own',
];

const DRIVER_ACTIVE_APPROVED = '11111111-1111-4111-8111-111111111111';
const DRIVER_ACTIVE_PENDING = '22222222-2222-4222-8222-222222222222';
const DRIVER_SUSPENDED_APPROVED = '33333333-3333-4333-8333-333333333333';
const SHIPPER_INDIVIDUAL_ACTIVE = '44444444-4444-4444-8444-444444444444';
const SHIPPER_COMPANY_ACTIVE = '55555555-5555-4555-8555-555555555555';
const SHIPPER_COMPANY_SUSPENDED = '66666666-6666-4666-8666-666666666666';
const STAFF_OPS = '77777777-7777-4777-8777-777777777777';
const STAFF_SUPER = '88888888-8888-4888-8888-888888888888';

const OWNER_ID_MESSAGE = 'load shipper_id is immutable in client context';
const CREATED_AT_MESSAGE = 'load created_at is immutable in client context';
const TRANSITION_MESSAGE = 'load status transition is not allowed for this role';

let db: PGlite;
let appliedMigrations: string[] = [];
let seq = 0;

function nextRef(): string {
  seq += 1;
  return `SEQ-${String(seq).padStart(4, '0')}`;
}

async function columnsOf(table: string) {
  return queryRows<{ column_name: string; data_type: string; udt_name: string; is_nullable: string; column_default: string | null }>(
    db,
    `SELECT column_name, data_type, udt_name, is_nullable, column_default
       FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = $1
      ORDER BY ordinal_position`,
    [table],
  );
}

async function triggerNames(table: string): Promise<string[]> {
  const rows = await queryRows<{ tgname: string }>(
    db,
    `SELECT tgname FROM pg_trigger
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
        AND p.proname LIKE 'tld\\_%'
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

async function scalarInt(sql: string, params: unknown[] = []): Promise<number> {
  const rows = await queryRows<{ n: number }>(db, sql, params);
  return Number(rows[0]?.n ?? -1);
}

async function affected(sql: string, params: unknown[] = []): Promise<number> {
  const result = await db.query(sql, params);
  return result.affectedRows ?? 0;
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

async function expectCheckViolation(operation: () => Promise<unknown>, label: string): Promise<void> {
  await assert.rejects(operation, (error: unknown) => {
    const pgError = error as { code?: string };
    assert.equal(pgError.code, '23514', `${label}: expected SQLSTATE 23514`);
    return true;
  }, `${label}: expected a check-constraint violation`);
}

interface LoadSeed {
  shipper?: string;
  status?: LoadStatus;
  cargoTitle?: string;
  weightKg?: number | null;
  amountIrr?: string;
}

async function insertLoadSeeded(options: LoadSeed = {}): Promise<string> {
  const rows = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.loads
       (shipper_id, load_status, cargo_title, pickup_province, pickup_city,
        delivery_province, delivery_city, weight_kg, amount_irr)
     VALUES ($1, $2, $3, 'tehran', 'tehran', 'tabriz', 'tabriz', $4, $5)
     RETURNING id`,
    [
      options.shipper ?? SHIPPER_INDIVIDUAL_ACTIVE,
      options.status ?? LoadStatus.DRAFT,
      options.cargoTitle ?? 'seed cargo',
      options.weightKg ?? 1000,
      options.amountIrr ?? '1000000',
    ],
  );
  const id = rows[0]?.id;
  assert.ok(id, 'seed load insert must return an id');
  return id;
}

before(async () => {
  db = await createDatabase();
  await applySqlFixture(db, 'auth-stub.sql');

  const available = listMigrations();
  assert.ok(available.length >= 6, 'this suite expects at least Migrations #1 to #6');
  assert.deepEqual(available.slice(0, 6), MIGRATIONS, 'Migrations #1 to #6 must be the first six, in order');
  assert.match(MIGRATION_06, /^\d{14}_loads\.sql$/);

  appliedMigrations = await applyMigrations(db, { only: MIGRATIONS });
  assert.deepEqual(appliedMigrations, MIGRATIONS);
  console.log('engine: local in-process PGlite/WASM — auth schema is a stub, not real Supabase auth');
  console.log('version:', (await queryRows<{ v: string }>(db, 'SELECT version() AS v'))[0]?.v);
  console.log('migrations applied:', appliedMigrations.join(', '));

  await db.exec(`GRANT USAGE ON SCHEMA public TO ${TEST_ROLE};
    GRANT SELECT, INSERT, UPDATE, DELETE
      ON public.users, public.kyc_records, public.vehicles, public.trailers, public.loads
      TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_current_user_role() TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_current_user_role_status() TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_current_user_has_approved_kyc() TO ${TEST_ROLE};`);

  await db.exec(`DO $$
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
      CREATE ROLE anon NOLOGIN;
    END IF;
  END
  $$;`);

  const users: Array<[string, UserRole, UserRoleStatus]> = [
    [DRIVER_ACTIVE_APPROVED, UserRole.DRIVER, UserRoleStatus.ACTIVE],
    [DRIVER_ACTIVE_PENDING, UserRole.DRIVER, UserRoleStatus.ACTIVE],
    [DRIVER_SUSPENDED_APPROVED, UserRole.DRIVER, UserRoleStatus.SUSPENDED],
    [SHIPPER_INDIVIDUAL_ACTIVE, UserRole.INDIVIDUAL_SHIPPER, UserRoleStatus.ACTIVE],
    [SHIPPER_COMPANY_ACTIVE, UserRole.COMPANY_SHIPPER, UserRoleStatus.ACTIVE],
    [SHIPPER_COMPANY_SUSPENDED, UserRole.COMPANY_SHIPPER, UserRoleStatus.SUSPENDED],
    [STAFF_OPS, UserRole.OPS_ADMIN, UserRoleStatus.ACTIVE],
    [STAFF_SUPER, UserRole.SUPER_ADMIN, UserRoleStatus.ACTIVE],
  ];
  let phoneSeq = 0;
  for (const [id, role, status] of users) {
    phoneSeq += 1;
    await db.query('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [id, `${id}@tld.test`]);
    await db.query(
      `INSERT INTO public.users (id, phone, role, role_status) VALUES ($1, $2, $3, $4)`,
      [id, `0912000${String(phoneSeq).padStart(4, '0')}`, role, status],
    );
  }
  await db.query(`INSERT INTO public.kyc_records (user_id, kyc_status) VALUES
    ('${DRIVER_ACTIVE_APPROVED}', '${KycStatus.APPROVED}'),
    ('${DRIVER_ACTIVE_PENDING}', '${KycStatus.PENDING}'),
    ('${DRIVER_SUSPENDED_APPROVED}', '${KycStatus.APPROVED}')`);
});

after(async () => {
  await db.close();
});

// ---------------------------------------------------------------- Group A

test('A1: Migration #6 applies successfully', async () => {
  assert.equal(await scalarInt(`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'loads'`), 1);
});

test('A2: applying Migration #6 a second time succeeds', async () => {
  await assert.doesNotReject(() => applyMigrations(db, { only: [MIGRATION_06] }));
});

test('A3: applied migration filenames equal exactly Migrations #1 to #6', async () => {
  assert.deepEqual(appliedMigrations, MIGRATIONS);
});

test('A4: no offers, trips, escrow, ledger, dispute or wallet table exists', async () => {
  const rows = await queryRows<{ table_name: string }>(
    db,
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name ~ '(offer|trip|escrow|ledger|dispute|wallet)'`,
  );
  assert.deepEqual(rows, []);
});

test('A5: public.loads exists', async () => {
  const rows = await queryRows<{ table_name: string }>(
    db,
    `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'loads'`,
  );
  assert.equal(rows[0]?.table_name, 'loads');
});

test('A6: public.tld_current_user_has_approved_kyc exists', async () => {
  const rows = await queryRows<{ proname: string }>(
    db,
    `SELECT proname FROM pg_proc WHERE oid = 'public.tld_current_user_has_approved_kyc()'::regprocedure`,
  );
  assert.equal(rows[0]?.proname, 'tld_current_user_has_approved_kyc');
});

test('A7: public.tld_loads_guard_write exists', async () => {
  const rows = await queryRows<{ proname: string }>(
    db,
    `SELECT proname FROM pg_proc WHERE oid = 'public.tld_loads_guard_write()'::regprocedure`,
  );
  assert.equal(rows[0]?.proname, 'tld_loads_guard_write');
});

// ---------------------------------------------------------------- Group B

test('B1: public.loads has exactly the 22 columns listed in Step 1B', async () => {
  const columns = await columnsOf('loads');
  assert.equal(columns.length, LOAD_COLUMNS.length);
  assert.deepEqual(columns.map((column) => column.column_name), LOAD_COLUMNS);
});

test('B2: enum columns have correct type names', async () => {
  const columns = await columnsOf('loads');
  const byName = new Map(columns.map((column) => [column.column_name, column.udt_name]));
  assert.equal(byName.get('load_status'), 'load_status');
  assert.equal(byName.get('required_vehicle_type'), 'vehicle_type');
  assert.equal(byName.get('currency'), 'currency');
});

test('B3: required NOT NULL columns are not nullable', async () => {
  const columns = await columnsOf('loads');
  const byName = new Map(columns.map((column) => [column.column_name, column]));
  for (const name of ['id', 'shipper_id', 'load_status', 'cargo_title', 'pickup_province', 'pickup_city', 'delivery_province', 'delivery_city', 'amount_irr', 'currency', 'created_at', 'updated_at']) {
    assert.equal(byName.get(name)?.is_nullable, 'NO', `${name} must be NOT NULL`);
  }
});

test('B4: nullable columns are nullable', async () => {
  const columns = await columnsOf('loads');
  const byName = new Map(columns.map((column) => [column.column_name, column]));
  for (const name of ['cargo_description', 'pickup_address', 'delivery_address', 'pickup_window_starts_at', 'pickup_window_ends_at', 'delivery_window_starts_at', 'delivery_window_ends_at', 'required_vehicle_type', 'weight_kg', 'notes']) {
    assert.equal(byName.get(name)?.is_nullable, 'YES', `${name} must be nullable`);
  }
});

test('B5: trigger set on loads is exactly loads_updated_at and tld_loads_guard_write', async () => {
  assert.deepEqual(await triggerNames('loads'), ['loads_updated_at', 'tld_loads_guard_write']);
});

test('B6: the four expected indexes exist', async () => {
  const names = await queryRows<{ indexname: string }>(
    db,
    `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'loads' ORDER BY indexname`,
  );
  assert.deepEqual(names.map((row) => row.indexname), [
    'loads_pkey',
    'loads_posted_visibility_idx',
    'loads_shipper_id_idx',
    'loads_status_idx',
  ]);
});

test('B7: loads_posted_visibility_idx is partial with load_status = posted', async () => {
  const rows = await queryRows<{ indexdef: string }>(
    db,
    `SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'loads_posted_visibility_idx'`,
  );
  assert.match(rows[0]?.indexdef ?? '', /WHERE \(\(?load_status = 'posted'::load_status\)?\)/);
});

test('B8: tld_% function set is the previous 8 plus the 2 new ones, total 10', async () => {
  assert.deepEqual(await tldFunctionNames(), TLD_FUNCTIONS);
});

// ---------------------------------------------------------------- Group C

test('C1: empty cargo_title is rejected with 23514', async () => {
  await inTransaction(async () => {
    await expectCheckViolation(
      () => insertLoadSeeded({ cargoTitle: '' }),
      'C1',
    );
  });
});

test('C2: spaces-only cargo_title is rejected with 23514', async () => {
  await inTransaction(async () => {
    await expectCheckViolation(
      () => insertLoadSeeded({ cargoTitle: '   ' }),
      'C2',
    );
  });
});

test('C3: empty pickup_province is rejected with 23514', async () => {
  await inTransaction(async () => {
    await expectCheckViolation(async () => {
      await db.query(
        `INSERT INTO public.loads (shipper_id, cargo_title, pickup_province, pickup_city, delivery_province, delivery_city, amount_irr)
         VALUES ($1, 'cargo', '', 'tehran', 'tabriz', 'tabriz', '1000')`,
        [SHIPPER_INDIVIDUAL_ACTIVE],
      );
    }, 'C3');
  });
});

test('C4: empty pickup_city is rejected with 23514', async () => {
  await inTransaction(async () => {
    await expectCheckViolation(async () => {
      await db.query(
        `INSERT INTO public.loads (shipper_id, cargo_title, pickup_province, pickup_city, delivery_province, delivery_city, amount_irr)
         VALUES ($1, 'cargo', 'tehran', '', 'tabriz', 'tabriz', '1000')`,
        [SHIPPER_INDIVIDUAL_ACTIVE],
      );
    }, 'C4');
  });
});

test('C5: empty delivery_province is rejected with 23514', async () => {
  await inTransaction(async () => {
    await expectCheckViolation(async () => {
      await db.query(
        `INSERT INTO public.loads (shipper_id, cargo_title, pickup_province, pickup_city, delivery_province, delivery_city, amount_irr)
         VALUES ($1, 'cargo', 'tehran', 'tehran', '', 'tabriz', '1000')`,
        [SHIPPER_INDIVIDUAL_ACTIVE],
      );
    }, 'C5');
  });
});

test('C6: empty delivery_city is rejected with 23514', async () => {
  await inTransaction(async () => {
    await expectCheckViolation(async () => {
      await db.query(
        `INSERT INTO public.loads (shipper_id, cargo_title, pickup_province, pickup_city, delivery_province, delivery_city, amount_irr)
         VALUES ($1, 'cargo', 'tehran', 'tehran', 'tabriz', '', '1000')`,
        [SHIPPER_INDIVIDUAL_ACTIVE],
      );
    }, 'C6');
  });
});

test('C7: weight_kg 0 rejected, 1 accepted, NULL accepted', async () => {
  await inTransaction(async () => {
    await db.exec('SAVEPOINT c7');
    await expectCheckViolation(
      () => insertLoadSeeded({ weightKg: 0 }),
      'C7 zero',
    );
    await db.exec('ROLLBACK TO SAVEPOINT c7');
    await insertLoadSeeded({ weightKg: 1 });
    await insertLoadSeeded({ weightKg: null });
  });
});

test('C8: amount_irr -1 rejected, 0 and positive accepted', async () => {
  await inTransaction(async () => {
    await db.exec('SAVEPOINT c8');
    await expectCheckViolation(
      () => insertLoadSeeded({ amountIrr: '-1' }),
      'C8 negative',
    );
    await db.exec('ROLLBACK TO SAVEPOINT c8');
    await insertLoadSeeded({ amountIrr: '0' });
    await insertLoadSeeded({ amountIrr: '5000000' });
  });
});

test('C9: loads_currency_irr_only CHECK exists by name', async () => {
  const rows = await queryRows<{ conname: string; def: string }>(
    db,
    `SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
      WHERE conrelid = 'public.loads'::regclass AND conname = 'loads_currency_irr_only'`,
  );
  assert.equal(rows[0]?.conname, 'loads_currency_irr_only');
  assert.match(rows[0]?.def ?? '', /currency = 'irr'/);
});

test('C10: pickup window start after end is rejected with 23514', async () => {
  await inTransaction(async () => {
    await expectCheckViolation(async () => {
      await db.query(
        `INSERT INTO public.loads
           (shipper_id, cargo_title, pickup_province, pickup_city, delivery_province, delivery_city, amount_irr,
            pickup_window_starts_at, pickup_window_ends_at)
         VALUES ($1, 'cargo', 'tehran', 'tehran', 'tabriz', 'tabriz', '1000',
                 '2026-12-07T10:00:00Z', '2026-12-07T09:00:00Z')`,
        [SHIPPER_INDIVIDUAL_ACTIVE],
      );
    }, 'C10');
  });
});

test('C11: delivery window start after end is rejected with 23514', async () => {
  await inTransaction(async () => {
    await expectCheckViolation(async () => {
      await db.query(
        `INSERT INTO public.loads
           (shipper_id, cargo_title, pickup_province, pickup_city, delivery_province, delivery_city, amount_irr,
            delivery_window_starts_at, delivery_window_ends_at)
         VALUES ($1, 'cargo', 'tehran', 'tehran', 'tabriz', 'tabriz', '1000',
                 '2026-12-07T10:00:00Z', '2026-12-07T09:00:00Z')`,
        [SHIPPER_INDIVIDUAL_ACTIVE],
      );
    }, 'C11');
  });
});

test('C12: amount_irr 100.4 is coerced to 100 — canonical Money validation is API-boundary', async () => {
  await inTransaction(async () => {
    // a bare SQL literal reaches the column as an untyped constant and is
    // silently rounded by the bigint assignment cast
    const rows0 = await queryRows<{ id: string }>(
      db,
      `INSERT INTO public.loads
         (shipper_id, cargo_title, pickup_province, pickup_city, delivery_province, delivery_city, amount_irr)
       VALUES ($1, 'cargo', 'tehran', 'tehran', 'tabriz', 'tabriz', 100.4)
       RETURNING id`,
      [SHIPPER_INDIVIDUAL_ACTIVE],
    );
    const id = rows0[0]!.id;
    const rows = await queryRows<{ amount_irr: string }>(
      db,
      `SELECT amount_irr::text AS amount_irr FROM public.loads WHERE id = $1`,
      [id],
    );
    assert.equal(rows[0]?.amount_irr, '100');

    // a parameterized text value is refused before the CHECK runs
    await db.exec('SAVEPOINT c12b');
    await assert.rejects(
      () =>
        affected(
          `UPDATE public.loads SET amount_irr = $1 WHERE id = $2`,
          ['100.4', id],
        ),
      (error: unknown) => {
        const pgError = error as { code?: string; message?: string };
        assert.equal(pgError.code, '22P02');
        assert.match(pgError.message ?? '', /invalid input syntax for type bigint/);
        return true;
      },
      'C12 parameterized: expected a bigint syntax error',
    );
    await db.exec('ROLLBACK TO SAVEPOINT c12b');
  });
});

// ---------------------------------------------------------------- Group D

test('D1: driver_active_approved helper returns true', async () => {
  await inTransaction(async () => {
    const rows = await actAs(DRIVER_ACTIVE_APPROVED, () =>
      queryRows<{ ok: boolean }>(db, 'SELECT public.tld_current_user_has_approved_kyc() AS ok'),
    );
    assert.equal(rows[0]?.ok, true);
  });
});

test('D2: driver_active_pending_kyc helper returns false', async () => {
  await inTransaction(async () => {
    const rows = await actAs(DRIVER_ACTIVE_PENDING, () =>
      queryRows<{ ok: boolean }>(db, 'SELECT public.tld_current_user_has_approved_kyc() AS ok'),
    );
    assert.equal(rows[0]?.ok, false);
  });
});

test('D3: user with no KYC row helper returns false', async () => {
  await inTransaction(async () => {
    const rows = await actAs(SHIPPER_INDIVIDUAL_ACTIVE, () =>
      queryRows<{ ok: boolean }>(db, 'SELECT public.tld_current_user_has_approved_kyc() AS ok'),
    );
    assert.equal(rows[0]?.ok, false);
  });
});

test('D4: auth.uid() NULL service-role context helper returns false', async () => {
  await db.exec('RESET ROLE');
  await db.query("SELECT set_config('app.current_user_id', '', true)");
  const rows = await queryRows<{ ok: boolean }>(db, 'SELECT public.tld_current_user_has_approved_kyc() AS ok');
  assert.equal(rows[0]?.ok, false);
});

test('D5: PUBLIC has no EXECUTE on tld_current_user_has_approved_kyc', async () => {
  assert.equal(await scalarInt(`SELECT has_function_privilege('anon', 'public.tld_current_user_has_approved_kyc()', 'EXECUTE')::int AS n`), 0);
});

test('D6: authenticated has EXECUTE on tld_current_user_has_approved_kyc', async () => {
  assert.equal(await scalarInt(`SELECT has_function_privilege('authenticated', 'public.tld_current_user_has_approved_kyc()', 'EXECUTE')::int AS n`), 1);
});

// ---------------------------------------------------------------- Group E

test('E1: RLS is enabled on public.loads', async () => {
  const rows = await queryRows<{ relrowsecurity: boolean }>(
    db,
    `SELECT relrowsecurity FROM pg_class WHERE oid = 'public.loads'::regclass`,
  );
  assert.equal(rows[0]?.relrowsecurity, true);
});

test('E2: the seven load policy names exist', async () => {
  const rows = await policyRows('loads');
  assert.deepEqual(rows.map((row) => row.policyname), LOAD_POLICY_NAMES);
});

test('E3: policy count for loads is 7', async () => {
  assert.equal((await policyRows('loads')).length, 7);
});

test('E4: authenticated has SELECT, INSERT, UPDATE, DELETE on public.loads', async () => {
  for (const privilege of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
    assert.equal(
      await scalarInt(`SELECT has_table_privilege('authenticated', 'public.loads', $1)::int AS n`, [privilege]),
      1,
      `loads: ${privilege} must be granted`,
    );
  }
});

test('E5: anon does not have SELECT, INSERT, UPDATE, DELETE on public.loads', async () => {
  for (const privilege of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
    assert.equal(
      await scalarInt(`SELECT has_table_privilege('anon', 'public.loads', $1)::int AS n`, [privilege]),
      0,
      `loads: ${privilege} must not be granted to anon`,
    );
  }
});

test('E6: PUBLIC has no EXECUTE on tld_loads_guard_write', async () => {
  assert.equal(await scalarInt(`SELECT has_function_privilege('anon', 'public.tld_loads_guard_write()', 'EXECUTE')::int AS n`), 0);
});

// ---------------------------------------------------------------- Group F

test('F1: active individual_shipper inserts own draft load, affected 1', async () => {
  await inTransaction(async () => {
    const rows = await actAs(SHIPPER_INDIVIDUAL_ACTIVE, () =>
      affected(
        `INSERT INTO public.loads (shipper_id, cargo_title, pickup_province, pickup_city, delivery_province, delivery_city, amount_irr)
         VALUES ($1, 'cargo', 'tehran', 'tehran', 'tabriz', 'tabriz', '1000')`,
        [SHIPPER_INDIVIDUAL_ACTIVE],
      ),
    );
    assert.equal(rows, 1);
  });
});

test('F2: active company_shipper inserts own draft load, affected 1', async () => {
  await inTransaction(async () => {
    const rows = await actAs(SHIPPER_COMPANY_ACTIVE, () =>
      affected(
        `INSERT INTO public.loads (shipper_id, cargo_title, pickup_province, pickup_city, delivery_province, delivery_city, amount_irr)
         VALUES ($1, 'cargo', 'tehran', 'tehran', 'tabriz', 'tabriz', '1000')`,
        [SHIPPER_COMPANY_ACTIVE],
      ),
    );
    assert.equal(rows, 1);
  });
});

test('F3: driver inserts own draft load, 42501', async () => {
  await inTransaction(async () => {
    await expectPrivilegeError(
      () =>
        actAs(DRIVER_ACTIVE_APPROVED, () =>
          affected(
            `INSERT INTO public.loads (shipper_id, cargo_title, pickup_province, pickup_city, delivery_province, delivery_city, amount_irr)
             VALUES ($1, 'cargo', 'tehran', 'tehran', 'tabriz', 'tabriz', '1000')`,
            [DRIVER_ACTIVE_APPROVED],
          ),
        ),
      /row-level security/i,
      'F3',
    );
  });
});

test('F4: suspended shipper inserts own draft load, 42501', async () => {
  await inTransaction(async () => {
    await expectPrivilegeError(
      () =>
        actAs(SHIPPER_COMPANY_SUSPENDED, () =>
          affected(
            `INSERT INTO public.loads (shipper_id, cargo_title, pickup_province, pickup_city, delivery_province, delivery_city, amount_irr)
             VALUES ($1, 'cargo', 'tehran', 'tehran', 'tabriz', 'tabriz', '1000')`,
            [SHIPPER_COMPANY_SUSPENDED],
          ),
        ),
      /row-level security/i,
      'F4',
    );
  });
});

test('F5: shipper inserts draft for another user, 42501', async () => {
  await inTransaction(async () => {
    await expectPrivilegeError(
      () =>
        actAs(SHIPPER_INDIVIDUAL_ACTIVE, () =>
          affected(
            `INSERT INTO public.loads (shipper_id, cargo_title, pickup_province, pickup_city, delivery_province, delivery_city, amount_irr)
             VALUES ($1, 'cargo', 'tehran', 'tehran', 'tabriz', 'tabriz', '1000')`,
            [SHIPPER_COMPANY_ACTIVE],
          ),
        ),
      /row-level security/i,
      'F5',
    );
  });
});

test('F6: shipper inserts own posted load, 42501', async () => {
  await inTransaction(async () => {
    await expectPrivilegeError(
      () =>
        actAs(SHIPPER_INDIVIDUAL_ACTIVE, () =>
          affected(
            `INSERT INTO public.loads (shipper_id, load_status, cargo_title, pickup_province, pickup_city, delivery_province, delivery_city, amount_irr)
             VALUES ($1, 'posted', 'cargo', 'tehran', 'tehran', 'tabriz', 'tabriz', '1000')`,
            [SHIPPER_INDIVIDUAL_ACTIVE],
          ),
        ),
      /row-level security/i,
      'F6',
    );
  });
});

test('F7: shipper inserts own draft with amount_irr >= 0, affected 1', async () => {
  await inTransaction(async () => {
    const rows = await actAs(SHIPPER_INDIVIDUAL_ACTIVE, () =>
      affected(
        `INSERT INTO public.loads (shipper_id, cargo_title, pickup_province, pickup_city, delivery_province, delivery_city, amount_irr)
         VALUES ($1, 'cargo', 'tehran', 'tehran', 'tabriz', 'tabriz', '0')`,
        [SHIPPER_INDIVIDUAL_ACTIVE],
      ),
    );
    assert.equal(rows, 1);
  });
});

// ---------------------------------------------------------------- Group G

async function seedGroupG(): Promise<void> {
  await insertLoadSeeded({ shipper: SHIPPER_INDIVIDUAL_ACTIVE, status: LoadStatus.DRAFT });
  await insertLoadSeeded({ shipper: SHIPPER_INDIVIDUAL_ACTIVE, status: LoadStatus.POSTED });
  await insertLoadSeeded({ shipper: SHIPPER_INDIVIDUAL_ACTIVE, status: LoadStatus.CANCELLED });
  await insertLoadSeeded({ shipper: SHIPPER_COMPANY_ACTIVE, status: LoadStatus.POSTED });
}

async function countVisible(userId: string, where = 'true'): Promise<number> {
  return inTransaction(async () => {
    const rows = await actAs(userId, () =>
      queryRows<{ n: number }>(db, `SELECT count(*)::int AS n FROM public.loads WHERE ${where}`),
    );
    return rows[0]?.n ?? -1;
  });
}

test('G1: owning shipper sees own draft, posted and cancelled loads, 3 rows', async () => {
  await seedGroupG();
  assert.equal(await countVisible(SHIPPER_INDIVIDUAL_ACTIVE), 3);
});

test('G2: other shipper does not see those loads, 0 rows', async () => {
  assert.equal(await countVisible(SHIPPER_COMPANY_ACTIVE, `shipper_id <> '${SHIPPER_COMPANY_ACTIVE}'`), 0);
});

test('G3: active driver with approved KYC sees 2 posted rows only', async () => {
  assert.equal(await countVisible(DRIVER_ACTIVE_APPROVED), 2);
  assert.equal(await countVisible(DRIVER_ACTIVE_APPROVED, "load_status <> 'posted'"), 0);
});

test('G4: active driver with pending KYC sees 0', async () => {
  assert.equal(await countVisible(DRIVER_ACTIVE_PENDING), 0);
});

test('G5: suspended driver with approved KYC sees 0', async () => {
  assert.equal(await countVisible(DRIVER_SUSPENDED_APPROVED), 0);
});

test('G6: ops_admin sees all seeded loads', async () => {
  assert.equal(await countVisible(STAFF_OPS), 4);
});

test('G7: finance_admin sees all seeded loads', async () => {
  await db.exec(`INSERT INTO auth.users (id, email) VALUES ('99999999-9999-4999-8999-999999999999','fin@tld.test');
    INSERT INTO public.users (id, phone, role, role_status)
    VALUES ('99999999-9999-4999-8999-999999999999','09120000999','finance_admin','active')`);
  assert.equal(await countVisible('99999999-9999-4999-8999-999999999999'), 4);
});

test('G8: dispute_arbitrator sees all seeded loads', async () => {
  await db.exec(`INSERT INTO auth.users (id, email) VALUES ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','arb@tld.test');
    INSERT INTO public.users (id, phone, role, role_status)
    VALUES ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','09120000998','dispute_arbitrator','active')`);
  assert.equal(await countVisible('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'), 4);
});

// ---------------------------------------------------------------- Group H

test('H1: active owning shipper updates draft cargo_title, affected 1', async () => {
  const id = await insertLoadSeeded();
  await inTransaction(async () => {
    const rows = await actAs(SHIPPER_INDIVIDUAL_ACTIVE, () =>
      affected(`UPDATE public.loads SET cargo_title = 'renamed' WHERE id = $1`, [id]),
    );
    assert.equal(rows, 1);
  });
});

test('H2: active owning shipper changes draft -> posted, affected 1', async () => {
  const id = await insertLoadSeeded();
  await inTransaction(async () => {
    const rows = await actAs(SHIPPER_INDIVIDUAL_ACTIVE, () =>
      affected(`UPDATE public.loads SET load_status = 'posted' WHERE id = $1`, [id]),
    );
    assert.equal(rows, 1);
  });
});

test('H3: active owning shipper changes posted -> cancelled, affected 1', async () => {
  const id = await insertLoadSeeded({ status: LoadStatus.POSTED });
  await inTransaction(async () => {
    const rows = await actAs(SHIPPER_INDIVIDUAL_ACTIVE, () =>
      affected(`UPDATE public.loads SET load_status = 'cancelled' WHERE id = $1`, [id]),
    );
    assert.equal(rows, 1);
  });
});

test('H4: active owning shipper changes draft -> cancelled, affected 1', async () => {
  const id = await insertLoadSeeded();
  await inTransaction(async () => {
    const rows = await actAs(SHIPPER_INDIVIDUAL_ACTIVE, () =>
      affected(`UPDATE public.loads SET load_status = 'cancelled' WHERE id = $1`, [id]),
    );
    assert.equal(rows, 1);
  });
});

test('H5: draft -> offer_accepted is refused, 42501', async () => {
  const id = await insertLoadSeeded();
  await inTransaction(async () => {
    await expectPrivilegeError(
      () => actAs(SHIPPER_INDIVIDUAL_ACTIVE, () => affected(`UPDATE public.loads SET load_status = 'offer_accepted' WHERE id = $1`, [id])),
      TRANSITION_MESSAGE,
      'H5',
    );
  });
});

test('H6: draft -> in_progress is refused, 42501', async () => {
  const id = await insertLoadSeeded();
  await inTransaction(async () => {
    await expectPrivilegeError(
      () => actAs(SHIPPER_INDIVIDUAL_ACTIVE, () => affected(`UPDATE public.loads SET load_status = 'in_progress' WHERE id = $1`, [id])),
      TRANSITION_MESSAGE,
      'H6',
    );
  });
});

test('H7: draft -> delivered is refused, 42501', async () => {
  const id = await insertLoadSeeded();
  await inTransaction(async () => {
    await expectPrivilegeError(
      () => actAs(SHIPPER_INDIVIDUAL_ACTIVE, () => affected(`UPDATE public.loads SET load_status = 'delivered' WHERE id = $1`, [id])),
      TRANSITION_MESSAGE,
      'H7',
    );
  });
});

test('H8: draft -> disputed is refused, 42501', async () => {
  const id = await insertLoadSeeded();
  await inTransaction(async () => {
    await expectPrivilegeError(
      () => actAs(SHIPPER_INDIVIDUAL_ACTIVE, () => affected(`UPDATE public.loads SET load_status = 'disputed' WHERE id = $1`, [id])),
      TRANSITION_MESSAGE,
      'H8',
    );
  });
});

test('H9: shipper cannot update a cancelled load, affected 0 (USING)', async () => {
  const id = await insertLoadSeeded({ status: LoadStatus.CANCELLED });
  await inTransaction(async () => {
    const rows = await actAs(SHIPPER_INDIVIDUAL_ACTIVE, () =>
      affected(`UPDATE public.loads SET cargo_title = 'nope' WHERE id = $1`, [id]),
    );
    assert.equal(rows, 0);
  });
});

test('H10: suspended shipper update of own draft, affected 0 (USING hides the row)', async () => {
  const id = await insertLoadSeeded({ shipper: SHIPPER_COMPANY_SUSPENDED });
  await inTransaction(async () => {
    const rows = await actAs(SHIPPER_COMPANY_SUSPENDED, () =>
      affected(`UPDATE public.loads SET cargo_title = 'nope' WHERE id = $1`, [id]),
    );
    assert.equal(rows, 0);
  });
});

test('H11: shipper cannot change shipper_id, 42501 with immutable message', async () => {
  const id = await insertLoadSeeded();
  await inTransaction(async () => {
    await expectPrivilegeError(
      () =>
        actAs(SHIPPER_INDIVIDUAL_ACTIVE, () =>
          affected(`UPDATE public.loads SET shipper_id = $1 WHERE id = $2`, [SHIPPER_COMPANY_ACTIVE, id]),
        ),
      OWNER_ID_MESSAGE,
      'H11',
    );
  });
});

test('H12: shipper cannot change created_at, 42501 with immutable message', async () => {
  const id = await insertLoadSeeded();
  await inTransaction(async () => {
    await expectPrivilegeError(
      () =>
        actAs(SHIPPER_INDIVIDUAL_ACTIVE, () =>
          affected(`UPDATE public.loads SET created_at = '2020-01-01T00:00:00Z' WHERE id = $1`, [id]),
        ),
      CREATED_AT_MESSAGE,
      'H12',
    );
  });
});

// ---------------------------------------------------------------- Group I

test('I1: ops_admin changes draft -> offer_accepted, affected 1', async () => {
  const id = await insertLoadSeeded();
  await inTransaction(async () => {
    const rows = await actAs(STAFF_OPS, () =>
      affected(`UPDATE public.loads SET load_status = 'offer_accepted' WHERE id = $1`, [id]),
    );
    assert.equal(rows, 1);
  });
});

test('I2: ops_admin changes draft -> in_progress, affected 1', async () => {
  const id = await insertLoadSeeded();
  await inTransaction(async () => {
    const rows = await actAs(STAFF_OPS, () =>
      affected(`UPDATE public.loads SET load_status = 'in_progress' WHERE id = $1`, [id]),
    );
    assert.equal(rows, 1);
  });
});

test('I3: super_admin changes draft -> disputed, affected 1', async () => {
  const id = await insertLoadSeeded();
  await inTransaction(async () => {
    const rows = await actAs(STAFF_SUPER, () =>
      affected(`UPDATE public.loads SET load_status = 'disputed' WHERE id = $1`, [id]),
    );
    assert.equal(rows, 1);
  });
});

test('I4: finance_admin update, affected 0 (no policy, row invisible)', async () => {
  await db.exec(`INSERT INTO auth.users (id, email) VALUES ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb','fin2@tld.test');
    INSERT INTO public.users (id, phone, role, role_status)
    VALUES ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb','09120000997','finance_admin','active')`);
  const id = await insertLoadSeeded();
  await inTransaction(async () => {
    const rows = await actAs('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', () =>
      affected(`UPDATE public.loads SET load_status = 'posted' WHERE id = $1`, [id]),
    );
    assert.equal(rows, 0);
  });
});

test('I5: dispute_arbitrator update, affected 0 (no policy, row invisible)', async () => {
  await db.exec(`INSERT INTO auth.users (id, email) VALUES ('cccccccc-cccc-4ccc-8ccc-cccccccccccc','arb2@tld.test');
    INSERT INTO public.users (id, phone, role, role_status)
    VALUES ('cccccccc-cccc-4ccc-8ccc-cccccccccccc','09120000996','dispute_arbitrator','active')`);
  const id = await insertLoadSeeded();
  await inTransaction(async () => {
    const rows = await actAs('cccccccc-cccc-4ccc-8ccc-cccccccccccc', () =>
      affected(`UPDATE public.loads SET load_status = 'posted' WHERE id = $1`, [id]),
    );
    assert.equal(rows, 0);
  });
});

test('I6: super_admin deletes a load, affected 1', async () => {
  const id = await insertLoadSeeded();
  await inTransaction(async () => {
    const rows = await actAs(STAFF_SUPER, () => affected(`DELETE FROM public.loads WHERE id = $1`, [id]));
    assert.equal(rows, 1);
  });
});

test('I7: ops_admin delete, affected 0', async () => {
  const id = await insertLoadSeeded();
  await inTransaction(async () => {
    const rows = await actAs(STAFF_OPS, () => affected(`DELETE FROM public.loads WHERE id = $1`, [id]));
    assert.equal(rows, 0);
  });
});

test('I8: owning shipper delete, affected 0', async () => {
  const id = await insertLoadSeeded();
  await inTransaction(async () => {
    const rows = await actAs(SHIPPER_INDIVIDUAL_ACTIVE, () => affected(`DELETE FROM public.loads WHERE id = $1`, [id]));
    assert.equal(rows, 0);
  });
});

// ---------------------------------------------------------------- Group J

test('J1: active approved driver update of posted load, affected 0', async () => {
  const id = await insertLoadSeeded({ status: LoadStatus.POSTED });
  await inTransaction(async () => {
    const rows = await actAs(DRIVER_ACTIVE_APPROVED, () =>
      affected(`UPDATE public.loads SET cargo_title = 'nope' WHERE id = $1`, [id]),
    );
    assert.equal(rows, 0);
  });
});

test('J2: active approved driver delete of posted load, affected 0', async () => {
  const id = await insertLoadSeeded({ status: LoadStatus.POSTED });
  await inTransaction(async () => {
    const rows = await actAs(DRIVER_ACTIVE_APPROVED, () => affected(`DELETE FROM public.loads WHERE id = $1`, [id]));
    assert.equal(rows, 0);
  });
});

test('J3: active approved driver insert, 42501', async () => {
  await inTransaction(async () => {
    await expectPrivilegeError(
      () =>
        actAs(DRIVER_ACTIVE_APPROVED, () =>
          affected(
            `INSERT INTO public.loads (shipper_id, cargo_title, pickup_province, pickup_city, delivery_province, delivery_city, amount_irr)
             VALUES ($1, 'cargo', 'tehran', 'tehran', 'tabriz', 'tabriz', '1000')`,
            [DRIVER_ACTIVE_APPROVED],
          ),
        ),
      /row-level security/i,
      'J3',
    );
  });
});
