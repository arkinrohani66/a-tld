import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { PGlite } from '@electric-sql/pglite';
import { KycStatus, Language, UserRole, UserRoleStatus } from '@tld/contracts';
import {
  applyMigrations,
  applySqlFixture,
  createDatabase,
  listMigrations,
  queryRows,
  readMigration,
} from './helpers/pglite.js';

/**
 * Migration #2: public.users, public.kyc_records, the two role helpers and RLS.
 *
 * Engine: in-process PGlite/WASM, no Supabase instance and no network. The
 * Supabase runtime pieces (schema auth, auth.users, auth.uid(), the
 * authenticated role) come from helpers/auth-stub.sql, which is test-only
 * scaffolding and never deployed. RLS row filtering therefore runs against a
 * stub auth.uid(): Group H proves the policies behave as written for a
 * non-owner role, it does not prove Supabase JWT verification.
 */

const MIGRATION_01 = '20261205172551_core_extensions_enums_and_helpers.sql';
const TEST_ROLE = 'tld_test_user';

const USERS_POLICIES: Record<string, string> = {
  users_delete_superadmin: 'DELETE',
  users_select_own: 'SELECT',
  users_select_staff: 'SELECT',
  users_update_admin: 'UPDATE',
  users_update_own: 'UPDATE',
};

const KYC_POLICIES: Record<string, string> = {
  kyc_insert_own: 'INSERT',
  kyc_select_own: 'SELECT',
  kyc_select_staff: 'SELECT',
  kyc_update_own: 'UPDATE',
  kyc_update_staff: 'UPDATE',
};

const DRIVER_A = '11111111-1111-4111-8111-111111111111';
const DRIVER_B = '22222222-2222-4222-8222-222222222222';
const DRIVER_C = '33333333-3333-4333-8333-333333333333';
const DRIVER_D = '44444444-4444-4444-8444-444444444444';
const STAFF = '55555555-5555-4555-8555-555555555555';
const SUPER = '66666666-6666-4666-8666-666666666666';
const GHOST = '99999999-9999-4999-8999-999999999999';

let db: PGlite;
let migration02: string;
let appliedMigrations: string[] = [];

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
  return queryRows<{ policyname: string; cmd: string; permissive: string }>(
    db,
    `SELECT policyname, cmd, permissive
       FROM pg_policies
      WHERE schemaname = 'public' AND tablename = $1
      ORDER BY policyname`,
    [table],
  );
}

async function policyCount(): Promise<number> {
  const rows = await queryRows<{ count: string }>(
    db,
    "SELECT count(*)::text AS count FROM pg_policies WHERE schemaname = 'public'",
  );
  return Number(rows[0]?.count ?? '-1');
}

async function enumLabels(typeName: string): Promise<string[]> {
  const rows = await queryRows<{ enumlabel: string }>(
    db,
    `SELECT e.enumlabel
       FROM pg_enum e
       JOIN pg_type t ON t.oid = e.enumtypid
      WHERE t.typname = $1
      ORDER BY e.enumsortorder`,
    [typeName],
  );
  return rows.map((row) => row.enumlabel);
}

/** Collects every quoted literal inside capture group 1 of each match. */
function quotedLabels(sql: string, pattern: RegExp): string[] {
  return [...sql.matchAll(pattern)].flatMap(
    (match) => (match[1] ?? '').match(/'([a-z_]+)'/g)?.map((quoted) => quoted.slice(1, -1)) ?? [],
  );
}

async function insertAuthUser(id: string, email: string | null = null): Promise<void> {
  await db.query('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [id, email]);
}

async function insertUser(
  id: string,
  phone: string,
  role = 'driver',
  roleStatus = 'active',
  preferredLang = 'fa',
): Promise<void> {
  await insertAuthUser(id, `${phone}@tld.test`);
  await db.query(
    `INSERT INTO public.users (id, phone, role, role_status, preferred_lang)
     VALUES ($1, $2, $3, $4, $5)`,
    [id, phone, role, roleStatus, preferredLang],
  );
}

async function insertKyc(userId: string, kycStatus: string): Promise<void> {
  await db.query('INSERT INTO public.kyc_records (user_id, kyc_status) VALUES ($1, $2)', [
    userId,
    kycStatus,
  ]);
}

/**
 * Opens one transaction and always rolls it back. A test that needs both the
 * owner context and a per-user context in the same transaction (H6, H16) opens
 * it here instead of calling asUser twice, because asUser opens its own.
 */
async function inTransaction<T>(fn: () => Promise<T>): Promise<T> {
  await db.exec('BEGIN');
  try {
    return await fn();
  } finally {
    await db.exec('ROLLBACK');
  }
}

/**
 * Runs fn with app.current_user_id set transaction-local and the session role
 * switched to the non-owner test role. Must be called inside a transaction.
 *
 * set_config(..., true) is transaction-local, so ROLLBACK clears the GUC: no
 * test can leak a current user into the next one. SET LOCAL ROLE reverts on the
 * same ROLLBACK, and because tld_test_user owns nothing, RLS applies to it.
 */
async function actAs<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  await db.query("SELECT set_config('app.current_user_id', $1, true)", [userId]);
  await db.exec(`SET LOCAL ROLE ${TEST_ROLE}`);
  return fn();
}

/** Runs fn as userId in its own transaction, then always rolls back. */
async function asUser<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  return inTransaction(() => actAs(userId, fn));
}

/**
 * Undoes the failed statement after a deliberate high-privilege raise so the
 * rest of the case can run in the same transaction. A raised statement aborts
 * the whole transaction, and every later statement fails with 25P02 until it is
 * rolled back to a savepoint.
 */
async function rollbackToSavepoint(name: string): Promise<void> {
  await db.exec(`ROLLBACK TO SAVEPOINT ${name}`);
}

/**
 * Asserts the operation was refused with insufficient_privilege. The message
 * may come from an RLS policy ("new row violates row-level security policy")
 * or from one of the guard triggers ("role may be changed only by ...").
 */
