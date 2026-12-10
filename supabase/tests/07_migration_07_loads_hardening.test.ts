import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { PGlite } from '@electric-sql/pglite';
import { KycStatus, LoadStatus, UserRole, UserRoleStatus } from '@tld/contracts';
import {
  applyMigrations,
  applySqlFixture,
  createDatabase,
  listMigrations,
  queryRows,
} from './helpers/pglite.js';

/**
 * Migration #7: loads hardening.
 *
 * engine: local in-process PGlite/WASM — auth schema is a stub, not real Supabase auth.
 * Every behavioural case runs BEGIN ... ROLLBACK, seeds in owner context before
 * SET LOCAL ROLE, and uses transaction-local set_config. A raise aborts the
 * transaction, so a case that needs another statement after an expected error
 * rolls back to a SAVEPOINT first. auth.uid() reads app.current_user_id from
 * helpers/auth-stub.sql, which is test-only and never deployed.
 *
 * Every behavioural result below is a PGlite/WASM approximation with the stub
 * auth schema; it is not real Supabase JWT-backed RLS.
 */

const MIGRATION_01 = '20261205172551_core_extensions_enums_and_helpers.sql';
const MIGRATION_02 = '20261206080455_identity_roles_kyc.sql';
const MIGRATION_03 = '20261206094818_fleet_vehicles_trailers.sql';
const MIGRATION_04 = '20261206102126_fleet_review_columns_and_guard_trigger.sql';
const MIGRATION_05 = '20261206122345_fleet_write_hardening.sql';
const MIGRATION_06 = '20261206162001_loads.sql';
const MIGRATION_07 = '20261206191503_loads_hardening.sql';

const MIGRATIONS = [
  MIGRATION_01,
  MIGRATION_02,
  MIGRATION_03,
  MIGRATION_04,
  MIGRATION_05,
  MIGRATION_06,
  MIGRATION_07,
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
  'tld_user_is_active_approved_shipper',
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
  'posted_at',
  'cancelled_at',
] as const;

const LOAD_INDEXES = [
  'loads_pkey',
  'loads_posted_visibility_idx',
  'loads_shipper_id_idx',
  'loads_status_idx',
];

const LOAD_POLICY_NAMES = [
  'loads_insert_shipper_own',
  'loads_select_driver_posted',
  'loads_select_shipper_own',
  'loads_select_staff',
  'loads_update_ops',
  'loads_update_shipper_own',
];

const DRIVER_APPROVED = '11111111-1111-4111-8111-111111111111';
const DRIVER_PENDING = '22222222-2222-4222-8222-222222222222';
const DRIVER_SUSPENDED = '33333333-3333-4333-8333-333333333333';
const SHIPPER_IND_APPROVED = '44444444-4444-4444-8444-444444444444';
const SHIPPER_COMP_APPROVED = '55555555-5555-4555-8555-555555555555';
const SHIPPER_SUSPENDED_APPROVED = '66666666-6666-4666-8666-666666666666';
const SHIPPER_IND_PENDING = '99999999-9999-4999-8999-999999999999';
const SHIPPER_IND_NOKYC = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const STAFF_OPS = '77777777-7777-4777-8777-777777777777';
const STAFF_SUPER = '88888888-8888-4888-8888-888888888888';
const STAFF_OPS_SUSPENDED = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const STAFF_FINANCE = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const STAFF_ARBITRATOR = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

const KYC_MESSAGE = 'approved KYC is required to publish a load';
const LIFECYCLE_MESSAGE = 'load lifecycle timestamps are system-managed';
const COMMERCIAL_MESSAGE = 'posted load commercial terms are immutable';
const PUBLISH_CHANGE_MESSAGE = 'publish the finalized draft';
const CANCEL_CHANGE_MESSAGE = 'cancel the load without changing commercial terms';
const STAFF_COMMERCIAL_MESSAGE = 'staff cannot change load commercial terms';
const BACKEND_MESSAGE = 'backend-controlled';
const IDENTITY_MESSAGE = 'immutable in client context';

let db: PGlite;
let appliedMigrations: string[] = [];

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

/**
 * A refused statement aborts the transaction. When the case needs another
 * statement afterwards, the refusal runs behind a SAVEPOINT that is rolled back.
 */
async function expectRefusedThen<T>(
  operation: () => Promise<unknown>,
  message: string | RegExp,
  label: string,
  after: () => Promise<T>,
): Promise<T> {
  await db.exec('SAVEPOINT expected_refusal');
  await expectPrivilegeError(operation, message, label);
  await db.exec('ROLLBACK TO SAVEPOINT expected_refusal');
  return after();
}

/** Reads back in owner context, where RLS does not hide the row. */
async function ownerLoadLifecycle(id: string): Promise<LoadLifecycle> {
  await db.exec('RESET ROLE');
  return loadLifecycle(id);
}

async function expectCheckViolation(operation: () => Promise<unknown>, label: string): Promise<void> {
  await assert.rejects(operation, (error: unknown) => {
    const pgError = error as { code?: string; message?: string };
    assert.equal(pgError.code, '23514', `${label}: expected SQLSTATE 23514, got ${JSON.stringify(pgError.message)}`);
    return true;
  }, `${label}: expected a check-constraint violation`);
}

interface LoadSeed {
  shipper?: string;
  status?: LoadStatus;
  cargoTitle?: string;
  pickupCity?: string;
  amountIrr?: string;
  postedAt?: string | null;
  cancelledAt?: string | null;
}

async function insertLoadSeeded(options: LoadSeed = {}): Promise<string> {
  const status = options.status ?? LoadStatus.DRAFT;
  const postedAt =
    options.postedAt !== undefined
      ? options.postedAt
      : status === LoadStatus.DRAFT
        ? null
        : new Date().toISOString();
  const cancelledAt =
    options.cancelledAt !== undefined
      ? options.cancelledAt
      : status === LoadStatus.CANCELLED
        ? new Date().toISOString()
        : null;

  const rows = await queryRows<{ id: string }>(
    db,
    `INSERT INTO public.loads
       (shipper_id, load_status, cargo_title, pickup_province, pickup_city,
        delivery_province, delivery_city, weight_kg, amount_irr, posted_at, cancelled_at)
     VALUES ($1, $2, $3, 'tehran', $4, 'tabriz', 'tabriz', 1000, $5, $6, $7)
     RETURNING id`,
    [
      options.shipper ?? SHIPPER_IND_APPROVED,
      status,
      options.cargoTitle ?? 'seed cargo',
      options.pickupCity ?? 'tehran',
      options.amountIrr ?? '1000000',
      postedAt,
      cancelledAt,
    ],
  );
  const id = rows[0]?.id;
  assert.ok(id, 'seed load insert must return an id');
  return id;
}

interface LoadLifecycle {
  load_status: string;
  has_posted_at: boolean;
  has_cancelled_at: boolean;
  posted_at: string | null;
}

