import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { PGlite } from '@electric-sql/pglite';
import { VehicleStatus, VehicleType } from '@tld/contracts';
import {
  applyMigrations,
  applySqlFixture,
  createDatabase,
  listMigrations,
  queryRows,
} from './helpers/pglite.js';

/**
 * Migration #4: fleet review columns and the tld_fleet_guard_review() trigger.
 *
 * PGlite/WASM approximation with stub auth; not Supabase JWT RLS. auth.uid()
 * reads app.current_user_id from helpers/auth-stub.sql, which is test-only and
 * never deployed.
 *
 * Ordering rule for every case that mixes identities:
 *   BEGIN -> owner-context seed -> SET LOCAL ROLE tld_test_user ->
 *   set_config('app.current_user_id', ..., true) -> assertions -> ROLLBACK
 * Seeds stay in owner context. RESET ROLE and clear app.current_user_id before
 * any owner-context seed or status change mid-transaction, then SET LOCAL ROLE
 * again. A raise aborts the transaction, so every expected error is followed by
 * ROLLBACK TO SAVEPOINT before another statement runs.
 */

const MIGRATION_01 = '20261205172551_core_extensions_enums_and_helpers.sql';
const MIGRATION_02 = '20261206080455_identity_roles_kyc.sql';
const MIGRATION_03 = '20261206094818_fleet_vehicles_trailers.sql';
const TEST_ROLE = 'tld_test_user';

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
const STAFF = '55555555-5555-4555-8555-555555555555';
const SUPER = '66666666-6666-4666-8666-666666666666';
const NOBODY = '77777777-7777-4777-8777-777777777777';

let db: PGlite;
let migration04: string;
let appliedMigrations: string[] = [];
let plateSeq = 0;