async function assertPrivilegeError(
  operation: () => Promise<unknown>,
  label: string,
): Promise<void> {
  await assert.rejects(operation, (error: unknown) => {
    const pgError = error as { code?: string; message?: string };
    assert.equal(pgError.code, '42501', `${label}: expected insufficient_privilege`);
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

before(async () => {
  db = await createDatabase();

  // 1. Supabase runtime stub, 2./3. migrations in timestamp order.
  await applySqlFixture(db, 'auth-stub.sql');

  const migrations = listMigrations();
  assert.ok(
    migrations.length >= 2,
    'this suite expects Migration #1 and Migration #2 to be the first two migrations',
  );
  assert.equal(migrations[0], MIGRATION_01);
  migration02 = migrations[1] as string;
  assert.match(migration02, /^\d{14}_identity_roles_kyc\.sql$/);

  const first = await applyMigrations(db, { only: [MIGRATION_01] });
  const second = await applyMigrations(db, { only: [migration02] });
  appliedMigrations = [...first, ...second];

  // The migration grants EXECUTE to authenticated; the RLS behaviour tests run
  // as a different non-owner role, so it needs the same grants and table access.
  await db.exec(`
    GRANT USAGE ON SCHEMA public TO ${TEST_ROLE};
    GRANT SELECT, INSERT, UPDATE ON public.users, public.kyc_records TO ${TEST_ROLE};
    GRANT DELETE ON public.users TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_current_user_role() TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_current_user_role_status() TO ${TEST_ROLE};
  `);

  const version = await queryRows<{ server_version: string }>(db, 'SHOW server_version');
  console.log(
    `# engine: local in-process PGlite/WASM (PostgreSQL ${version[0]?.server_version ?? 'unknown'}), no Supabase instance contacted`,
  );

  await insertUser(DRIVER_A, '09120000001');
  await insertUser(DRIVER_B, '09120000002');
  await insertUser(DRIVER_C, '09120000003');
  await insertUser(DRIVER_D, '09120000004');
  await insertUser(STAFF, '09120000005', 'ops_admin');
  await insertUser(SUPER, '09120000006', 'super_admin');
  await insertKyc(DRIVER_A, 'pending');
  await insertKyc(DRIVER_B, 'under_review');
  await insertKyc(STAFF, 'under_review');
});

after(async () => {
  await db.close();
});

// ---------------------------------------------------------------------------
// Group A: migrations apply
// ---------------------------------------------------------------------------

test('A1: Migration #1 applies on top of the auth stub', () => {
  assert.equal(appliedMigrations[0], MIGRATION_01);
});

test('A2: Migration #2 applies without error', () => {
  assert.equal(appliedMigrations[1], migration02);
  assert.equal(appliedMigrations.length, 2);
});

test('A3: Migration #2 re-applies without error and without duplicate objects', async () => {
  const policiesBefore = await policyCount();
  assert.equal(policiesBefore, 10, 'both tables carry five policies after the first application');

  await applyMigrations(db, { only: [migration02] });

  assert.equal(await policyCount(), policiesBefore, 're-application must not duplicate policies');

  const triggers = await queryRows<{ tgname: string }>(
    db,
    `SELECT tgname FROM pg_trigger
      WHERE tgrelid IN ('public.users'::regclass, 'public.kyc_records'::regclass)
        AND NOT tgisinternal
      ORDER BY tgname`,
  );
  assert.deepEqual(
    triggers.map((row) => row.tgname).sort(),
    [
      'kyc_records_updated_at',
      'tld_kyc_guard_review',
      'tld_users_guard_privileged_columns',
      'users_updated_at',
    ],
  );

  const tables = await queryRows<{ count: string }>(
    db,
    "SELECT count(*)::text AS count FROM pg_tables WHERE schemaname = 'public'",
  );
  assert.equal(tables[0]?.count, '2');
});

// ---------------------------------------------------------------------------
// Group B: schema shape
// ---------------------------------------------------------------------------

test('B1: both tables exist in public', async () => {
  const rows = await queryRows<{ tablename: string }>(
    db,
    "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename",
  );
  assert.deepEqual(
    rows.map((row) => row.tablename),
    ['kyc_records', 'users'],
  );
});

test('B2: users columns and enum types', async () => {
  const columns = await columnsOf('users');
  assert.deepEqual(
    columns.map((column) => column.column_name),
    ['id', 'role', 'role_status', 'preferred_lang', 'phone', 'created_at', 'updated_at'],
  );

  const byName = new Map(columns.map((column) => [column.column_name, column]));
  assert.equal(byName.get('id')?.udt_name, 'uuid');
  assert.equal(byName.get('role')?.udt_name, 'user_role');
  assert.equal(byName.get('role')?.data_type, 'USER-DEFINED');
  assert.equal(byName.get('role_status')?.udt_name, 'user_role_status');
  assert.equal(byName.get('preferred_lang')?.udt_name, 'language');
  assert.equal(byName.get('phone')?.data_type, 'text');
  assert.equal(byName.get('created_at')?.udt_name, 'timestamptz');
  assert.equal(byName.get('updated_at')?.udt_name, 'timestamptz');
  assert.equal(byName.get('phone')?.is_nullable, 'NO');
  assert.equal(byName.get('role')?.is_nullable, 'NO');
});

test('B3: kyc_records columns and types', async () => {
  const columns = await columnsOf('kyc_records');
  assert.deepEqual(
    columns.map((column) => column.column_name),
    [
      'id',
      'user_id',
      'kyc_status',
      'national_id',
      'full_name',
      'birth_date',
      'legal_id',
      'company_name',
      'submitted_at',
      'reviewed_at',
      'reviewed_by',
      'rejection_note',
      'created_at',
      'updated_at',
    ],
  );

  const byName = new Map(columns.map((column) => [column.column_name, column]));
  assert.equal(byName.get('id')?.udt_name, 'uuid');
  assert.equal(byName.get('user_id')?.udt_name, 'uuid');
  assert.equal(byName.get('kyc_status')?.udt_name, 'kyc_status');
  assert.equal(byName.get('national_id')?.udt_name, 'citext');
  assert.equal(byName.get('legal_id')?.udt_name, 'citext');
  assert.equal(byName.get('full_name')?.data_type, 'text');
  assert.equal(byName.get('company_name')?.data_type, 'text');
  assert.equal(byName.get('birth_date')?.udt_name, 'date');
  assert.equal(byName.get('submitted_at')?.udt_name, 'timestamptz');
  assert.equal(byName.get('reviewed_at')?.udt_name, 'timestamptz');
  assert.equal(byName.get('reviewed_by')?.udt_name, 'uuid');
  assert.equal(byName.get('rejection_note')?.data_type, 'text');
  assert.equal(byName.get('user_id')?.is_nullable, 'NO');
  assert.equal(byName.get('kyc_status')?.is_nullable, 'NO');
});

test('B4: defaults come from the contracts enum labels', async () => {
  const users = new Map((await columnsOf('users')).map((column) => [column.column_name, column]));
  assert.match(users.get('role_status')?.column_default ?? '', /^'active'::user_role_status$/);
  assert.match(users.get('preferred_lang')?.column_default ?? '', /^'fa'::language$/);
  assert.match(users.get('created_at')?.column_default ?? '', /now\(\)/);

  const kyc = new Map((await columnsOf('kyc_records')).map((column) => [column.column_name, column]));
  assert.match(kyc.get('kyc_status')?.column_default ?? '', /^'pending'::kyc_status$/);
  assert.equal(kyc.get('submitted_at')?.column_default, null);
  assert.equal(kyc.get('reviewed_at')?.column_default, null);
  assert.equal(kyc.get('reviewed_by')?.column_default, null);
});

test('B5: unique constraints on users.phone and kyc_records.user_id', async () => {
  const unique = async (table: string) =>
    queryRows<{ attname: string }>(
      db,
      `SELECT a.attname
         FROM pg_constraint c
         JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
        WHERE c.conrelid = $1::regclass AND c.contype = 'u'
        ORDER BY a.attname`,
      [`public.${table}`],
    );

  assert.deepEqual((await unique('users')).map((row) => row.attname), ['phone']);
  assert.deepEqual((await unique('kyc_records')).map((row) => row.attname), ['user_id']);
});

test('B6: foreign keys and their delete rules', async () => {
  const fks = async (table: string) =>
    queryRows<{ conname: string; ref: string; confdeltype: string }>(
      db,
      `SELECT c.conname,
              n.nspname || '.' || rel.relname AS ref,
              c.confdeltype
         FROM pg_constraint c
         JOIN pg_class rel ON rel.oid = c.confrelid
         JOIN pg_namespace n ON n.oid = rel.relnamespace
        WHERE c.conrelid = $1::regclass AND c.contype = 'f'
        ORDER BY c.conname`,
      [`public.${table}`],
    );

  assert.deepEqual(await fks('users'), [
    { conname: 'users_id_fkey', ref: 'auth.users', confdeltype: 'c' },
  ]);
  assert.deepEqual(await fks('kyc_records'), [
    { conname: 'kyc_records_reviewed_by_fkey', ref: 'public.users', confdeltype: 'a' },
    { conname: 'kyc_records_user_id_fkey', ref: 'public.users', confdeltype: 'c' },
  ]);
});

test('B7: check constraints on both tables', async () => {
  const checks = async (table: string) =>
    queryRows<{ conname: string }>(
      db,
      `SELECT conname FROM pg_constraint
        WHERE conrelid = $1::regclass AND contype = 'c'
        ORDER BY conname`,
      [`public.${table}`],
    );

  assert.deepEqual((await checks('users')).map((row) => row.conname), ['users_phone_format']);
  assert.deepEqual(
    (await checks('kyc_records')).map((row) => row.conname),
    [
      'kyc_individual_fields',
      'kyc_legal_fields',
      'kyc_legal_id_length',
      'kyc_national_id_length',
      'kyc_not_both_id_types',
    ],
  );
});

test('B8: updated_at triggers exist on both tables', async () => {
  const triggers = await queryRows<{ tgname: string; tgtype: number }>(
    db,
    `SELECT tgname, tgtype FROM pg_trigger
      WHERE tgrelid IN ('public.users'::regclass, 'public.kyc_records'::regclass)
        AND NOT tgisinternal
      ORDER BY tgname`,
  );
  assert.deepEqual(
    triggers.map((row) => row.tgname).sort(),
    [
      'kyc_records_updated_at',
      'tld_kyc_guard_review',
      'tld_users_guard_privileged_columns',
      'users_updated_at',
    ],
  );
  for (const trigger of triggers) {
    // BEFORE (2) + ROW (1) + UPDATE (16)
    assert.equal(trigger.tgtype & 0b10011, 0b10011);
  }
});

test('B9: kyc_records.national_id and legal_id are citext', async () => {
  const columns = new Map(
    (await columnsOf('kyc_records')).map((column) => [column.column_name, column]),
  );
  assert.equal(columns.get('national_id')?.udt_name, 'citext');
  assert.equal(columns.get('legal_id')?.udt_name, 'citext');
});

// ---------------------------------------------------------------------------
// Group C: constraints reject bad rows and accept good ones
// ---------------------------------------------------------------------------

test('C1: users.phone rejects a 10-digit number', async () => {
  await insertAuthUser('66666666-6666-4666-8666-666666666601');
  await assert.rejects(
    db.query(
      "INSERT INTO public.users (id, phone, role) VALUES ('66666666-6666-4666-8666-666666666601', '0912345678', 'driver')",
    ),
    (error: unknown) => (error as { code?: string }).code === '23514',
  );
});

test('C2: users.phone accepts an 11-digit 09 number', async () => {
  await insertAuthUser('66666666-6666-4666-8666-666666666602');
  await db.query(
    "INSERT INTO public.users (id, phone, role) VALUES ('66666666-6666-4666-8666-666666666602', '09123456789', 'driver')",
  );
  const rows = await queryRows<{ phone: string }>(
    db,
    "SELECT phone FROM public.users WHERE id = '66666666-6666-4666-8666-666666666602'",
  );
  assert.equal(rows[0]?.phone, '09123456789');
});

test('C3: kyc national_id with 9 characters is rejected', async () => {
  await insertUser('77777777-7777-4777-8777-777777777701', '09120000101');
  await assert.rejects(
    db.query(
      "INSERT INTO public.kyc_records (user_id, national_id, full_name) VALUES ('77777777-7777-4777-8777-777777777701', '001234567', 'Ali')",
    ),
    (error: unknown) => (error as { code?: string }).code === '23514',
  );
});

test('C4: kyc national_id with 10 characters is accepted', async () => {
  await insertUser('77777777-7777-4777-8777-777777777702', '09120000102');
  await db.query(
    "INSERT INTO public.kyc_records (user_id, national_id, full_name) VALUES ('77777777-7777-4777-8777-777777777702', '0012345678', 'Ali')",
  );
  const rows = await queryRows<{ national_id: string }>(
    db,
    "SELECT national_id::text AS national_id FROM public.kyc_records WHERE user_id = '77777777-7777-4777-8777-777777777702'",
  );
  assert.equal(rows[0]?.national_id, '0012345678');
});

test('C5: kyc legal_id with 10 characters is rejected', async () => {
  await insertUser('77777777-7777-4777-8777-777777777703', '09120000103');
  await assert.rejects(
    db.query(
      "INSERT INTO public.kyc_records (user_id, legal_id, company_name) VALUES ('77777777-7777-4777-8777-777777777703', '0012345678', 'TLD Co')",
    ),
    (error: unknown) => (error as { code?: string }).code === '23514',
  );
});

test('C6: kyc legal_id with 11 characters is accepted', async () => {
  await insertUser('77777777-7777-4777-8777-777777777704', '09120000104');
  await db.query(
    "INSERT INTO public.kyc_records (user_id, legal_id, company_name) VALUES ('77777777-7777-4777-8777-777777777704', '00123456789', 'TLD Co')",
  );
  const rows = await queryRows<{ legal_id: string }>(
    db,
    "SELECT legal_id::text AS legal_id FROM public.kyc_records WHERE user_id = '77777777-7777-4777-8777-777777777704'",
  );
  assert.equal(rows[0]?.legal_id, '00123456789');
});

test('C7: kyc rejects holding both national_id and legal_id', async () => {
  await insertUser('77777777-7777-4777-8777-777777777705', '09120000105');
  await assert.rejects(
    db.query(
      "INSERT INTO public.kyc_records (user_id, national_id, full_name, legal_id, company_name) VALUES ('77777777-7777-4777-8777-777777777705', '0012345678', 'Ali', '00123456789', 'TLD Co')",
    ),
    (error: unknown) => (error as { code?: string }).code === '23514',
  );
});

test('C8: kyc national_id without full_name is rejected', async () => {
  await insertUser('77777777-7777-4777-8777-777777777706', '09120000106');
  await assert.rejects(
    db.query(
      "INSERT INTO public.kyc_records (user_id, national_id) VALUES ('77777777-7777-4777-8777-777777777706', '0012345678')",
    ),
    (error: unknown) => (error as { code?: string }).code === '23514',
  );
});

test('C9: kyc legal_id without company_name is rejected', async () => {
  await insertUser('77777777-7777-4777-8777-777777777707', '09120000107');
  await assert.rejects(
    db.query(
      "INSERT INTO public.kyc_records (user_id, legal_id) VALUES ('77777777-7777-4777-8777-777777777707', '00123456789')",
    ),
    (error: unknown) => (error as { code?: string }).code === '23514',
  );
});

test('C10: users.role rejects a label outside the contracts enum', async () => {
  await insertAuthUser('66666666-6666-4666-8666-666666666603');
  await assert.rejects(
    db.query(
      "INSERT INTO public.users (id, phone, role) VALUES ('66666666-6666-4666-8666-666666666603', '09123456780', 'admin')",
    ),
    (error: unknown) => (error as { code?: string }).code === '22P02',
  );
});

test('C11: a duplicate phone is rejected', async () => {
  await insertAuthUser('77777777-7777-4777-8777-777777777708');
  await assert.rejects(
    db.query(
      "INSERT INTO public.users (id, phone, role) VALUES ('77777777-7777-4777-8777-777777777708', '09120000001', 'driver')",
    ),
    (error: unknown) => (error as { code?: string }).code === '23505',
  );
});

test('C12: a second kyc record for the same user is rejected', async () => {
  await assert.rejects(
    db.query('INSERT INTO public.kyc_records (user_id) VALUES ($1)', [DRIVER_A]),
    (error: unknown) => (error as { code?: string }).code === '23505',
  );
});

test('C13: a users row without an auth.users row is rejected', async () => {
  await assert.rejects(
    db.query(
      "INSERT INTO public.users (id, phone, role) VALUES ('88888888-8888-4888-8888-888888888801', '09120000301', 'driver')",
    ),
    (error: unknown) => (error as { code?: string }).code === '23503',
  );
});

// ---------------------------------------------------------------------------
// Group D: triggers and defaults
// ---------------------------------------------------------------------------

test('D1: inserting a users row sets recent created_at and updated_at', async () => {
  const id = '12121212-1212-4212-8212-121212121201';
  await insertAuthUser(id, 'd1@tld.test');
  await db.query("INSERT INTO public.users (id, phone, role) VALUES ($1, '09120000401', 'driver')", [
    id,
  ]);

  const rows = await queryRows<{
    role_status: string;
    preferred_lang: string;
    created_at: string;
    updated_at: string;
    fresh: boolean;
  }>(
    db,
    `SELECT role_status::text AS role_status,
            preferred_lang::text AS preferred_lang,
            created_at::text AS created_at,
            updated_at::text AS updated_at,
            (now() - created_at) < interval '120 seconds' AS fresh
       FROM public.users WHERE id = $1`,
    [id],
  );
  const row = rows[0];
  assert.ok(row);
  assert.equal(row.role_status, 'active');
  assert.equal(row.preferred_lang, 'fa');
  assert.equal(row.fresh, true, 'created_at must be a recent timestamp');
  assert.equal(row.created_at, row.updated_at, 'both timestamps default to now()');
});

test('D2: updating a users row changes updated_at and not created_at', async () => {
  const id = '12121212-1212-4212-8212-121212121202';
  await insertAuthUser(id, 'd2@tld.test');
  await db.query("INSERT INTO public.users (id, phone, role) VALUES ($1, '09120000402', 'driver')", [
    id,
  ]);
  const before = await queryRows<{ created_at: string }>(
    db,
    'SELECT created_at::text AS created_at FROM public.users WHERE id = $1',
    [id],
  );

  await db.query('SELECT pg_sleep(0.01)');
  await db.query("UPDATE public.users SET phone = '09120000403' WHERE id = $1", [id]);

  const after = await queryRows<{ created_at: string; updated_at: string }>(
    db,
    'SELECT created_at::text AS created_at, updated_at::text AS updated_at FROM public.users WHERE id = $1',
    [id],
  );
  assert.equal(after[0]?.created_at, before[0]?.created_at, 'created_at must not move');
  assert.ok(
    (after[0]?.updated_at ?? '') > (after[0]?.created_at ?? ''),
    'updated_at must advance past created_at',
  );
});

test('D3: inserting a kyc row applies the defaults and sets both timestamps', async () => {
  const id = '12121212-1212-4212-8212-121212121203';
  await insertUser(id, '09120000404');
  await db.query('INSERT INTO public.kyc_records (user_id) VALUES ($1)', [id]);

  const rows = await queryRows<{
    kyc_status: string;
    submitted_at: string | null;
    reviewed_at: string | null;
    reviewed_by: string | null;
    rejection_note: string | null;
    fresh: boolean;
    same: boolean;
  }>(
    db,
    `SELECT kyc_status::text AS kyc_status,
            submitted_at::text AS submitted_at,
            reviewed_at::text AS reviewed_at,
            reviewed_by::text AS reviewed_by,
            rejection_note,
            (now() - created_at) < interval '120 seconds' AS fresh,
            created_at = updated_at AS same
       FROM public.kyc_records WHERE user_id = $1`,
    [id],
  );
  assert.deepEqual(rows[0], {
    kyc_status: 'pending',
    submitted_at: null,
    reviewed_at: null,
    reviewed_by: null,
    rejection_note: null,
    fresh: true,
    same: true,
  });
});

test('D4: updating a kyc row changes updated_at and not created_at', async () => {
  const id = '12121212-1212-4212-8212-121212121204';
  await insertUser(id, '09120000405');
  await db.query('INSERT INTO public.kyc_records (user_id) VALUES ($1)', [id]);
  const before = await queryRows<{ created_at: string }>(
    db,
    'SELECT created_at::text AS created_at FROM public.kyc_records WHERE user_id = $1',
    [id],
  );

  await db.query('SELECT pg_sleep(0.01)');
  await db.query("UPDATE public.kyc_records SET rejection_note = 'resubmit' WHERE user_id = $1", [
    id,
  ]);

  const after = await queryRows<{ created_at: string; updated_at: string }>(
    db,
    'SELECT created_at::text AS created_at, updated_at::text AS updated_at FROM public.kyc_records WHERE user_id = $1',
    [id],
  );
  assert.equal(after[0]?.created_at, before[0]?.created_at, 'created_at must not move');
  assert.ok(
    (after[0]?.updated_at ?? '') > (after[0]?.created_at ?? ''),
    'updated_at must advance past created_at',
  );
});

// ---------------------------------------------------------------------------
// Group E: role helpers
// ---------------------------------------------------------------------------

test('E1: both role helpers exist, are SECURITY DEFINER, STABLE and pin search_path', async () => {
  const rows = await queryRows<{
    proname: string;
    prosecdef: boolean;
    provolatile: string;
    lanname: string;
    returns: string;
    config: string[] | null;
  }>(
    db,
    `SELECT p.proname,
            p.prosecdef,
            p.provolatile,
            l.lanname,
            p.prorettype::regtype::text AS returns,
            p.proconfig AS config
       FROM pg_proc p
       JOIN pg_language l ON l.oid = p.prolang
      WHERE p.pronamespace = 'public'::regnamespace
        AND p.proname IN ('tld_current_user_role', 'tld_current_user_role_status')
      ORDER BY p.proname`,
  );

  assert.deepEqual(
    rows.map((row) => ({
      proname: row.proname,
      prosecdef: row.prosecdef,
      provolatile: row.provolatile,
      lanname: row.lanname,
      returns: row.returns,
    })),
    [
      {
        proname: 'tld_current_user_role',
        prosecdef: true,
        provolatile: 's',
        lanname: 'sql',
        returns: 'user_role',
      },
      {
        proname: 'tld_current_user_role_status',
        prosecdef: true,
        provolatile: 's',
        lanname: 'sql',
        returns: 'user_role_status',
      },
    ],
  );

  for (const row of rows) {
    assert.deepEqual(row.config, ['search_path=public'], `${row.proname} must pin search_path`);
  }
});

test('E2: both helpers return NULL when no current user is set', async () => {
  await db.exec('BEGIN');
  try {
    const rows = await queryRows<{ guc: string | null; role: string | null; status: string | null }>(
      db,
      `SELECT current_setting('app.current_user_id', true) AS guc,
              public.tld_current_user_role()::text AS role,
              public.tld_current_user_role_status()::text AS status`,
    );
    assert.deepEqual(rows[0], { guc: null, role: null, status: null });
  } finally {
    await db.exec('ROLLBACK');
  }
});

test('E3: helpers return the caller role and status', async () => {
  const row = await asUser(DRIVER_A, async () => {
    const rows = await queryRows<{ role: string | null; status: string | null }>(
      db,
      `SELECT public.tld_current_user_role()::text AS role,
              public.tld_current_user_role_status()::text AS status`,
    );
    return rows[0];
  });
  assert.deepEqual(row, { role: 'driver', status: 'active' });
});

test('E4: helpers return NULL for an authenticated id with no users row', async () => {
  const row = await asUser(GHOST, async () => {
    const rows = await queryRows<{ role: string | null; status: string | null }>(
      db,
      `SELECT public.tld_current_user_role()::text AS role,
              public.tld_current_user_role_status()::text AS status`,
    );
    return rows[0];
  });
  assert.deepEqual(row, { role: null, status: null });
});

test('E5: EXECUTE is revoked from PUBLIC and granted to authenticated', async () => {
  for (const signature of [
    'public.tld_current_user_role()',
    'public.tld_current_user_role_status()',
  ]) {
    const rows = await queryRows<{ acl: string }>(
      db,
      `SELECT proacl::text AS acl FROM pg_proc WHERE oid = $1::regprocedure`,
      [signature],
    );
    const acl = rows[0]?.acl ?? '';
    const entries = acl.replace(/^\{/, '').replace(/\}$/, '').split(',');
    assert.ok(!entries.some((entry) => entry.startsWith('=')), `${signature} must not grant PUBLIC`);
    assert.ok(
      entries.some((entry) => entry.startsWith('authenticated=')),
      `${signature} must grant authenticated`,
    );
  }
});

// ---------------------------------------------------------------------------
// Group F: RLS structure
// ---------------------------------------------------------------------------

test('F1: RLS is enabled on public.users', async () => {
  const rows = await queryRows<{ relrowsecurity: boolean }>(
    db,
    "SELECT relrowsecurity FROM pg_class WHERE oid = 'public.users'::regclass",
  );
  assert.equal(rows[0]?.relrowsecurity, true);
});

test('F2: RLS is enabled on public.kyc_records', async () => {
  const rows = await queryRows<{ relrowsecurity: boolean }>(
    db,
    "SELECT relrowsecurity FROM pg_class WHERE oid = 'public.kyc_records'::regclass",
  );
  assert.equal(rows[0]?.relrowsecurity, true);
});

test('F3: users carries the five expected policies with the right commands', async () => {
  const rows = await policyRows('users');
  assert.deepEqual(
    rows.map((row) => row.policyname),
    Object.keys(USERS_POLICIES).sort(),
  );
  for (const row of rows) {
    assert.equal(row.cmd, USERS_POLICIES[row.policyname], row.policyname);
    assert.equal(row.permissive, 'PERMISSIVE', row.policyname);
  }
});

test('F4: kyc_records carries the five expected policies with the right commands', async () => {
  const rows = await policyRows('kyc_records');
  assert.deepEqual(
    rows.map((row) => row.policyname),
    Object.keys(KYC_POLICIES).sort(),
  );
  for (const row of rows) {
    assert.equal(row.cmd, KYC_POLICIES[row.policyname], row.policyname);
    assert.equal(row.permissive, 'PERMISSIVE', row.policyname);
  }
});

test('F5: no policy expression selects from users or kyc_records directly', async () => {
  const rows = await queryRows<{
    policyname: string;
    qual: string | null;
    with_check: string | null;
  }>(
    db,
    `SELECT policyname, qual, with_check FROM pg_policies WHERE schemaname = 'public'`,
  );
  for (const row of rows) {
    const expression = `${row.qual ?? ''} ${row.with_check ?? ''}`;
    assert.doesNotMatch(
      expression,
      /from\s+(public\.)?(users|kyc_records)/i,
      `${row.policyname} must use the SECURITY DEFINER helpers, not a subquery`,
    );
  }
});

// ---------------------------------------------------------------------------
// Group G: every enum literal in the migration exists in the enum types
// ---------------------------------------------------------------------------

test('G1: every user_role label used by Migration #2 exists in user_role and contracts', async () => {
  const sql = readMigration(migration02);
  const labels = new Set([
    ...quotedLabels(sql, /tld_current_user_role\(\)\s+IN\s*\(([^)]*)\)/g),
    ...quotedLabels(sql, /tld_current_user_role\(\)\s*=\s*'([a-z_]+)'/g),
  ]);

  assert.ok(labels.size >= 4, 'Migration #2 must reference the staff roles');
  const postgres = new Set(await enumLabels('user_role'));
  const contracts = new Set(Object.values(UserRole) as string[]);
  for (const label of labels) {
    assert.ok(postgres.has(label), `${label} must exist in the PostgreSQL user_role type`);
    assert.ok(contracts.has(label), `${label} must exist in contracts UserRole`);
  }
});

test('G2: every kyc_status literal in Migration #2 exists in kyc_status and contracts', async () => {
  const sql = readMigration(migration02);
  const labels = new Set([
    ...quotedLabels(sql, /kyc_status\s+IN\s*\(([^)]*)\)/g),
    ...quotedLabels(sql, /kyc_status\s+public\.kyc_status\s+NOT NULL\s+DEFAULT\s+'([a-z_]+)'/g),
  ]);

  assert.ok(labels.size >= 3, 'Migration #2 must reference the resubmittable statuses');
  const postgres = new Set(await enumLabels('kyc_status'));
  const contracts = new Set(Object.values(KycStatus) as string[]);
  for (const label of labels) {
    assert.ok(postgres.has(label), `${label} must exist in the PostgreSQL kyc_status type`);
    assert.ok(contracts.has(label), `${label} must exist in contracts KycStatus`);
  }
});

test('G3: the users defaults are labels of the contracts role_status and language enums', async () => {
  const sql = readMigration(migration02);

  const roleStatus = /role_status\s+public\.user_role_status\s+NOT NULL\s+DEFAULT\s+'([a-z_]+)'/.exec(
    sql,
  )?.[1];
  assert.ok(roleStatus, 'users.role_status must declare a default');
  assert.ok((await enumLabels('user_role_status')).includes(roleStatus));
  assert.ok((Object.values(UserRoleStatus) as string[]).includes(roleStatus));

  const language = /preferred_lang\s+public\.language\s+NOT NULL\s+DEFAULT\s+'([a-z_]+)'/.exec(
    sql,
  )?.[1];
  assert.ok(language, 'users.preferred_lang must declare a default');
  assert.ok((await enumLabels('language')).includes(language));
  assert.ok((Object.values(Language) as string[]).includes(language));
});

// ---------------------------------------------------------------------------
// Group H: RLS behaviour as a non-owner role
// ---------------------------------------------------------------------------

test('H0: group H runs as a non-owner role with a stub auth.uid()', async () => {
  console.log('# Group H: PGlite/WASM approximation with stub auth; not Supabase JWT RLS');
  const rows = await queryRows<{ rolsuper: boolean; rolbypassrls: boolean }>(
    db,
    'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = $1',
    [TEST_ROLE],
  );
  assert.deepEqual(rows[0], { rolsuper: false, rolbypassrls: false });
});

// Pinned fixture mapping for Group H:
//   user_a = DRIVER_A (driver, kyc pending)
//   user_b = STAFF    (ops_admin, kyc under_review)
//   user_c = SUPER    (super_admin, no kyc row)
//   user_d = DRIVER_C (driver, no kyc row)

test('H1: a user sees own users row and cannot see another user', async () => {
  const seen = await asUser(DRIVER_A, async () => {
    const own = await queryRows<{ id: string }>(
      db,
      'SELECT id FROM public.users WHERE id = $1',
      [DRIVER_A],
    );
    const other = await queryRows<{ id: string }>(
      db,
      'SELECT id FROM public.users WHERE id = $1',
      [STAFF],
    );
    return { own: own.length, other: other.length };
  });
  assert.deepEqual(seen, { own: 1, other: 0 });
});

test('H2: a user can update own preferred_lang', async () => {
  const changed = await asUser(DRIVER_A, async () => {
    const result = await db.query<{ preferred_lang: string }>(
      "UPDATE public.users SET preferred_lang = 'en' WHERE id = $1 RETURNING preferred_lang::text AS preferred_lang",
      [DRIVER_A],
    );
    return { affected: result.affectedRows, lang: result.rows[0]?.preferred_lang };
  });
  assert.deepEqual(changed, { affected: 1, lang: 'en' });
});

test('H3: a user cannot promote own role to super_admin', async () => {
  await assertPrivilegeError(
    () =>
      asUser(DRIVER_A, async () => {
        await db.query("UPDATE public.users SET role = 'super_admin' WHERE id = $1", [DRIVER_A]);
      }),
    'H3',
  );
});

test('H4: a user cannot change own role_status to suspended', async () => {
  await assertPrivilegeError(
    () =>
      asUser(DRIVER_A, async () => {
        await db.query("UPDATE public.users SET role_status = 'suspended' WHERE id = $1", [
          DRIVER_A,
        ]);
      }),
    'H4',
  );
});

test('H5: a user can insert own kyc row and cannot insert one for another user', async () => {
  const own = await asUser(DRIVER_C, async () =>
    db.query(
      `INSERT INTO public.kyc_records (user_id, national_id, full_name)
       VALUES ($1, '0012345678', 'Driver C')`,
      [DRIVER_C],
    ),
  );
  assert.equal(own.affectedRows, 1);

  await expectRlsDenied(
    () =>
      asUser(DRIVER_C, async () => {
        await db.query(
          `INSERT INTO public.kyc_records (user_id, national_id, full_name)
           VALUES ($1, '0012345678', 'Super Admin')`,
          [SUPER],
        );
      }),
    'H5 (other user)',
  );
});

test('H6: a user whose kyc is under_review cannot update own kyc row', async () => {
  const result = await inTransaction(async () => {
    // Owner context first: the guard triggers skip when auth.uid() IS NULL.
    await db.query("UPDATE public.kyc_records SET kyc_status = 'under_review' WHERE user_id = $1", [
      DRIVER_A,
    ]);
    return actAs(DRIVER_A, () =>
      db.query("UPDATE public.kyc_records SET full_name = 'Changed' WHERE user_id = $1", [DRIVER_A]),
    );
  });
  assert.equal(result.affectedRows, 0, 'the under_review row must not be targetable');
});

test('H7: a user cannot forge the review fields on own kyc row', async () => {
  await expectRlsDenied(
    () =>
      asUser(DRIVER_A, async () => {
        await db.query('UPDATE public.kyc_records SET reviewed_by = $2 WHERE user_id = $1', [
          DRIVER_A,
          STAFF,
        ]);
      }),
    'H7 (reviewed_by)',
  );

  await expectRlsDenied(
    () =>
      asUser(DRIVER_A, async () => {
        await db.query('UPDATE public.kyc_records SET reviewed_at = now() WHERE user_id = $1', [
          DRIVER_A,
        ]);
      }),
    'H7 (reviewed_at)',
  );
});

test('H8: an ops_admin can read every users row and review a kyc record', async () => {
  const visible = await asUser(STAFF, async () =>
    queryRows<{ id: string }>(db, 'SELECT id FROM public.users'),
  );
  assert.ok(visible.length >= 2, 'staff must see more than the own users row');
  assert.ok(
    visible.some((row) => row.id === DRIVER_A),
    'staff must see user_a users row',
  );

  const reviewed = await asUser(STAFF, async () =>
    db.query<{ kyc_status: string }>(
      `UPDATE public.kyc_records
          SET kyc_status = 'pending'
        WHERE user_id = $1
        RETURNING kyc_status::text AS kyc_status`,
      [DRIVER_A],
    ),
  );
  assert.equal(reviewed.affectedRows, 1);
  assert.equal(reviewed.rows[0]?.kyc_status, 'pending');
});

test('H9: an ops_admin cannot promote own role to super_admin', async () => {
  await assertPrivilegeError(
    () =>
      asUser(STAFF, async () => {
        await db.query("UPDATE public.users SET role = 'super_admin' WHERE id = $1", [STAFF]);
      }),
    'H9',
  );
});

test('H10: an ops_admin cannot change another account role', async () => {
  await assertPrivilegeError(
    () =>
      asUser(STAFF, async () => {
        await db.query("UPDATE public.users SET role = 'ops_admin' WHERE id = $1", [DRIVER_A]);
      }),
    'H10',
  );
});

test('H11: an ops_admin cannot change own role_status', async () => {
  await assert.rejects(
    () =>
      asUser(STAFF, async () => {
        await db.query("UPDATE public.users SET role_status = 'suspended' WHERE id = $1", [STAFF]);
      }),
    (error: unknown) => {
      const pgError = error as { code?: string; message?: string };
      assert.equal(pgError.code, '42501', 'H11: expected insufficient_privilege');
      assert.match(
        pgError.message ?? '',
        /role_status may not be self-changed/,
        'H11: the guard must explain the refusal',
      );
      return true;
    },
  );
});

test('H12: an ops_admin may suspend a driver role_status', async () => {
  const changed = await asUser(STAFF, async () =>
    db.query("UPDATE public.users SET role_status = 'suspended' WHERE id = $1", [DRIVER_A]),
  );
  assert.equal(changed.affectedRows, 1);
});

test('H13: a super_admin may change another account role but not own role', async () => {
  await inTransaction(async () => {
    await actAs(SUPER, async () => {
      const promoted = await db.query("UPDATE public.users SET role = 'ops_admin' WHERE id = $1", [
        DRIVER_A,
      ]);
      assert.equal(promoted.affectedRows, 1);

      // Raising statement last: the case is one transaction and rolls back.
      await assertPrivilegeError(
        () =>
          db.query("UPDATE public.users SET role = 'ops_admin' WHERE id = $1", [SUPER]),
        'H13b',
      );
    });
  });
});

test('H14: a super_admin cannot delete own users row but can delete another', async () => {
  await inTransaction(async () => {
    await actAs(SUPER, async () => {
      const own = await db.query('DELETE FROM public.users WHERE id = $1', [SUPER]);
      assert.equal(own.affectedRows, 0, 'self-delete must be filtered by the policy');

      const other = await db.query('DELETE FROM public.users WHERE id = $1', [DRIVER_A]);
      assert.equal(other.affectedRows, 1);
    });
  });
});

test('H15: an ops_admin cannot update own kyc row', async () => {
  const result = await asUser(STAFF, async () =>
    db.query("UPDATE public.kyc_records SET full_name = 'Changed' WHERE user_id = $1", [STAFF]),
  );
  assert.equal(result.affectedRows, 0, 'staff must not target own kyc row');
});

test('H16: an ops_admin cannot approve without recorded reviewer identity', async () => {
  await inTransaction(() =>
    actAs(STAFF, async () => {
      await db.exec('SAVEPOINT h16a');
      await assertPrivilegeError(
        () =>
          db.query("UPDATE public.kyc_records SET kyc_status = 'approved' WHERE user_id = $1", [
            DRIVER_A,
          ]),
        'H16a',
      );
      await rollbackToSavepoint('h16a');

      const ok = await db.query(
        `UPDATE public.kyc_records
            SET kyc_status = 'approved', reviewed_by = $2, reviewed_at = now()
          WHERE user_id = $1`,
        [DRIVER_A, STAFF],
      );
      assert.equal(ok.affectedRows, 1);
    }),
  );
});

test('H17: a user cannot move own kyc row to another user', async () => {
  await assertPrivilegeError(
    () =>
      asUser(DRIVER_A, async () => {
        await db.query('UPDATE public.kyc_records SET user_id = $2 WHERE user_id = $1', [
          DRIVER_A,
          DRIVER_C,
        ]);
      }),
    'H17',
  );
});

test('H18: the owner context (auth.uid() null) may change a privileged column', async () => {
  const result = await inTransaction(() =>
    db.query("UPDATE public.users SET role = 'ops_admin' WHERE id = $1", [SUPER]),
  );
  assert.equal(result.affectedRows, 1);
});

// ---------------------------------------------------------------------------
// Group S: scope guard (no Phase 1-D objects leaked into this migration)
// ---------------------------------------------------------------------------

test('S1: no vehicle, load, trip, escrow or financial table exists', async () => {
  const rows = await queryRows<{ tablename: string }>(
    db,
    "SELECT tablename FROM pg_tables WHERE schemaname = 'public'",
  );
  for (const row of rows) {
    assert.doesNotMatch(
      row.tablename,
      /vehicle|trailer|load|offer|trip|escrow|ledger|dispute|wallet|payment/,
    );
  }
});

test('S2: public holds the three base helpers, the two role helpers and the two guard functions', async () => {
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
  const names = rows.map((row) => row.proname);
  assert.deepEqual(names, [
    'tld_current_user_role',
    'tld_current_user_role_status',
    'tld_is_canonical_bigint_text',
    'tld_is_within_bigint',
    'tld_kyc_guard_review',
    'tld_updated_at_touch',
    'tld_users_guard_privileged_columns',
  ]);
  assert.ok(names.includes('tld_users_guard_privileged_columns'), 'users guard function exists');
  assert.ok(names.includes('tld_kyc_guard_review'), 'kyc guard function exists');
});