async function loadLifecycle(id: string): Promise<LoadLifecycle> {
  const rows = await queryRows<LoadLifecycle>(
    db,
    `SELECT load_status,
            posted_at IS NOT NULL AS has_posted_at,
            cancelled_at IS NOT NULL AS has_cancelled_at,
            posted_at::text AS posted_at
       FROM public.loads WHERE id = $1`,
    [id],
  );
  const row = rows[0];
  assert.ok(row, `load ${id} must exist`);
  return row;
}

interface MarketplaceSeeds {
  approvedPosted: string;
  pendingPosted: string;
  suspendedPosted: string;
  approvedDraft: string;
  approvedCancelled: string;
}

async function seedMarketplace(): Promise<MarketplaceSeeds> {
  return {
    approvedPosted: await insertLoadSeeded({ shipper: SHIPPER_IND_APPROVED, status: LoadStatus.POSTED }),
    pendingPosted: await insertLoadSeeded({ shipper: SHIPPER_IND_PENDING, status: LoadStatus.POSTED }),
    suspendedPosted: await insertLoadSeeded({
      shipper: SHIPPER_SUSPENDED_APPROVED,
      status: LoadStatus.POSTED,
    }),
    approvedDraft: await insertLoadSeeded({ shipper: SHIPPER_IND_APPROVED, status: LoadStatus.DRAFT }),
    approvedCancelled: await insertLoadSeeded({
      shipper: SHIPPER_IND_APPROVED,
      status: LoadStatus.CANCELLED,
    }),
  };
}

async function visibleLoadIds(ids: string[]): Promise<string[]> {
  const rows = await queryRows<{ id: string }>(
    db,
    `SELECT id FROM public.loads WHERE id = ANY($1::uuid[]) ORDER BY id`,
    [ids],
  );
  return rows.map((row) => row.id);
}