function nextPlate(): string {
  plateSeq += 1;
  return `RVW${String(plateSeq).padStart(6, '0')}`;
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

async function fleetPolicyCount(): Promise<number> {
  const rows = await queryRows<{ count: string }>(
    db,
    `SELECT count(*)::text AS count
       FROM pg_policies
      WHERE schemaname = 'public' AND tablename IN ('vehicles', 'trailers')`,
  );
  return Number(rows[0]?.count ?? '-1');
}

async function scalarNumber(sql: string, params: unknown[] = []): Promise<number> {
  const rows = await queryRows<{ n: string }>(db, sql, params);
  return Number(rows[0]?.n ?? '-1');
}

async function affected(sql: string, params: unknown[] = []): Promise<number> {
  const result = await db.query(sql, params);
  return result.affectedRows ?? 0;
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

async function inTransaction<T>(fn: () => Promise<T>): Promise<T> {
  await db.exec('BEGIN');
  try {
    return await fn();
  } finally {
    await db.exec('ROLLBACK');
  }
}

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

/** Service-role context: owner role, no current user at all. */
async function asServiceRole<T>(fn: () => Promise<T>): Promise<T> {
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

async function expectPrivilegeError(
  operation: () => Promise<unknown>,
  label: string,
  messagePattern?: RegExp,
): Promise<void> {
  await assert.rejects(operation, (error: unknown) => {
    const pgError = error as { code?: string; message?: string };
    assert.equal(pgError.code, '42501', `${label}: expected insufficient_privilege`);
    if (messagePattern !== undefined) {
      assert.match(pgError.message ?? '', messagePattern, `${label}: unexpected message`);
    }
    return true;
  });
}

/** Driver-context update helper that seeds its own row first. */
async function seedUnderReviewVehicle(): Promise<string> {
  const id = await insertVehicle({ status: VehicleStatus.UNDER_REVIEW, verified: false });
  return id;
}

before(async () => {
  db = await createDatabase();
  await applySqlFixture(db, 'auth-stub.sql');

  const migrations = listMigrations();
  assert.ok(migrations.length >= 4, 'this suite expects Migrations #1 to #4');
  assert.equal(migrations[0], MIGRATION_01);
  assert.equal(migrations[1], MIGRATION_02);
  assert.equal(migrations[2], MIGRATION_03);
  migration04 = migrations[3] as string;
  assert.match(migration04, /^\d{14}_fleet_review_columns_and_guard_trigger\.sql$/);

  appliedMigrations = await applyMigrations(db, {
    only: [MIGRATION_01, MIGRATION_02, MIGRATION_03, migration04],
  });

  await db.exec(`
    GRANT USAGE ON SCHEMA public TO ${TEST_ROLE};
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.users TO ${TEST_ROLE};
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.kyc_records TO ${TEST_ROLE};
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.vehicles TO ${TEST_ROLE};
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.trailers TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_current_user_role() TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_current_user_role_status() TO ${TEST_ROLE};
    GRANT EXECUTE ON FUNCTION public.tld_fleet_guard_review() TO ${TEST_ROLE};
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

  for (const [id, phone] of [
    [DRIVER_A, '09120000001'],
    [STAFF, '09120000005'],
    [SUPER, '09120000006'],
    [NOBODY, '09120000009'],
  ] as const) {
    await db.query('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [
      id,
      `${phone}@tld.test`,
    ]);
    await db.query(
      `INSERT INTO public.users (id, phone, role, role_status) VALUES ($1, $2, $3, 'active')`,
      [id, phone, id === DRIVER_A ? 'driver' : id === STAFF ? 'ops_admin' : 'super_admin'],
    );
  }
});

after(async () => {
  await db.close();
});

// ---------------------------------------------------------------------------
// Group A: application
// ---------------------------------------------------------------------------

test('A1: Migration #4 applies after Migrations #1 to #3', () => {
  assert.deepEqual(appliedMigrations, [MIGRATION_01, MIGRATION_02, MIGRATION_03, migration04]);
});

test('A2: Migration #4 applies a second time without duplicating objects', async () => {
  const columnsBefore = (await columnsOf('vehicles')).length + (await columnsOf('trailers')).length;
  await applyMigrations(db, { only: [migration04] });

  assert.equal(
    (await columnsOf('vehicles')).length + (await columnsOf('trailers')).length,
    columnsBefore,
    're-application must not add columns',
  );
  assert.deepEqual(await tldFunctionNames(), TLD_FUNCTIONS);
  assert.deepEqual(await triggerNames('vehicles'), ['tld_fleet_guard_review', 'vehicles_updated_at']);
  assert.deepEqual(await triggerNames('trailers'), ['tld_fleet_guard_review', 'trailers_updated_at']);
  assert.equal(await fleetPolicyCount(), 12);
});

test('A3: this suite applies exactly Migrations #1 to #4, including the review guard', async () => {
  assert.deepEqual(appliedMigrations.slice(0, 3), [MIGRATION_01, MIGRATION_02, MIGRATION_03]);
  assert.equal(appliedMigrations.length, 4, 'this suite applies Migrations #1 to #4');
  assert.match(
    appliedMigrations[3] ?? '',
    /^\d{14}_fleet_review_columns_and_guard_trigger\.sql$/,
  );

  assert.ok(
    (await tldFunctionNames()).includes('tld_fleet_guard_review'),
    'public.tld_fleet_guard_review must exist once Migration #4 is applied',
  );
});

// ---------------------------------------------------------------------------
// Group B: structure
// ---------------------------------------------------------------------------

test('B1: vehicles review columns exist and are nullable', async () => {
  const byName = new Map((await columnsOf('vehicles')).map((column) => [column.column_name, column]));
  for (const name of ['reviewed_by', 'reviewed_at', 'review_note']) {
    assert.ok(byName.has(name), `vehicles.${name} must exist`);
    assert.equal(byName.get(name)?.is_nullable, 'YES', `vehicles.${name} must be nullable`);
  }
});

test('B2: trailers review columns exist and are nullable', async () => {
  const byName = new Map((await columnsOf('trailers')).map((column) => [column.column_name, column]));
  for (const name of ['reviewed_by', 'reviewed_at', 'review_note']) {
    assert.ok(byName.has(name), `trailers.${name} must exist`);
    assert.equal(byName.get(name)?.is_nullable, 'YES', `trailers.${name} must be nullable`);
  }
});

test('B3: tld_fleet_guard_review is a trigger function and SECURITY DEFINER', async () => {
  const rows = await queryRows<{ returns: string; security_definer: boolean }>(
    db,
    `SELECT pg_get_function_result(p.oid) AS returns, p.prosecdef AS security_definer
       FROM pg_proc p
      WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'tld_fleet_guard_review'`,
  );
  assert.equal(rows.length, 1, 'exactly one tld_fleet_guard_review function');
  assert.equal(rows[0]?.returns, 'trigger');
  assert.equal(rows[0]?.security_definer, true);
});

test('B4: vehicles carries the review guard trigger', async () => {
  assert.deepEqual(await triggerNames('vehicles'), ['tld_fleet_guard_review', 'vehicles_updated_at']);
});

test('B5: trailers carries the review guard trigger', async () => {
  assert.deepEqual(await triggerNames('trailers'), ['tld_fleet_guard_review', 'trailers_updated_at']);
});

test('B6: the tld_ helper set is exactly the eight measured names', async () => {
  assert.deepEqual(await tldFunctionNames(), TLD_FUNCTIONS);
});

// ---------------------------------------------------------------------------
// Group C: guard trigger — vehicles
// ---------------------------------------------------------------------------

test('C1: approval requires a reviewer, then succeeds with one', async () => {
  await inTransaction(async () => {
    const id = await seedUnderReviewVehicle();

    await actAs(STAFF, async () => {
      await savepoint('c1a');
      await expectPrivilegeError(
        () => db.query(`UPDATE public.vehicles SET vehicle_status = 'approved' WHERE id = $1`, [id]),
        'C1 without reviewer',
        /approval requires reviewed_by/i,
      );
      await rollbackToSavepoint('c1a');

      assert.equal(
        await affected(
          `UPDATE public.vehicles
              SET vehicle_status = 'approved', reviewed_by = $2, reviewed_at = now()
            WHERE id = $1`,
          [id, STAFF],
        ),
        1,
      );
    });
  });
});

test('C2: rejection requires a reviewer, then succeeds with one', async () => {
  await inTransaction(async () => {
    const id = await seedUnderReviewVehicle();

    await actAs(STAFF, async () => {
      await savepoint('c2a');
      await expectPrivilegeError(
        () => db.query(`UPDATE public.vehicles SET vehicle_status = 'pending_docs' WHERE id = $1`, [id]),
        'C2 without reviewer',
        /rejection requires reviewed_by/i,
      );
      await rollbackToSavepoint('c2a');

      assert.equal(
        await affected(
          `UPDATE public.vehicles
              SET vehicle_status = 'pending_docs', reviewed_by = $2, reviewed_at = now()
            WHERE id = $1`,
          [id, STAFF],
        ),
        1,
      );
    });
  });
});

test('C3: reviewed_by is immutable once approved', async () => {
  await inTransaction(async () => {
    const id = await insertVehicle({
      status: VehicleStatus.APPROVED,
      reviewedBy: STAFF,
      reviewedAt: new Date().toISOString(),
    });

    await actAs(STAFF, async () => {
      await expectPrivilegeError(
        () => db.query(`UPDATE public.vehicles SET reviewed_by = $2 WHERE id = $1`, [id, SUPER]),
        'C3',
        /immutable/i,
      );
    });
  });
});

test('C4: reviewed_at cannot be cleared once approved', async () => {
  await inTransaction(async () => {
    const id = await insertVehicle({
      status: VehicleStatus.APPROVED,
      reviewedBy: STAFF,
      reviewedAt: new Date().toISOString(),
    });

    await actAs(STAFF, async () => {
      await expectPrivilegeError(
        () => db.query(`UPDATE public.vehicles SET reviewed_at = NULL WHERE id = $1`, [id]),
        'C4',
        /immutable/i,
      );
    });
  });
});

test('C5: the service-role context may approve without reviewer fields', async () => {
  await inTransaction(async () => {
    const id = await seedUnderReviewVehicle();

    const result = await asServiceRole(() =>
      db.query(`UPDATE public.vehicles SET vehicle_status = 'approved' WHERE id = $1`, [id]),
    );
    assert.equal(result.affectedRows, 1, 'service-role writes skip the guard');

    const row = await asServiceRole(() =>
      queryRows<{ is_null: boolean }>(
        db,
        `SELECT reviewed_at IS NULL AS is_null FROM public.vehicles WHERE id = $1`,
        [id],
      ),
    );
    assert.equal(row[0]?.is_null, true, 'no reviewer is invented by the guard');
  });
});

test('C6: a driver may not set reviewed_by on own vehicle', async () => {
  await inTransaction(async () => {
    const id = await insertVehicle();

    await actAs(DRIVER_A, async () => {
      await expectPrivilegeError(
        () => db.query(`UPDATE public.vehicles SET reviewed_by = $2 WHERE id = $1`, [id, STAFF]),
        'C6',
        /only by staff/i,
      );
    });
  });
});

test('C7: a driver may not write review_note on own vehicle', async () => {
  await inTransaction(async () => {
    const id = await insertVehicle();

    await actAs(DRIVER_A, async () => {
      await expectPrivilegeError(
        () => db.query(`UPDATE public.vehicles SET review_note = 'x' WHERE id = $1`, [id]),
        'C7',
        /only by staff/i,
      );
    });
  });
});

// ---------------------------------------------------------------------------
// Group D: guard trigger — trailers
// ---------------------------------------------------------------------------

test('D1: trailer approval requires a reviewer, then succeeds with one', async () => {
  await inTransaction(async () => {
    const id = await insertTrailer({ status: VehicleStatus.UNDER_REVIEW });

    await actAs(STAFF, async () => {
      await savepoint('d1a');
      await expectPrivilegeError(
        () => db.query(`UPDATE public.trailers SET vehicle_status = 'approved' WHERE id = $1`, [id]),
        'D1 without reviewer',
        /approval requires reviewed_by/i,
      );
      await rollbackToSavepoint('d1a');

      assert.equal(
        await affected(
          `UPDATE public.trailers
              SET vehicle_status = 'approved', reviewed_by = $2, reviewed_at = now()
            WHERE id = $1`,
          [id, STAFF],
        ),
        1,
      );
    });
  });
});

test('D2: trailer rejection requires a reviewer, then succeeds with one', async () => {
  await inTransaction(async () => {
    const id = await insertTrailer({ status: VehicleStatus.UNDER_REVIEW });

    await actAs(STAFF, async () => {
      await savepoint('d2a');
      await expectPrivilegeError(
        () => db.query(`UPDATE public.trailers SET vehicle_status = 'pending_docs' WHERE id = $1`, [id]),
        'D2 without reviewer',
        /rejection requires reviewed_by/i,
      );
      await rollbackToSavepoint('d2a');

      assert.equal(
        await affected(
          `UPDATE public.trailers
              SET vehicle_status = 'pending_docs', reviewed_by = $2, reviewed_at = now()
            WHERE id = $1`,
          [id, STAFF],
        ),
        1,
      );
    });
  });
});

test('D3: trailer reviewed_by is immutable once approved', async () => {
  await inTransaction(async () => {
    const id = await insertTrailer({
      status: VehicleStatus.APPROVED,
      reviewedBy: STAFF,
      reviewedAt: new Date().toISOString(),
    });

    await actAs(STAFF, async () => {
      await expectPrivilegeError(
        () => db.query(`UPDATE public.trailers SET reviewed_by = $2 WHERE id = $1`, [id, SUPER]),
        'D3',
        /immutable/i,
      );
    });
  });
});

test('D4: trailer reviewed_at cannot be cleared once approved', async () => {
  await inTransaction(async () => {
    const id = await insertTrailer({
      status: VehicleStatus.APPROVED,
      reviewedBy: STAFF,
      reviewedAt: new Date().toISOString(),
    });

    await actAs(STAFF, async () => {
      await expectPrivilegeError(
        () => db.query(`UPDATE public.trailers SET reviewed_at = NULL WHERE id = $1`, [id]),
        'D4',
        /immutable/i,
      );
    });
  });
});

test('D5: the service-role context may approve a trailer without reviewer fields', async () => {
  await inTransaction(async () => {
    const id = await insertTrailer({ status: VehicleStatus.UNDER_REVIEW });

    const result = await asServiceRole(() =>
      db.query(`UPDATE public.trailers SET vehicle_status = 'approved' WHERE id = $1`, [id]),
    );
    assert.equal(result.affectedRows, 1);

    const row = await asServiceRole(() =>
      queryRows<{ is_null: boolean }>(
        db,
        `SELECT reviewed_at IS NULL AS is_null FROM public.trailers WHERE id = $1`,
        [id],
      ),
    );
    assert.equal(row[0]?.is_null, true);
  });
});

test('D6: a driver may not set reviewed_by on own trailer', async () => {
  await inTransaction(async () => {
    const id = await insertTrailer();

    await actAs(DRIVER_A, async () => {
      await expectPrivilegeError(
        () => db.query(`UPDATE public.trailers SET reviewed_by = $2 WHERE id = $1`, [id, STAFF]),
        'D6',
        /only by staff/i,
      );
    });
  });
});

test('D7: a driver may not write review_note on own trailer', async () => {
  await inTransaction(async () => {
    const id = await insertTrailer();

    await actAs(DRIVER_A, async () => {
      await expectPrivilegeError(
        () => db.query(`UPDATE public.trailers SET review_note = 'x' WHERE id = $1`, [id]),
        'D7',
        /only by staff/i,
      );
    });
  });
});

// ---------------------------------------------------------------------------
// Group E: staff policy integration
// ---------------------------------------------------------------------------

test('E1: staff approval with reviewer fields and verified documents succeeds', async () => {
  await inTransaction(async () => {
    const id = await insertVehicle({ status: VehicleStatus.UNDER_REVIEW });
    await actAs(STAFF, async () => {
      assert.equal(
        await affected(
          `UPDATE public.vehicles
              SET vehicle_status = 'approved', vehicle_documents_verified = true,
                  reviewed_by = $2, reviewed_at = now()
            WHERE id = $1`,
          [id, STAFF],
        ),
        1,
      );
    });
  });
});

test('E2: approval may set verified documents and the reviewer in one update', async () => {
  await inTransaction(async () => {
    const id = await insertVehicle({ status: VehicleStatus.UNDER_REVIEW });
    await actAs(STAFF, async () => {
      assert.equal(
        await affected(
          `UPDATE public.vehicles
              SET vehicle_status = 'approved', vehicle_documents_verified = true,
                  reviewed_by = $2, reviewed_at = now()
            WHERE id = $1 AND vehicle_status = 'under_review'`,
          [id, STAFF],
        ),
        1,
      );
    });
  });
});

test('E3: verified documents on a pending row is refused by the policy layer', async () => {
  await inTransaction(async () => {
    const id = await insertVehicle({ status: VehicleStatus.PENDING_DOCS });
    await actAs(STAFF, async () => {
      await expectPrivilegeError(
        () =>
          db.query(
            `UPDATE public.vehicles
                SET vehicle_status = 'pending_docs', vehicle_documents_verified = true
              WHERE id = $1`,
            [id],
          ),
        'E3',
        /row-level security/i,
      );
    });
  });
});

test('E4: staff rejection with reviewer, note and unverified documents succeeds', async () => {
  await inTransaction(async () => {
    const id = await seedUnderReviewVehicle();
    await actAs(STAFF, async () => {
      assert.equal(
        await affected(
          `UPDATE public.vehicles
              SET vehicle_status = 'pending_docs', vehicle_documents_verified = false,
                  reviewed_by = $2, reviewed_at = now(), review_note = 'documents blurry'
            WHERE id = $1`,
          [id, STAFF],
        ),
        1,
      );
    });
  });
});

// ---------------------------------------------------------------------------
// Group F: prior fleet RLS regression
// ---------------------------------------------------------------------------

test('F1: fleet RLS from Migration #3 still holds with the review columns present', async () => {
  console.log(
    '# PGlite/WASM approximation with stub auth; not Supabase JWT RLS.',
  );
  await inTransaction(async () => {
    await insertVehicle({ owner: STAFF });

    await actAs(DRIVER_A, async () => {
      assert.equal(
        await affected(
          `INSERT INTO public.vehicles
             (owner_id, vehicle_type, plate_text, plate_normalized, plate_type, plate_background_color)
           VALUES ($1, 'truck_10w', '12 ب 345 67', $2, 'public', 'yellow')`,
          [DRIVER_A, nextPlate()],
        ),
        1,
        'a driver may insert a vehicle they own',
      );
      assert.equal(
        await scalarNumber(
          'SELECT count(*)::text AS n FROM public.vehicles WHERE owner_id = $1',
          [STAFF],
        ),
        0,
        'a driver must not see the staff vehicle',
      );
    });
  });
});

// ---------------------------------------------------------------------------
// Group G: reviewer-aware cases moved out of suite 03 (they need Migration #4)
// ---------------------------------------------------------------------------

test('G1: staff approval records the reviewer, the time and verified documents', async () => {
  await inTransaction(async () => {
    const id = await insertVehicle({ status: VehicleStatus.UNDER_REVIEW });

    await actAs(STAFF, async () => {
      assert.equal(
        await affected(
          `UPDATE public.vehicles
              SET vehicle_status = 'approved', vehicle_documents_verified = true,
                  reviewed_by = $2, reviewed_at = now()
            WHERE id = $1`,
          [id, STAFF],
        ),
        1,
      );
    });
  });
});

test('G2: staff rejection resets documents_verified so the driver can resubmit', async () => {
  await inTransaction(async () => {
    const id = await insertVehicle({ status: VehicleStatus.UNDER_REVIEW, verified: true });

    await actAs(STAFF, async () => {
      await savepoint('g2');
      await expectPrivilegeError(
        () =>
          db.query(
            `UPDATE public.vehicles
                SET vehicle_status = 'pending_docs', vehicle_documents_verified = true,
                    reviewed_by = $2, reviewed_at = now()
              WHERE id = $1`,
            [id, STAFF],
          ),
        'G2 verified row at pending_docs',
        /row-level security/i,
      );
      await rollbackToSavepoint('g2');

      assert.equal(
        await affected(
          `UPDATE public.vehicles
              SET vehicle_status = 'pending_docs', vehicle_documents_verified = false,
                  reviewed_by = $2, reviewed_at = now()
            WHERE id = $1`,
          [id, STAFF],
        ),
        1,
        'rejection drops the row to pending_docs with documents unverified',
      );

      await db.query("SELECT set_config('app.current_user_id', $1, true)", [DRIVER_A]);
      assert.equal(
        await affected(`UPDATE public.vehicles SET make = 'Volvo' WHERE id = $1`, [id]),
        1,
        'the driver may correct a rejected vehicle',
      );
      assert.equal(
        await affected(
          `UPDATE public.vehicles SET vehicle_status = 'under_review' WHERE id = $1`,
          [id],
        ),
        1,
        'the driver may resubmit it',
      );
    });
  });
});

test('G3: the same trailer rejection reset holds under Migration #4', async () => {
  await inTransaction(async () => {
    const id = await insertTrailer({ status: VehicleStatus.UNDER_REVIEW, verified: true });

    await actAs(STAFF, async () => {
      await savepoint('g3');
      await expectPrivilegeError(
        () =>
          db.query(
            `UPDATE public.trailers
                SET vehicle_status = 'pending_docs', vehicle_documents_verified = true,
                    reviewed_by = $2, reviewed_at = now()
              WHERE id = $1`,
            [id, STAFF],
          ),
        'G3 verified row at pending_docs',
        /row-level security/i,
      );
      await rollbackToSavepoint('g3');

      assert.equal(
        await affected(
          `UPDATE public.trailers
              SET vehicle_status = 'pending_docs', vehicle_documents_verified = false,
                  reviewed_by = $2, reviewed_at = now()
            WHERE id = $1`,
          [id, STAFF],
        ),
        1,
      );

      await db.query("SELECT set_config('app.current_user_id', $1, true)", [DRIVER_A]);
      assert.equal(
        await affected(`UPDATE public.trailers SET notes = 'corrected' WHERE id = $1`, [id]),
        1,
      );
      assert.equal(
        await affected(
          `UPDATE public.trailers SET vehicle_status = 'under_review' WHERE id = $1`,
          [id],
        ),
        1,
      );
    });
  });
});