before(async () => {
  db = await createDatabase();
  await applySqlFixture(db, 'auth-stub.sql');

  assert.match(MIGRATION_07, /^\d{14}_loads_hardening\.sql$/);
  const available = listMigrations();
  assert.ok(
    available.length >= 7,
    'this suite expects at least Migrations #1 to #7',
  );
  assert.deepEqual(
    available.slice(0, 7),
    MIGRATIONS,
    'Migrations #1 to #7 must be the first seven migration files',
  );

  appliedMigrations = await applyMigrations(db, { only: MIGRATIONS });
  assert.deepEqual(appliedMigrations, MIGRATIONS);
  console.log('engine: local in-process PGlite/WASM — auth schema is a stub, not real Supabase auth');
  console.log('version:', (await queryRows<{ v: string }>(db, 'SELECT version() AS v'))[0]?.v);
  console.log('migrations applied:', appliedMigrations.join(', '));

  // Stands in for Supabase's authenticated role. DELETE is deliberately not
  // granted on public.loads: Migration #7 withdrew hard delete from the API.
  await db.exec(`GRANT USAGE ON SCHEMA public TO ${TEST_ROLE};
    GRANT SELECT, INSERT, UPDATE, DELETE
      ON public.users, public.kyc_records, public.vehicles, public.trailers
      TO ${TEST_ROLE};
    GRANT SELECT, INSERT, UPDATE ON public.loads TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_current_user_role() TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_current_user_role_status() TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_current_user_has_approved_kyc() TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_user_is_active_approved_shipper(uuid) TO ${TEST_ROLE};`);

  await db.exec(`DO $$
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
      CREATE ROLE anon NOLOGIN;
    END IF;
  END
  $$;`);

  const users: Array<[string, UserRole, UserRoleStatus]> = [
    [DRIVER_APPROVED, UserRole.DRIVER, UserRoleStatus.ACTIVE],
    [DRIVER_PENDING, UserRole.DRIVER, UserRoleStatus.ACTIVE],
    [DRIVER_SUSPENDED, UserRole.DRIVER, UserRoleStatus.SUSPENDED],
    [SHIPPER_IND_APPROVED, UserRole.INDIVIDUAL_SHIPPER, UserRoleStatus.ACTIVE],
    [SHIPPER_COMP_APPROVED, UserRole.COMPANY_SHIPPER, UserRoleStatus.ACTIVE],
    [SHIPPER_SUSPENDED_APPROVED, UserRole.COMPANY_SHIPPER, UserRoleStatus.SUSPENDED],
    [SHIPPER_IND_PENDING, UserRole.INDIVIDUAL_SHIPPER, UserRoleStatus.ACTIVE],
    [SHIPPER_IND_NOKYC, UserRole.INDIVIDUAL_SHIPPER, UserRoleStatus.ACTIVE],
    [STAFF_OPS, UserRole.OPS_ADMIN, UserRoleStatus.ACTIVE],
    [STAFF_SUPER, UserRole.SUPER_ADMIN, UserRoleStatus.ACTIVE],
    [STAFF_OPS_SUSPENDED, UserRole.OPS_ADMIN, UserRoleStatus.SUSPENDED],
    [STAFF_FINANCE, UserRole.FINANCE_ADMIN, UserRoleStatus.ACTIVE],
    [STAFF_ARBITRATOR, UserRole.DISPUTE_ARBITRATOR, UserRoleStatus.ACTIVE],
  ];
  let phoneSeq = 0;
  for (const [id, role, status] of users) {
    phoneSeq += 1;
    await db.query('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [id, `${id}@tld.test`]);
    await db.query(
      `INSERT INTO public.users (id, phone, role, role_status) VALUES ($1, $2, $3, $4)`,
      [id, `0913000${String(phoneSeq).padStart(4, '0')}`, role, status],
    );
  }

  // SHIPPER_IND_NOKYC deliberately has no kyc_records row.
  await db.query(`INSERT INTO public.kyc_records (user_id, kyc_status) VALUES
    ('${DRIVER_APPROVED}', '${KycStatus.APPROVED}'),
    ('${DRIVER_PENDING}', '${KycStatus.PENDING}'),
    ('${DRIVER_SUSPENDED}', '${KycStatus.APPROVED}'),
    ('${SHIPPER_IND_APPROVED}', '${KycStatus.APPROVED}'),
    ('${SHIPPER_COMP_APPROVED}', '${KycStatus.APPROVED}'),
    ('${SHIPPER_SUSPENDED_APPROVED}', '${KycStatus.APPROVED}'),
    ('${SHIPPER_IND_PENDING}', '${KycStatus.PENDING}')`);
});

after(async () => {
  await db.close();
});

// ---------------------------------------------------------------- Group A

test('A1: Migration #7 applies successfully', async () => {
  assert.equal(
    await scalarInt(`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'loads'`),
    1,
  );
  assert.ok(appliedMigrations.includes(MIGRATION_07), 'Migration #7 must be in the applied list');
});

test('A2: applying Migration #7 a second time succeeds', async () => {
  await assert.doesNotReject(() => applyMigrations(db, { only: [MIGRATION_07] }));
});

test('A3: applied migration filenames equal exactly Migrations #1 to #7', async () => {
  assert.deepEqual(appliedMigrations, MIGRATIONS);
});

test('A4: public.loads still exists', async () => {
  assert.equal(
    await scalarInt(`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'loads'`),
    1,
  );
});

test('A5: public.offers and public.trips do not exist', async () => {
  const rows = await queryRows<{ table_name: string }>(
    db,
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name IN ('offers', 'trips') ORDER BY table_name`,
  );
  assert.deepEqual(rows, [], 'no offers or trips table may exist');
});

test('A6: no escrow, ledger, dispute or wallet table exists', async () => {
  const rows = await queryRows<{ table_name: string }>(
    db,
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public'
        AND (table_name LIKE '%escrow%' OR table_name LIKE '%ledger%'
             OR table_name LIKE '%dispute%' OR table_name LIKE '%wallet%')
      ORDER BY table_name`,
  );
  assert.deepEqual(rows, [], 'no escrow, ledger, dispute or wallet table may exist');
});

test('A7: Migrations #1 to #6 objects still exist', async () => {
  for (const table of ['users', 'kyc_records', 'vehicles', 'trailers', 'loads']) {
    assert.equal(
      await scalarInt(
        `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public' AND table_name = $1`,
        [table],
      ),
      1,
      `public.${table} must still exist`,
    );
  }
  const rows = await queryRows<{ proname: string }>(
    db,
    `SELECT p.proname FROM pg_proc p
      WHERE p.pronamespace = 'public'::regnamespace
        AND p.proname IN ('tld_current_user_role', 'tld_current_user_role_status',
                          'tld_current_user_has_approved_kyc', 'tld_fleet_guard_review',
                          'tld_kyc_guard_review', 'tld_users_guard_privileged_columns')
      ORDER BY p.proname`,
  );
  assert.equal(rows.length, 6, 'the Migration #1-#6 helpers must still exist');
});

// ---------------------------------------------------------------- Group B

test('B1: loads has 24 columns including posted_at and cancelled_at', async () => {
  const rows = await queryRows<{ column_name: string }>(
    db,
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'loads' ORDER BY ordinal_position`,
  );
  assert.deepEqual(rows.map((row) => row.column_name), [...LOAD_COLUMNS]);
  assert.equal(rows.length, 24);
});

test('B2: posted_at and cancelled_at are nullable timestamptz columns', async () => {
  const rows = await queryRows<{ column_name: string; data_type: string; is_nullable: string }>(
    db,
    `SELECT column_name, data_type, is_nullable FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'loads'
        AND column_name IN ('posted_at', 'cancelled_at') ORDER BY column_name`,
  );
  assert.deepEqual(
    rows.map((row) => [row.column_name, row.data_type, row.is_nullable]),
    [
      ['cancelled_at', 'timestamp with time zone', 'YES'],
      ['posted_at', 'timestamp with time zone', 'YES'],
    ],
  );
});

test('B3: the two lifecycle consistency constraints exist', async () => {
  const rows = await queryRows<{ conname: string; contype: string; def: string }>(
    db,
    `SELECT c.conname, c.contype, pg_get_constraintdef(c.oid) AS def
       FROM pg_constraint c
       JOIN pg_class t ON t.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = 'public' AND t.relname = 'loads'
        AND c.conname IN ('loads_posted_at_consistency', 'loads_cancelled_at_consistency')
      ORDER BY c.conname`,
  );
  assert.equal(rows.length, 2, 'both lifecycle constraints must exist');
  for (const row of rows) {
    assert.equal(row.contype, 'c', `${row.conname} must be a CHECK constraint`);
  }
  const byName = new Map(rows.map((row) => [row.conname, row.def]));
  assert.match(byName.get('loads_posted_at_consistency') ?? '', /posted_at IS NULL/);
  assert.match(byName.get('loads_posted_at_consistency') ?? '', /posted_at IS NOT NULL/);
  assert.match(byName.get('loads_cancelled_at_consistency') ?? '', /cancelled_at IS NULL/);
  assert.match(byName.get('loads_cancelled_at_consistency') ?? '', /cancelled_at IS NOT NULL/);
});

test('B4: loads keeps exactly its two user triggers', async () => {
  const rows = await queryRows<{ tgname: string }>(
    db,
    `SELECT tgname FROM pg_trigger WHERE tgrelid = 'public.loads'::regclass AND NOT tgisinternal ORDER BY tgname`,
  );
  // Migration #6 installed loads_updated_at -> tld_updated_at_touch and the guard
  // trigger tld_loads_guard_write; Migration #7 only redefines the guard function.
  assert.deepEqual(rows.map((row) => row.tgname), ['loads_updated_at', 'tld_loads_guard_write']);
});

test('B5: tld_loads_guard_write calls tld_loads_guard_write()', async () => {
  const rows = await queryRows<{ proname: string }>(
    db,
    `SELECT p.proname FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
      WHERE t.tgrelid = 'public.loads'::regclass AND NOT t.tgisinternal AND t.tgname = 'tld_loads_guard_write'`,
  );
  assert.deepEqual(rows.map((row) => row.proname), ['tld_loads_guard_write']);
});

test('B6: tld_ function set is the previous ten plus the shipper helper', async () => {
  const rows = await queryRows<{ proname: string }>(
    db,
    `SELECT DISTINCT p.proname FROM pg_proc p
      WHERE p.pronamespace = 'public'::regnamespace
        AND p.proname LIKE 'tld\\_%'
        AND NOT EXISTS (
          SELECT 1 FROM pg_depend d
           WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
      ORDER BY p.proname`,
  );
  assert.deepEqual(rows.map((row) => row.proname), TLD_FUNCTIONS);
  assert.equal(rows.length, 11);
});

test('B7: tld_user_is_active_approved_shipper(uuid) has the expected definition', async () => {
  const rows = await queryRows<{ n: number; result: string; secdef: boolean; config: string[] | null }>(
    db,
    `SELECT count(*) OVER ()::int AS n,
            pg_get_function_result(p.oid) AS result,
            p.prosecdef AS secdef,
            p.proconfig AS config
       FROM pg_proc p
      WHERE p.pronamespace = 'public'::regnamespace
        AND p.proname = 'tld_user_is_active_approved_shipper'
        AND pg_get_function_identity_arguments(p.oid) = 'target_user_id uuid'`,
  );
  assert.equal(rows.length, 1, 'exactly one overload may exist');
  assert.equal(rows[0]?.n, 1);
  assert.equal(rows[0]?.result, 'boolean');
  assert.equal(rows[0]?.secdef, true, 'must be SECURITY DEFINER');
  assert.deepEqual(rows[0]?.config, ['search_path=public']);
});

test('B8: tld_loads_guard_write remains SECURITY DEFINER with search_path=public', async () => {
  const rows = await queryRows<{ secdef: boolean; config: string[] | null }>(
    db,
    `SELECT p.prosecdef AS secdef, p.proconfig AS config FROM pg_proc p
      WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'tld_loads_guard_write'`,
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.secdef, true);
  assert.deepEqual(rows[0]?.config, ['search_path=public']);
});

test('B9: PUBLIC cannot execute tld_loads_guard_write directly', async () => {
  const rows = await queryRows<{ n: number }>(
    db,
    `SELECT count(*)::int AS n FROM pg_proc p
      CROSS JOIN LATERAL aclexplode(p.proacl) x
      WHERE p.pronamespace = 'public'::regnamespace
        AND p.proname = 'tld_loads_guard_write' AND x.grantee = 0`,
  );
  assert.equal(rows[0]?.n, 0, 'no PUBLIC EXECUTE grant may exist on the guard');
});

test('B10: PUBLIC cannot execute tld_user_is_active_approved_shipper(uuid)', async () => {
  const rows = await queryRows<{ n: number }>(
    db,
    `SELECT count(*)::int AS n FROM pg_proc p
      CROSS JOIN LATERAL aclexplode(p.proacl) x
      WHERE p.pronamespace = 'public'::regnamespace
        AND p.proname = 'tld_user_is_active_approved_shipper' AND x.grantee = 0`,
  );
  assert.equal(rows[0]?.n, 0, 'no PUBLIC EXECUTE grant may exist on the helper');
});

test('B11: authenticated can execute tld_user_is_active_approved_shipper(uuid)', async () => {
  assert.equal(
    await scalarInt(
      `SELECT has_function_privilege('authenticated', 'public.tld_user_is_active_approved_shipper(uuid)', 'EXECUTE')::int AS n`,
    ),
    1,
  );
});

test('B12: the loads index set is unchanged from Migration #6', async () => {
  const rows = await queryRows<{ indexname: string }>(
    db,
    `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'loads' ORDER BY indexname`,
  );
  assert.deepEqual(rows.map((row) => row.indexname), LOAD_INDEXES);
});

// ---------------------------------------------------------------- Group C

test('C1: draft with posted_at non-NULL is rejected', async () => {
  await inTransaction(async () => {
    await expectCheckViolation(
      () => insertLoadSeeded({ status: LoadStatus.DRAFT, postedAt: new Date().toISOString() }),
      'C1',
    );
  });
});

test('C2: posted with posted_at NULL is rejected', async () => {
  await inTransaction(async () => {
    await expectCheckViolation(
      () => insertLoadSeeded({ status: LoadStatus.POSTED, postedAt: null }),
      'C2',
    );
  });
});

test('C3: offer_accepted with posted_at NULL is rejected', async () => {
  await inTransaction(async () => {
    await expectCheckViolation(
      () => insertLoadSeeded({ status: LoadStatus.OFFER_ACCEPTED, postedAt: null }),
      'C3',
    );
  });
});

test('C4: cancelled with posted_at NULL is rejected', async () => {
  await inTransaction(async () => {
    await expectCheckViolation(
      () => insertLoadSeeded({ status: LoadStatus.CANCELLED, postedAt: null }),
      'C4',
    );
  });
});

test('C5: cancelled with both timestamps is accepted', async () => {
  await inTransaction(async () => {
    const id = await insertLoadSeeded({ status: LoadStatus.CANCELLED });
    const row = await loadLifecycle(id);
    assert.equal(row.load_status, 'cancelled');
    assert.equal(row.has_posted_at, true);
    assert.equal(row.has_cancelled_at, true);
  });
});

test('C6: non-cancelled row with cancelled_at is rejected', async () => {
  await inTransaction(async () => {
    await expectCheckViolation(
      () =>
        insertLoadSeeded({
          status: LoadStatus.POSTED,
          cancelledAt: new Date().toISOString(),
        }),
      'C6',
    );
  });
});

test('C7: draft with both timestamps NULL is accepted', async () => {
  await inTransaction(async () => {
    const id = await insertLoadSeeded({ status: LoadStatus.DRAFT });
    const row = await loadLifecycle(id);
    assert.equal(row.load_status, 'draft');
    assert.equal(row.has_posted_at, false);
    assert.equal(row.has_cancelled_at, false);
  });
});

test('C8: backend/service-role may insert posted with posted_at supplied', async () => {
  await inTransaction(async () => {
    const id = await insertLoadSeeded({ status: LoadStatus.POSTED });
    const row = await loadLifecycle(id);
    assert.equal(row.load_status, 'posted');
    assert.equal(row.has_posted_at, true);
  });
});

test('C9: backend/service-role insert posted without posted_at fails with 23514', async () => {
  await inTransaction(async () => {
    await expectCheckViolation(
      () => insertLoadSeeded({ status: LoadStatus.POSTED, postedAt: null }),
      'C9',
    );
  });
});

// ---------------------------------------------------------------- Group D

test('D1: approved shipper publishes own draft', async () => {
  await inTransaction(async () => {
    const id = await insertLoadSeeded({ status: LoadStatus.DRAFT });
    await actAs(SHIPPER_IND_APPROVED, async () => {
      const count = await affected(`UPDATE public.loads SET load_status = 'posted' WHERE id = $1`, [id]);
      assert.equal(count, 1);
      const row = await loadLifecycle(id);
      assert.equal(row.load_status, 'posted');
      assert.equal(row.has_posted_at, true);
      assert.equal(row.has_cancelled_at, false);
    });
  });
});

test('D2: pending-KYC shipper cannot publish', async () => {
  await inTransaction(async () => {
    const id = await insertLoadSeeded({ shipper: SHIPPER_IND_PENDING, status: LoadStatus.DRAFT });
    await actAs(SHIPPER_IND_PENDING, async () => {
      const row = await expectRefusedThen(
        () => db.query(`UPDATE public.loads SET load_status = 'posted' WHERE id = $1`, [id]),
        KYC_MESSAGE,
        'D2',
        () => ownerLoadLifecycle(id),
      );
      assert.equal(row.load_status, 'draft');
    });
  });
});

test('D3: shipper with no KYC row cannot publish', async () => {
  await inTransaction(async () => {
    const id = await insertLoadSeeded({ shipper: SHIPPER_IND_NOKYC, status: LoadStatus.DRAFT });
    await actAs(SHIPPER_IND_NOKYC, async () => {
      const row = await expectRefusedThen(
        () => db.query(`UPDATE public.loads SET load_status = 'posted' WHERE id = $1`, [id]),
        KYC_MESSAGE,
        'D3',
        () => ownerLoadLifecycle(id),
      );
      assert.equal(row.load_status, 'draft');
    });
  });
});

test('D4: approved company shipper publishes own draft', async () => {
  await inTransaction(async () => {
    const id = await insertLoadSeeded({ shipper: SHIPPER_COMP_APPROVED, status: LoadStatus.DRAFT });
    await actAs(SHIPPER_COMP_APPROVED, async () => {
      const count = await affected(`UPDATE public.loads SET load_status = 'posted' WHERE id = $1`, [id]);
      assert.equal(count, 1);
    });
  });
});

test('D5: draft creation does not require approved KYC', async () => {
  await inTransaction(async () => {
    await actAs(SHIPPER_IND_PENDING, async () => {
      const count = await affected(
        `INSERT INTO public.loads
           (shipper_id, load_status, cargo_title, pickup_province, pickup_city,
            delivery_province, delivery_city, weight_kg, amount_irr)
         VALUES ($1, 'draft', 'draft from pending KYC', 'tehran', 'tehran', 'tabriz', 'tabriz', 1000, 1000000)`,
        [SHIPPER_IND_PENDING],
      );
      assert.equal(count, 1);
    });
  });
});

test('D6: shipper cannot set posted_at directly', async () => {
  await inTransaction(async () => {
    const id = await insertLoadSeeded({ status: LoadStatus.DRAFT });
    await actAs(SHIPPER_IND_APPROVED, async () => {
      await expectPrivilegeError(
        () => db.query(`UPDATE public.loads SET posted_at = now() WHERE id = $1`, [id]),
        LIFECYCLE_MESSAGE,
        'D6',
      );
    });
  });
});

test('D7: shipper cannot set cancelled_at directly', async () => {
  await inTransaction(async () => {
    const id = await insertLoadSeeded({ status: LoadStatus.DRAFT });
    await actAs(SHIPPER_IND_APPROVED, async () => {
      await expectPrivilegeError(
        () => db.query(`UPDATE public.loads SET cancelled_at = now() WHERE id = $1`, [id]),
        LIFECYCLE_MESSAGE,
        'D7',
      );
    });
  });
});

// ---------------------------------------------------------------- Group E

async function postedLoadForOwner(): Promise<string> {
  return insertLoadSeeded({ shipper: SHIPPER_IND_APPROVED, status: LoadStatus.POSTED });
}

test('E1: owner cannot change amount_irr while posted', async () => {
  await inTransaction(async () => {
    const id = await postedLoadForOwner();
    await actAs(SHIPPER_IND_APPROVED, async () => {
      await expectPrivilegeError(
        () => db.query(`UPDATE public.loads SET amount_irr = 2000000 WHERE id = $1`, [id]),
        COMMERCIAL_MESSAGE,
        'E1',
      );
    });
  });
});

test('E2: owner cannot change pickup_city while posted', async () => {
  await inTransaction(async () => {
    const id = await postedLoadForOwner();
    await actAs(SHIPPER_IND_APPROVED, async () => {
      await expectPrivilegeError(
        () => db.query(`UPDATE public.loads SET pickup_city = 'qom' WHERE id = $1`, [id]),
        COMMERCIAL_MESSAGE,
        'E2',
      );
    });
  });
});

test('E3: owner cannot change delivery_city while posted', async () => {
  await inTransaction(async () => {
    const id = await postedLoadForOwner();
    await actAs(SHIPPER_IND_APPROVED, async () => {
      await expectPrivilegeError(
        () => db.query(`UPDATE public.loads SET delivery_city = 'shiraz' WHERE id = $1`, [id]),
        COMMERCIAL_MESSAGE,
        'E3',
      );
    });
  });
});

test('E4: owner cannot change cargo_title while posted', async () => {
  await inTransaction(async () => {
    const id = await postedLoadForOwner();
    await actAs(SHIPPER_IND_APPROVED, async () => {
      await expectPrivilegeError(
        () => db.query(`UPDATE public.loads SET cargo_title = 'changed' WHERE id = $1`, [id]),
        COMMERCIAL_MESSAGE,
        'E4',
      );
    });
  });
});

test('E5: owner cannot change notes while posted', async () => {
  await inTransaction(async () => {
    const id = await postedLoadForOwner();
    await actAs(SHIPPER_IND_APPROVED, async () => {
      await expectPrivilegeError(
        () => db.query(`UPDATE public.loads SET notes = 'changed' WHERE id = $1`, [id]),
        COMMERCIAL_MESSAGE,
        'E5',
      );
    });
  });
});

test('E6: owner cannot change required_vehicle_type while posted', async () => {
  await inTransaction(async () => {
    const id = await postedLoadForOwner();
    await actAs(SHIPPER_IND_APPROVED, async () => {
      await expectPrivilegeError(
        () => db.query(`UPDATE public.loads SET required_vehicle_type = 'truck_6w' WHERE id = $1`, [id]),
        COMMERCIAL_MESSAGE,
        'E6',
      );
    });
  });
});

test('E7: owner cannot change the pickup window while posted', async () => {
  await inTransaction(async () => {
    const id = await postedLoadForOwner();
    await actAs(SHIPPER_IND_APPROVED, async () => {
      await expectPrivilegeError(
        () => db.query(`UPDATE public.loads SET pickup_window_starts_at = now() + interval '1 day' WHERE id = $1`, [id]),
        COMMERCIAL_MESSAGE,
        'E7',
      );
    });
  });
});

test('E8: owner cancels a posted load and posted_at is preserved', async () => {
  await inTransaction(async () => {
    const id = await postedLoadForOwner();
    const before = await loadLifecycle(id);
    await actAs(SHIPPER_IND_APPROVED, async () => {
      const count = await affected(`UPDATE public.loads SET load_status = 'cancelled' WHERE id = $1`, [id]);
      assert.equal(count, 1);
      const after = await loadLifecycle(id);
      assert.equal(after.load_status, 'cancelled');
      assert.equal(after.posted_at, before.posted_at, 'posted_at must not change on cancellation');
      assert.equal(after.has_cancelled_at, true);
    });
  });
});

test('E9: cancelled load commercial edit by owner is refused', async () => {
  await inTransaction(async () => {
    const id = await insertLoadSeeded({ shipper: SHIPPER_IND_APPROVED, status: LoadStatus.CANCELLED });
    await actAs(SHIPPER_IND_APPROVED, async () => {
      const count = await affected(`UPDATE public.loads SET amount_irr = 2000000 WHERE id = $1`, [id]);
      assert.equal(count, 0, 'RLS USING must hide the cancelled row from the owner');
    });
    const rows = await queryRows<{ amount_irr: string }>(
      db,
      'SELECT amount_irr::text AS amount_irr FROM public.loads WHERE id = $1',
      [id],
    );
    assert.equal(rows[0]?.amount_irr, '1000000');
  });
});

test('E10: publishing with a simultaneous commercial change is refused', async () => {
  await inTransaction(async () => {
    const id = await insertLoadSeeded({ status: LoadStatus.DRAFT });
    await actAs(SHIPPER_IND_APPROVED, async () => {
      const row = await expectRefusedThen(
        () =>
          db.query(`UPDATE public.loads SET load_status = 'posted', amount_irr = 2000000 WHERE id = $1`, [id]),
        PUBLISH_CHANGE_MESSAGE,
        'E10',
        () => ownerLoadLifecycle(id),
      );
      assert.equal(row.load_status, 'draft');
    });
  });
});

test('E11: cancelling a draft with a simultaneous city change is refused', async () => {
  await inTransaction(async () => {
    const id = await insertLoadSeeded({ status: LoadStatus.DRAFT });
    await actAs(SHIPPER_IND_APPROVED, async () => {
      await expectPrivilegeError(
        () =>
          db.query(`UPDATE public.loads SET load_status = 'cancelled', pickup_city = 'qom' WHERE id = $1`, [id]),
        CANCEL_CHANGE_MESSAGE,
        'E11',
      );
    });
  });
});

// ---------------------------------------------------------------- Group F

test('F1: draft to draft commercial edit succeeds', async () => {
  await inTransaction(async () => {
    const id = await insertLoadSeeded({ status: LoadStatus.DRAFT });
    await actAs(SHIPPER_IND_APPROVED, async () => {
      const count = await affected(
        `UPDATE public.loads SET cargo_title = 'edited draft', amount_irr = 3000000 WHERE id = $1`,
        [id],
      );
      assert.equal(count, 1);
      const row = await loadLifecycle(id);
      assert.equal(row.has_posted_at, false, 'a draft must keep posted_at NULL');
      assert.equal(row.has_cancelled_at, false);
    });
  });
});

test('F2: draft to posted succeeds for approved KYC and sets posted_at', async () => {
  await inTransaction(async () => {
    const id = await insertLoadSeeded({ status: LoadStatus.DRAFT });
    await actAs(SHIPPER_IND_APPROVED, async () => {
      assert.equal(await affected(`UPDATE public.loads SET load_status = 'posted' WHERE id = $1`, [id]), 1);
      const row = await loadLifecycle(id);
      assert.equal(row.has_posted_at, true);
    });
  });
});

test('F3: draft to cancelled sets both lifecycle timestamps', async () => {
  await inTransaction(async () => {
    const id = await insertLoadSeeded({ status: LoadStatus.DRAFT });
    await actAs(SHIPPER_IND_APPROVED, async () => {
      assert.equal(await affected(`UPDATE public.loads SET load_status = 'cancelled' WHERE id = $1`, [id]), 1);
      const row = await loadLifecycle(id);
      assert.equal(row.load_status, 'cancelled');
      assert.equal(row.has_posted_at, true);
      assert.equal(row.has_cancelled_at, true);
    });
  });
});

test('F4: posted to cancelled preserves posted_at', async () => {
  await inTransaction(async () => {
    const id = await postedLoadForOwner();
    const before = await loadLifecycle(id);
    await actAs(SHIPPER_IND_APPROVED, async () => {
      assert.equal(await affected(`UPDATE public.loads SET load_status = 'cancelled' WHERE id = $1`, [id]), 1);
      const after = await loadLifecycle(id);
      assert.equal(after.posted_at, before.posted_at);
      assert.equal(after.has_cancelled_at, true);
    });
  });
});

test('F5: shipper draft to offer_accepted is refused', async () => {
  await inTransaction(async () => {
    const id = await insertLoadSeeded({ status: LoadStatus.DRAFT });
    await actAs(SHIPPER_IND_APPROVED, async () => {
      await expectPrivilegeError(
        () => db.query(`UPDATE public.loads SET load_status = 'offer_accepted' WHERE id = $1`, [id]),
        'not allowed for this role',
        'F5',
      );
    });
  });
});

test('F6: shipper draft to in_progress is refused', async () => {
  await inTransaction(async () => {
    const id = await insertLoadSeeded({ status: LoadStatus.DRAFT });
    await actAs(SHIPPER_IND_APPROVED, async () => {
      await expectPrivilegeError(
        () => db.query(`UPDATE public.loads SET load_status = 'in_progress' WHERE id = $1`, [id]),
        'not allowed for this role',
        'F6',
      );
    });
  });
});

test('F7: shipper draft to delivered is refused', async () => {
  await inTransaction(async () => {
    const id = await insertLoadSeeded({ status: LoadStatus.DRAFT });
    await actAs(SHIPPER_IND_APPROVED, async () => {
      await expectPrivilegeError(
        () => db.query(`UPDATE public.loads SET load_status = 'delivered' WHERE id = $1`, [id]),
        'not allowed for this role',
        'F7',
      );
    });
  });
});

test('F8: shipper draft to disputed is refused', async () => {
  await inTransaction(async () => {
    const id = await insertLoadSeeded({ status: LoadStatus.DRAFT });
    await actAs(SHIPPER_IND_APPROVED, async () => {
      await expectPrivilegeError(
        () => db.query(`UPDATE public.loads SET load_status = 'disputed' WHERE id = $1`, [id]),
        'not allowed for this role',
        'F8',
      );
    });
  });
});

test('F9: shipper posted to offer_accepted is refused', async () => {
  await inTransaction(async () => {
    const id = await postedLoadForOwner();
    await actAs(SHIPPER_IND_APPROVED, async () => {
      await expectPrivilegeError(
        () => db.query(`UPDATE public.loads SET load_status = 'offer_accepted' WHERE id = $1`, [id]),
        'not allowed for this role',
        'F9',
      );
    });
  });
});

test('F10: shipper cancelled to posted is refused', async () => {
  await inTransaction(async () => {
    const id = await insertLoadSeeded({ shipper: SHIPPER_IND_APPROVED, status: LoadStatus.CANCELLED });
    await actAs(SHIPPER_IND_APPROVED, async () => {
      const count = await affected(`UPDATE public.loads SET load_status = 'posted' WHERE id = $1`, [id]);
      assert.equal(count, 0, 'RLS USING must hide the cancelled row from the owner');
    });
    const row = await loadLifecycle(id);
    assert.equal(row.load_status, 'cancelled');
  });
});

// ---------------------------------------------------------------- Group G

test('G1: active ops_admin cancels a draft', async () => {
  await inTransaction(async () => {
    const id = await insertLoadSeeded({ status: LoadStatus.DRAFT });
    await actAs(STAFF_OPS, async () => {
      assert.equal(await affected(`UPDATE public.loads SET load_status = 'cancelled' WHERE id = $1`, [id]), 1);
      const row = await loadLifecycle(id);
      assert.equal(row.has_posted_at, true);
      assert.equal(row.has_cancelled_at, true);
    });
  });
});

test('G2: active ops_admin cancels a posted load and posted_at is unchanged', async () => {
  await inTransaction(async () => {
    const id = await postedLoadForOwner();
    const before = await loadLifecycle(id);
    await actAs(STAFF_OPS, async () => {
      assert.equal(await affected(`UPDATE public.loads SET load_status = 'cancelled' WHERE id = $1`, [id]), 1);
      const after = await loadLifecycle(id);
      assert.equal(after.posted_at, before.posted_at);
      assert.equal(after.has_cancelled_at, true);
    });
  });
});

test('G3: active super_admin cancels a posted load', async () => {
  await inTransaction(async () => {
    const id = await postedLoadForOwner();
    await actAs(STAFF_SUPER, async () => {
      assert.equal(await affected(`UPDATE public.loads SET load_status = 'cancelled' WHERE id = $1`, [id]), 1);
      const row = await loadLifecycle(id);
      assert.equal(row.load_status, 'cancelled');
    });
  });
});

test('G4: ops_admin cannot move cancelled back to posted', async () => {
  await inTransaction(async () => {
    const id = await insertLoadSeeded({ status: LoadStatus.CANCELLED });
    await actAs(STAFF_OPS, async () => {
      const row = await expectRefusedThen(
        () => db.query(`UPDATE public.loads SET load_status = 'posted' WHERE id = $1`, [id]),
        BACKEND_MESSAGE,
        'G4',
        () => ownerLoadLifecycle(id),
      );
      assert.equal(row.load_status, 'cancelled');
    });
  });
});

test('G5: ops_admin cannot move delivered back to draft', async () => {
  await inTransaction(async () => {
    const id = await insertLoadSeeded({ status: LoadStatus.DELIVERED });
    await actAs(STAFF_OPS, async () => {
      const row = await expectRefusedThen(
        () => db.query(`UPDATE public.loads SET load_status = 'draft' WHERE id = $1`, [id]),
        BACKEND_MESSAGE,
        'G5',
        () => ownerLoadLifecycle(id),
      );
      assert.equal(row.load_status, 'delivered');
    });
  });
});

test('G6: ops_admin cannot move posted to offer_accepted', async () => {
  await inTransaction(async () => {
    const id = await postedLoadForOwner();
    await actAs(STAFF_OPS, async () => {
      await expectPrivilegeError(
        () => db.query(`UPDATE public.loads SET load_status = 'offer_accepted' WHERE id = $1`, [id]),
        BACKEND_MESSAGE,
        'G6',
      );
    });
  });
});

test('G7: ops_admin cannot move posted to in_progress', async () => {
  await inTransaction(async () => {
    const id = await postedLoadForOwner();
    await actAs(STAFF_OPS, async () => {
      await expectPrivilegeError(
        () => db.query(`UPDATE public.loads SET load_status = 'in_progress' WHERE id = $1`, [id]),
        BACKEND_MESSAGE,
        'G7',
      );
    });
  });
});

test("G8: ops_admin cannot change another user's posted amount", async () => {
  await inTransaction(async () => {
    const id = await postedLoadForOwner();
    await actAs(STAFF_OPS, async () => {
      // The posted-terms immutability rule fires before the staff-specific message.
      await expectPrivilegeError(
        () => db.query(`UPDATE public.loads SET amount_irr = 9000000 WHERE id = $1`, [id]),
        COMMERCIAL_MESSAGE,
        'G8',
      );
    });
  });
});

test('G9: ops_admin cannot change shipper_id', async () => {
  await inTransaction(async () => {
    const id = await postedLoadForOwner();
    await actAs(STAFF_OPS, async () => {
      await expectPrivilegeError(
        () => db.query(`UPDATE public.loads SET shipper_id = $2 WHERE id = $1`, [id, SHIPPER_COMP_APPROVED]),
        IDENTITY_MESSAGE,
        'G9',
      );
    });
  });
});

test('G10: suspended ops_admin cannot update a load', async () => {
  await inTransaction(async () => {
    const id = await postedLoadForOwner();
    await actAs(STAFF_OPS_SUSPENDED, async () => {
      const count = await affected(`UPDATE public.loads SET load_status = 'posted' WHERE id = $1`, [id]);
      assert.equal(count, 0, 'RLS USING must exclude suspended staff');
    });
    const row = await ownerLoadLifecycle(id);
    assert.equal(row.load_status, 'posted');
  });
});

test('G11: finance_admin cannot update a load', async () => {
  await inTransaction(async () => {
    const id = await postedLoadForOwner();
    await actAs(STAFF_FINANCE, async () => {
      const count = await affected(`UPDATE public.loads SET load_status = 'posted' WHERE id = $1`, [id]);
      assert.equal(count, 0);
    });
  });
});

test('G12: dispute_arbitrator cannot update a load', async () => {
  await inTransaction(async () => {
    const id = await postedLoadForOwner();
    await actAs(STAFF_ARBITRATOR, async () => {
      const count = await affected(`UPDATE public.loads SET load_status = 'posted' WHERE id = $1`, [id]);
      assert.equal(count, 0);
    });
  });
});

// ---------------------------------------------------------------- Group H

test('H1: authenticated has no DELETE on public.loads', async () => {
  assert.equal(
    await scalarInt(`SELECT has_table_privilege('authenticated', 'public.loads', 'DELETE')::int AS n`),
    0,
  );
});

test('H2: loads_delete_superadmin no longer exists', async () => {
  assert.equal(
    await scalarInt(
      `SELECT count(*)::int AS n FROM pg_policies
        WHERE schemaname = 'public' AND tablename = 'loads' AND policyname = 'loads_delete_superadmin'`,
    ),
    0,
  );
});

test('H3: loads has no DELETE policy', async () => {
  assert.equal(
    await scalarInt(
      `SELECT count(*)::int AS n FROM pg_policies
        WHERE schemaname = 'public' AND tablename = 'loads' AND cmd = 'DELETE'`,
    ),
    0,
  );
});

test('H4: active super_admin DELETE is refused at the privilege layer', async () => {
  await inTransaction(async () => {
    const id = await postedLoadForOwner();
    await actAs(STAFF_SUPER, async () => {
      const row = await expectRefusedThen(
        () => db.query('DELETE FROM public.loads WHERE id = $1', [id]),
        /permission denied/,
        'H4',
        () => ownerLoadLifecycle(id),
      );
      assert.equal(row.load_status, 'posted');
    });
  });
});

test('H5: active ops_admin DELETE is refused at the privilege layer', async () => {
  await inTransaction(async () => {
    const id = await postedLoadForOwner();
    await actAs(STAFF_OPS, async () => {
      await expectPrivilegeError(
        () => db.query('DELETE FROM public.loads WHERE id = $1', [id]),
        /permission denied/,
        'H5',
      );
    });
  });
});

test('H6: owning shipper DELETE is refused at the privilege layer', async () => {
  await inTransaction(async () => {
    const id = await postedLoadForOwner();
    await actAs(SHIPPER_IND_APPROVED, async () => {
      await expectPrivilegeError(
        () => db.query('DELETE FROM public.loads WHERE id = $1', [id]),
        /permission denied/,
        'H6',
      );
    });
  });
});

test('H7: backend/service-role DELETE still works for trusted maintenance', async () => {
  await inTransaction(async () => {
    const id = await postedLoadForOwner();
    assert.equal(await affected('DELETE FROM public.loads WHERE id = $1', [id]), 1);
    const rows = await queryRows<{ n: number }>(
      db,
      'SELECT count(*)::int AS n FROM public.loads WHERE id = $1',
      [id],
    );
    assert.equal(rows[0]?.n, 0);
  });
});

// ---------------------------------------------------------------- Group I

test('I1: approved driver sees the posted load of an active approved shipper', async () => {
  await inTransaction(async () => {
    const seeds = await seedMarketplace();
    await actAs(DRIVER_APPROVED, async () => {
      const visible = await visibleLoadIds([seeds.approvedPosted]);
      assert.deepEqual(visible, [seeds.approvedPosted]);
      assert.equal(await scalarInt('SELECT count(*)::int AS n FROM public.loads'), 1);
    });
  });
});

test('I2: approved driver does not see a pending-KYC shipper load', async () => {
  await inTransaction(async () => {
    const seeds = await seedMarketplace();
    await actAs(DRIVER_APPROVED, async () => {
      assert.deepEqual(await visibleLoadIds([seeds.pendingPosted]), []);
    });
  });
});

test('I3: approved driver does not see a suspended shipper load', async () => {
  await inTransaction(async () => {
    const seeds = await seedMarketplace();
    await actAs(DRIVER_APPROVED, async () => {
      assert.deepEqual(await visibleLoadIds([seeds.suspendedPosted]), []);
    });
  });
});

test('I4: approved driver does not see a draft load', async () => {
  await inTransaction(async () => {
    const seeds = await seedMarketplace();
    await actAs(DRIVER_APPROVED, async () => {
      assert.deepEqual(await visibleLoadIds([seeds.approvedDraft]), []);
    });
  });
});

test('I5: approved driver does not see a cancelled load', async () => {
  await inTransaction(async () => {
    const seeds = await seedMarketplace();
    await actAs(DRIVER_APPROVED, async () => {
      assert.deepEqual(await visibleLoadIds([seeds.approvedCancelled]), []);
    });
  });
});

test('I6: pending-KYC driver sees no marketplace loads', async () => {
  await inTransaction(async () => {
    await seedMarketplace();
    await actAs(DRIVER_PENDING, async () => {
      assert.equal(await scalarInt('SELECT count(*)::int AS n FROM public.loads'), 0);
    });
  });
});

test('I7: suspended driver sees no marketplace loads', async () => {
  await inTransaction(async () => {
    await seedMarketplace();
    await actAs(DRIVER_SUSPENDED, async () => {
      assert.equal(await scalarInt('SELECT count(*)::int AS n FROM public.loads'), 0);
    });
  });
});

test('I8: the owning shipper still sees its own draft, posted and cancelled loads', async () => {
  await inTransaction(async () => {
    const seeds = await seedMarketplace();
    await actAs(SHIPPER_IND_APPROVED, async () => {
      const visible = await visibleLoadIds([
        seeds.approvedPosted,
        seeds.approvedDraft,
        seeds.approvedCancelled,
      ]);
      assert.equal(visible.length, 3);
      assert.equal(await scalarInt('SELECT count(*)::int AS n FROM public.loads'), 3);
    });
  });
});

test('I9: active ops_admin sees every seeded load through staff SELECT', async () => {
  await inTransaction(async () => {
    await seedMarketplace();
    await actAs(STAFF_OPS, async () => {
      assert.equal(await scalarInt('SELECT count(*)::int AS n FROM public.loads'), 5);
    });
  });
});

test('I10: suspended ops_admin loses staff-wide visibility', async () => {
  await inTransaction(async () => {
    await seedMarketplace();
    await actAs(STAFF_OPS_SUSPENDED, async () => {
      assert.equal(await scalarInt('SELECT count(*)::int AS n FROM public.loads'), 0);
    });
  });
});

// ---------------------------------------------------------------- Group J

test('J1: RLS is enabled on public.loads', async () => {
  assert.equal(
    await scalarInt(`SELECT relrowsecurity::int AS n FROM pg_class WHERE oid = 'public.loads'::regclass`),
    1,
  );
});

test('J2: policy names are exactly the six expected policies', async () => {
  const rows = await queryRows<{ policyname: string }>(
    db,
    `SELECT policyname FROM pg_policies
      WHERE schemaname = 'public' AND tablename = 'loads' ORDER BY policyname`,
  );
  assert.deepEqual(rows.map((row) => row.policyname), LOAD_POLICY_NAMES);
});

test('J3: policy count is 6', async () => {
  assert.equal(
    await scalarInt(
      `SELECT count(*)::int AS n FROM pg_policies WHERE schemaname = 'public' AND tablename = 'loads'`,
    ),
    6,
  );
});

test('J4: no DELETE policy exists', async () => {
  assert.equal(
    await scalarInt(
      `SELECT count(*)::int AS n FROM pg_policies WHERE schemaname = 'public' AND tablename = 'loads' AND cmd = 'DELETE'`,
    ),
    0,
  );
});

test('J5: authenticated privileges on loads are SELECT/INSERT/UPDATE only', async () => {
  const rows = await queryRows<{ s: boolean; i: boolean; u: boolean; d: boolean }>(
    db,
    `SELECT has_table_privilege('authenticated', 'public.loads', 'SELECT') AS s,
            has_table_privilege('authenticated', 'public.loads', 'INSERT') AS i,
            has_table_privilege('authenticated', 'public.loads', 'UPDATE') AS u,
            has_table_privilege('authenticated', 'public.loads', 'DELETE') AS d`,
  );
  assert.deepEqual(rows[0], { s: true, i: true, u: true, d: false });
});

test('J6: anon has no privileges on loads', async () => {
  const rows = await queryRows<{ s: boolean; i: boolean; u: boolean; d: boolean }>(
    db,
    `SELECT has_table_privilege('anon', 'public.loads', 'SELECT') AS s,
            has_table_privilege('anon', 'public.loads', 'INSERT') AS i,
            has_table_privilege('anon', 'public.loads', 'UPDATE') AS u,
            has_table_privilege('anon', 'public.loads', 'DELETE') AS d`,
  );
  assert.deepEqual(rows[0], { s: false, i: false, u: false, d: false });
});

test('J7: public tld_ function count is 11', async () => {
  assert.equal(
    await scalarInt(
      `SELECT count(DISTINCT p.proname)::int AS n FROM pg_proc p
        WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'tld\\_%'`,
    ),
    11,
  );
});

test('J8: no offers or trips table exists', async () => {
  assert.equal(
    await scalarInt(
      `SELECT count(*)::int AS n FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name IN ('offers', 'trips')`,
    ),
    0,
  );
});

test('J9: no fee, tax, net, escrow or ledger column exists on loads', async () => {
  const rows = await queryRows<{ column_name: string }>(
    db,
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'loads'
        AND (column_name LIKE '%fee%' OR column_name LIKE '%tax%' OR column_name LIKE '%net%'
             OR column_name LIKE '%escrow%' OR column_name LIKE '%ledger%')
      ORDER BY column_name`,
  );
  assert.deepEqual(rows, []);
});
