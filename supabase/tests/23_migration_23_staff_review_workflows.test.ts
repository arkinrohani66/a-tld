import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { createDatabase, applyMigrations, applySqlFixture } from './helpers/pglite.js';

/**
 * Suite #23 — staff review workflows.
 *
 * Contract notes carried over from the earlier suites:
 *  - auth.uid() is read from `app.current_user_id`, so impersonation is
 *    set_config(..., false) inside the savepoint and RESET afterwards.
 *  - A raise aborts its transaction, so every case runs inside SAVEPOINT and is
 *    rolled back; nothing a case writes survives into the next case.
 *  - Client checks run as the unprivileged `tld_test_user` role with RLS on,
 *    which is the only way a policy or a grant can actually be observed.
 */

const REPO_ROOT = join(import.meta.dirname, '..', '..');
const MIGRATIONS_DIR = join(REPO_ROOT, 'supabase', 'migrations');
const M23 = '20261211100000_staff_review_workflows.sql';

const FROZEN_HASHES: Record<string, string> = {
  '20261205172551_core_extensions_enums_and_helpers.sql': '2c342aa7ce34f3703fd8cc2b1c33a125b323f87001e0dd8c92deb00b42ebb3f7',
  '20261206080455_identity_roles_kyc.sql': 'dcd7bda15742dd7d95a33efd42fda0ace899068794df696581693928a946d699',
  '20261206094818_fleet_vehicles_trailers.sql': '1a0c178e3919a251d4d735e2d66dee8381fb2f9bb43caaa0b7c05cb69891651c',
  '20261206102126_fleet_review_columns_and_guard_trigger.sql': '9b606e8e20454bb1f3abbaf5a090f0827279332266045d1c652a2f58d00c5c5b',
  '20261206122345_fleet_write_hardening.sql': 'b6b19a8b1fdc835fcf59a44ce1cca78f3e16a19b627967455a4480d892c9408e',
  '20261206162001_loads.sql': '703260ce704c9b319509bcdf494b5a07234c4c44fc43f83c2a602bb6eff9ccff',
  '20261206191503_loads_hardening.sql': 'd3e373027b183b81d736ef87fd9b157edd3b57ef76b5450fdf2f438edfdf89c4',
  '20261207002835_offers.sql': '575043bf8139e016b49ba7e52a541919e980f13d2deecb6cae1bb6cc037e0fd3',
  '20261207022705_offers_decision_hardening.sql': '37ff87b63b153ce28d6e0b60f8a18abdcd713c897f668bcb821d3b72b766c44b',
  '20261207090503_trips.sql': '5fe3598daaaf0fffe5c3a6541d9002e3ed451c8e0e11f7ebc955e255cbe32cd2',
  '20261207120000_escrow.sql': 'e60078a6b3151494606bea48c2cef3219718228df02c719833e8d02919ddcd2e',
  '20261207150000_ledger.sql': '8f9edf6f72cdfcc5dc06580d10d72547dcc93cd0301cc7ed3d7a025f7ae695b8',
  '20261208090000_cargo_matching.sql': '2c9a8920f61f9279e51a957edf82061d147c4ed02f02c9c8d63b8de1402451de',
  '20261208120000_trailer_matching.sql': 'a323998a5ad284c0d079d91acc4d109ad5c02c8f512e3c573f1ea0fd0c17949d',
  '20261208130000_shipment_docs.sql': 'd4e38fe06421ba3baf23158a482548a7e9413c8b81c06655a336f1faab4cdca8',
  '20261208140000_shipment_docs_semantic_hardening.sql': '591ac606c74d2fba0accd60cd1418d2c1bd0097d441c09ec3d5ddf6837f785cf',
  '20261208150000_electronic_confirmation_release_gate.sql': '84ffb0c8567a4d1784259962aca74bef58f338a1cf982c25e12534c2fe00eea0',
  '20261209090000_accept_offer.sql': '8fb83daa6340ae000fa7a03e9b2bc7d86e419b6d3cb4c5017c756ba1ea6389db',
  '20261209120000_offer_amount_positive.sql': 'b1d30608863bf66c7d002e0b6ffc094d1b15f97c137403518559782377ff6621',
  '20261209150000_trip_departure_document_witness.sql': 'd2f0b20a5eb52c13b87140bf21353fa1f9da98c72edc10fe835dd33b972f35c0',
  '20261210120000_delivery_weight_lock_completion.sql': 'c4f637ef028d5ce4bbbdfda0705658ab2b70424c8f3e2a5f8d5ca18512c77641',
  '20261210180000_psp_events_escrow_settlement.sql': '56bcd74f7c5d612fe8805b101576beb9ce5d3a4065a9bbe86601e54c9930557c',
};

let db: Awaited<ReturnType<typeof createDatabase>>;
let savepointSeq = 0;

before(async () => {
  db = await createDatabase();
  await applySqlFixture(db, 'auth-stub.sql');
  await applyMigrations(db);
});

after(async () => {
  await db.close();
});

async function query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
  const result = await db.query(sql, params);
  return (result.rows ?? []) as T[];
}

interface Outcome {
  rows: Record<string, unknown>[];
  affected: number;
  error: { code?: string; message?: string };
}

async function run(sql: string, params: unknown[] = []): Promise<Outcome> {
  savepointSeq += 1;
  const sp = `stmt_${savepointSeq}`;
  await db.exec(`SAVEPOINT ${sp}`);
  try {
    const result = await db.query(sql, params);
    await db.exec(`RELEASE SAVEPOINT ${sp}`);
    const rows = (result.rows ?? []) as Record<string, unknown>[];
    return { rows, affected: rows.length, error: {} };
  } catch (caught) {
    await db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
    await db.exec(`RELEASE SAVEPOINT ${sp}`);
    const pgError = caught as { code?: string; message?: string };
    return { rows: [], affected: 0, error: { code: pgError.code, message: pgError.message } };
  }
}

function assertRejected(outcome: Outcome, code: string, needle: string): void {
  assert.ok(outcome.error.code, `expected SQLSTATE ${code}, got success`);
  assert.equal(outcome.error.code, code, outcome.error.message);
  assert.ok(
    (outcome.error.message ?? '').includes(needle),
    `expected message to contain "${needle}", got "${outcome.error.message}"`,
  );
}

async function scoped(operation: () => Promise<void>): Promise<void> {
  await db.exec('BEGIN');
  try {
    await operation();
  } finally {
    await db.exec('ROLLBACK');
    await db.exec('RESET ROLE');
    await db.query(`SELECT set_config('app.current_user_id', '', false)`);
  }
}

async function asUser<T>(userId: string | null, operation: () => Promise<T>): Promise<T> {
  await db.query(`SELECT set_config('app.current_user_id', $1, false)`, [userId ?? '']);
  try {
    return await operation();
  } finally {
    await db.query(`SELECT set_config('app.current_user_id', '', false)`);
  }
}

async function asClient<T>(userId: string, role: string, operation: () => Promise<T>): Promise<T> {
  await db.exec(`SET ROLE ${role}`);
  try {
    return await asUser(userId, operation);
  } finally {
    await db.exec('RESET ROLE');
  }
}

let phoneSeq = 0;
async function mkUser(role: string, roleStatus = 'active'): Promise<string> {
  phoneSeq += 1;
  const phone = `0912${String(phoneSeq).padStart(7, '0')}`;
  const auth = await query<{ id: string }>(`INSERT INTO auth.users (id) VALUES (gen_random_uuid()) RETURNING id`);
  const id = auth[0]!.id;
  await query(
    `INSERT INTO public.users (id, phone, role, role_status) VALUES ($1, $2, $3::public.user_role, $4::public.user_role_status)`,
    [id, phone, role, roleStatus],
  );
  return id;
}

async function mkKyc(userId: string, status: string): Promise<string> {
  const rows = await query<{ id: string }>(
    `INSERT INTO public.kyc_records (user_id, kyc_status) VALUES ($1, $2::public.kyc_status) RETURNING id`,
    [userId, status],
  );
  return rows[0]!.id;
}

async function mkVehicle(ownerId: string, status = 'pending_docs'): Promise<string> {
  const rows = await query<{ id: string }>(
    `INSERT INTO public.vehicles (owner_id, vehicle_type, vehicle_status, plate_text, plate_normalized, plate_type, plate_background_color, vehicle_documents_verified)
     VALUES ($1, 'truck_10w', $2::public.vehicle_status, '12A345', '12a345', 'public', 'white', false) RETURNING id`,
    [ownerId, status],
  );
  return rows[0]!.id;
}

async function mkTrailer(ownerId: string, status = 'pending_docs'): Promise<string> {
  const rows = await query<{ id: string }>(
    `INSERT INTO public.trailers (owner_id, trailer_type, vehicle_status, vehicle_documents_verified)
     VALUES ($1, 'semi_trailer', $2::public.vehicle_status, false) RETURNING id`,
    [ownerId, status],
  );
  return rows[0]!.id;
}

const kycCall = (id: string, decision: string, reason = 'docs verified') => ({
  sql: `SELECT public.tld_kyc_review($1, $2, $3) AS out`,
  params: [id, decision, reason],
});

/* ------------------------------------------------------------------------- */
/* 1-12. structure, grants and the removed bypasses                          */
/* ------------------------------------------------------------------------- */

test('1: migrations #1-#22 are byte-identical to the frozen baseline', () => {
  for (const [file, hash] of Object.entries(FROZEN_HASHES)) {
    const actual = createHash('sha256').update(readFileSync(join(MIGRATIONS_DIR, file))).digest('hex');
    assert.equal(actual, hash, `${file} changed`);
  }
});

test('2: applying #23 a second time succeeds', async () => {
  const sql = readFileSync(join(MIGRATIONS_DIR, M23), 'utf8');
  await db.exec(sql);
  const rows = await query(`SELECT to_regclass('public.staff_review_events') AS t`);
  assert.equal(rows[0]!.t, 'staff_review_events');
});

test('3: staff_review_events has the columns, checks and indexes', async () => {
  const cols = await query<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='staff_review_events'`,
  );
  assert.deepEqual(
    cols.map((r) => r.column_name).sort(),
    ['actor_id', 'created_at', 'decision', 'id', 'metadata', 'reason', 'status_after', 'status_before', 'target_id', 'target_type'],
  );
  const checks = await query<{ conname: string }>(
    `SELECT conname FROM pg_constraint WHERE conrelid='public.staff_review_events'::regclass AND contype='c' ORDER BY conname`,
  );
  assert.ok(checks.length >= 4, `expected at least four checks, got ${checks.length}`);
  const idx = await query<{ indexname: string }>(
    `SELECT indexname FROM pg_indexes WHERE schemaname='public' AND tablename='staff_review_events' ORDER BY indexname`,
  );
  assert.deepEqual(idx.map((r) => r.indexname), [
    'staff_review_events_actor_idx',
    'staff_review_events_pkey',
    'staff_review_events_target_idx',
  ]);
});

test('4: staff_review_events has row level security enabled', async () => {
  const rows = await query<{ relrowsecurity: boolean }>(
    `SELECT relrowsecurity FROM pg_class WHERE oid='public.staff_review_events'::regclass`,
  );
  assert.equal(rows[0]!.relrowsecurity, true);
});

test('5: the trail has a staff SELECT policy and no client write policy', async () => {
  const policies = await query<{ policyname: string; cmd: string }>(
    `SELECT policyname, cmd FROM pg_policies WHERE schemaname='public' AND tablename='staff_review_events' ORDER BY policyname`,
  );
  assert.deepEqual(policies.map((p) => p.cmd), ['SELECT'], 'exactly one SELECT policy, no INSERT/UPDATE/DELETE');
  const grants = await query<{ privs: string | null }>(
    `SELECT string_agg(privilege_type, ',' ORDER BY privilege_type) AS privs FROM information_schema.role_table_grants
      WHERE table_schema='public' AND table_name='staff_review_events' AND grantee='authenticated'`,
  );
  assert.equal(grants[0]!.privs, 'SELECT', 'authenticated may read the trail and may not write it');
});

test('6: UPDATE on the trail is rejected with 23514', async () => {
  await scoped(async () => {
    const actor = await mkUser('ops_admin');
    const driver = await mkUser('driver');
    const kyc = await mkKyc(driver, 'pending');
    await asClient(actor, 'authenticated', async () => {
      const call = kycCall(kyc, 'approved');
      await run(call.sql, call.params);
    });
    assertRejected(await run(`UPDATE public.staff_review_events SET reason = 'edited'`), '23514', 'staff review events are append-only');
  });
});

test('7: DELETE on the trail is rejected with 23514', async () => {
  await scoped(async () => {
    const actor = await mkUser('ops_admin');
    const driver = await mkUser('driver');
    const kyc = await mkKyc(driver, 'pending');
    await asClient(actor, 'authenticated', async () => {
      const call = kycCall(kyc, 'approved');
      await run(call.sql, call.params);
    });
    const before = await query<{ n: number }>(`SELECT count(*)::int AS n FROM public.staff_review_events`);
    assert.ok(Number(before[0]!.n) >= 1, 'the trigger is per row, so the table needs a row');
    assertRejected(await run(`DELETE FROM public.staff_review_events`), '23514', 'staff review events are append-only');
  });
});

test('8: tld_kyc_review is DEFINER, authenticated-only and not PUBLIC', async () => {
  const rows = await query<{ prosecdef: boolean; public_exec: boolean; auth_exec: boolean }>(
    `SELECT p.prosecdef,
            EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE') AS public_exec,
            has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_exec
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname='public' AND p.proname='tld_kyc_review'`,
  );
  assert.equal(rows[0]!.prosecdef, true);
  assert.equal(rows[0]!.public_exec, false, 'PUBLIC must not hold EXECUTE');
  assert.equal(rows[0]!.auth_exec, true);
  const anon = await query<{ exists: boolean }>(`SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') AS exists`);
  if (anon[0]!.exists) {
    const g = await query<{ p: boolean }>(
      `SELECT has_function_privilege('anon', 'public.tld_kyc_review(uuid,text,text)', 'EXECUTE') AS p`,
    );
    assert.equal(g[0]!.p, false);
  }
});

test('9: tld_fleet_review is DEFINER, authenticated-only and not PUBLIC', async () => {
  const rows = await query<{ prosecdef: boolean; public_exec: boolean; auth_exec: boolean }>(
    `SELECT p.prosecdef,
            EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE') AS public_exec,
            has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_exec
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname='public' AND p.proname='tld_fleet_review'`,
  );
  assert.equal(rows[0]!.prosecdef, true);
  assert.equal(rows[0]!.public_exec, false);
  assert.equal(rows[0]!.auth_exec, true);
});

test('10: direct authenticated UPDATE on kyc_records is denied after #23', async () => {
  await scoped(async () => {
    const staff = await mkUser('ops_admin');
    const driver = await mkUser('driver');
    const kyc = await mkKyc(driver, 'pending');
    const out = await asClient(staff, 'authenticated', () =>
      run(`WITH u AS (UPDATE public.kyc_records SET kyc_status='approved', reviewed_by=$1, reviewed_at=now() WHERE id=$2 RETURNING 1) SELECT count(*)::int AS n FROM u`, [staff, kyc]),
    );
    assert.equal(out.error.code, undefined, out.error.message);
    assert.equal(out.rows[0]!.n, 0, 'no policy, so zero rows');
    const after = await query<{ kyc_status: string }>(`SELECT kyc_status FROM public.kyc_records WHERE id=$1`, [kyc]);
    assert.equal(after[0]!.kyc_status, 'pending');
  });
});

test('11: direct authenticated UPDATE on vehicles is denied after #23', async () => {
  await scoped(async () => {
    const staff = await mkUser('ops_admin');
    const driver = await mkUser('driver');
    const vehicle = await mkVehicle(driver);
    const out = await asClient(staff, 'authenticated', () =>
      run(`WITH u AS (UPDATE public.vehicles SET vehicle_status='approved', vehicle_documents_verified=true WHERE id=$1 RETURNING 1) SELECT count(*)::int AS n FROM u`, [vehicle]),
    );
    assert.equal(out.rows[0]!.n, 0);
    const after = await query<{ vehicle_status: string }>(`SELECT vehicle_status FROM public.vehicles WHERE id=$1`, [vehicle]);
    assert.equal(after[0]!.vehicle_status, 'pending_docs');
  });
});

test('12: direct authenticated UPDATE on trailers is denied after #23', async () => {
  await scoped(async () => {
    const staff = await mkUser('ops_admin');
    const driver = await mkUser('driver');
    const trailer = await mkTrailer(driver);
    const out = await asClient(staff, 'authenticated', () =>
      run(`WITH u AS (UPDATE public.trailers SET vehicle_status='approved', vehicle_documents_verified=true WHERE id=$1 RETURNING 1) SELECT count(*)::int AS n FROM u`, [trailer]),
    );
    assert.equal(out.rows[0]!.n, 0);
  });
});

/* ------------------------------------------------------------------------- */
/* 13-25. KYC review                                                         */
/* ------------------------------------------------------------------------- */

test('13: ops_admin approves a pending KYC record', async () => {
  await scoped(async () => {
    const ops = await mkUser('ops_admin');
    const driver = await mkUser('driver');
    const kyc = await mkKyc(driver, 'pending');
    await asClient(ops, 'authenticated', async () => {
      const call = kycCall(kyc, 'approved', 'documents match');
      const out = await run(call.sql, call.params);
      assert.equal(out.error.code, undefined, out.error.message);
    });
    const row = await query<{ kyc_status: string; reviewed_by: string; reviewed_at: string | null; rejection_note: string }>(
      `SELECT kyc_status, reviewed_by, reviewed_at, rejection_note FROM public.kyc_records WHERE id=$1`,
      [kyc],
    );
    assert.equal(row[0]!.kyc_status, 'approved');
    assert.equal(row[0]!.reviewed_by, ops);
    assert.ok(row[0]!.reviewed_at);
    assert.equal(row[0]!.rejection_note, 'documents match');
  });
});

test('14: super_admin rejects an under_review KYC record and records it', async () => {
  await scoped(async () => {
    const admin = await mkUser('super_admin');
    const driver = await mkUser('driver');
    const kyc = await mkKyc(driver, 'under_review');
    await asClient(admin, 'authenticated', async () => {
      const call = kycCall(kyc, 'rejected', 'blurred id');
      assert.equal((await run(call.sql, call.params)).error.code, undefined);
    });
    const row = await query<{ kyc_status: string }>(`SELECT kyc_status FROM public.kyc_records WHERE id=$1`, [kyc]);
    assert.equal(row[0]!.kyc_status, 'rejected');
    const events = await query<{ n: number }>(`SELECT count(*)::int AS n FROM public.staff_review_events WHERE target_id=$1`, [kyc]);
    assert.equal(events[0]!.n, 1);
  });
});

test("15: the event row carries target_type='kyc_record' and the exact before/after", async () => {
  await scoped(async () => {
    const ops = await mkUser('ops_admin');
    const driver = await mkUser('driver');
    const kyc = await mkKyc(driver, 'under_review');
    await asClient(ops, 'authenticated', async () => {
      const call = kycCall(kyc, 'approved', 'ok now');
      await run(call.sql, call.params);
    });
    const event = await query<Record<string, unknown>>(
      `SELECT target_type, target_id, actor_id, decision, status_before, status_after, reason FROM public.staff_review_events WHERE target_id=$1`,
      [kyc],
    );
    assert.equal(event.length, 1);
    assert.equal(event[0]!.target_type, 'kyc_record');
    assert.equal(event[0]!.target_id, kyc);
    assert.equal(event[0]!.actor_id, ops);
    assert.equal(event[0]!.status_before, 'under_review');
    assert.equal(event[0]!.status_after, 'approved');
    assert.equal(event[0]!.reason, 'ok now');
  });
});

for (const role of ['finance_admin', 'dispute_arbitrator', 'driver']) {
  test(`16-18: ${role} cannot review KYC (42501)`, async () => {
    await scoped(async () => {
      const actor = await mkUser(role);
      const driver = await mkUser('driver');
      const kyc = await mkKyc(driver, 'pending');
      const out = await asClient(actor, 'authenticated', async () => {
        const call = kycCall(kyc, 'approved');
        return run(call.sql, call.params);
      });
      assertRejected(out, '42501', 'staff role is required to review records');
    });
  });
}

test('19: a staff member cannot review their own KYC record', async () => {
  await scoped(async () => {
    const ops = await mkUser('ops_admin');
    const kyc = await mkKyc(ops, 'pending');
    const out = await asClient(ops, 'authenticated', async () => {
      const call = kycCall(kyc, 'approved');
      return run(call.sql, call.params);
    });
    assertRejected(out, '42501', 'staff cannot review their own record');
  });
});

test('20: a blank reason is rejected with 23514', async () => {
  await scoped(async () => {
    const ops = await mkUser('ops_admin');
    const driver = await mkUser('driver');
    const kyc = await mkKyc(driver, 'pending');
    const out = await asClient(ops, 'authenticated', async () => {
      const call = kycCall(kyc, 'approved', '   ');
      return run(call.sql, call.params);
    });
    assertRejected(out, '23514', 'review reason is required');
  });
});

test('21: a reason over 1000 characters is rejected with 23514', async () => {
  await scoped(async () => {
    const ops = await mkUser('ops_admin');
    const driver = await mkUser('driver');
    const kyc = await mkKyc(driver, 'pending');
    const out = await asClient(ops, 'authenticated', async () => {
      const call = kycCall(kyc, 'approved', 'x'.repeat(1001));
      return run(call.sql, call.params);
    });
    assertRejected(out, '23514', 'review reason is required');
  });
});

test('22: an invalid decision is rejected with 23514', async () => {
  await scoped(async () => {
    const ops = await mkUser('ops_admin');
    const driver = await mkUser('driver');
    const kyc = await mkKyc(driver, 'pending');
    const out = await asClient(ops, 'authenticated', async () => {
      const call = kycCall(kyc, 'needs_changes');
      return run(call.sql, call.params);
    });
    assertRejected(out, '23514', 'kyc review decision is invalid');
  });
});

test('23: an already approved KYC record cannot be reviewed again', async () => {
  await scoped(async () => {
    const ops = await mkUser('ops_admin');
    const driver = await mkUser('driver');
    const kyc = await mkKyc(driver, 'approved');
    const out = await asClient(ops, 'authenticated', async () => {
      const call = kycCall(kyc, 'rejected');
      return run(call.sql, call.params);
    });
    assertRejected(out, '23514', 'kyc record cannot be reviewed from this status');
  });
});

test('24: a nonexistent KYC id is rejected with the stable not-found message', async () => {
  await scoped(async () => {
    const ops = await mkUser('ops_admin');
    const out = await asClient(ops, 'authenticated', async () => {
      const call = kycCall('00000000-0000-4000-8000-000000000000', 'approved');
      return run(call.sql, call.params);
    });
    assertRejected(out, 'P0002', 'kyc record was not found');
  });
});

test('25: a failed KYC review inserts zero trail rows', async () => {
  await scoped(async () => {
    const ops = await mkUser('ops_admin');
    const driver = await mkUser('driver');
    const kyc = await mkKyc(driver, 'approved');
    const before = await query<{ n: number }>(`SELECT count(*)::int AS n FROM public.staff_review_events`);
    await asClient(ops, 'authenticated', async () => {
      const call = kycCall(kyc, 'approved');
      await run(call.sql, call.params);
    });
    const afterCount = await query<{ n: number }>(`SELECT count(*)::int AS n FROM public.staff_review_events`);
    assert.equal(afterCount[0]!.n, before[0]!.n);
  });
});

/* ------------------------------------------------------------------------- */
/* 26-33. fleet vehicles                                                     */
/* ------------------------------------------------------------------------- */

test('26: ops_admin approves a pending_docs vehicle', async () => {
  await scoped(async () => {
    const ops = await mkUser('ops_admin');
    const driver = await mkUser('driver');
    const vehicle = await mkVehicle(driver);
    const out = await asClient(ops, 'authenticated', () =>
      run(`SELECT public.tld_fleet_review('vehicle', $1, 'approved', 'papers ok') AS out`, [vehicle]),
    );
    assert.equal(out.error.code, undefined, out.error.message);
    const row = await query<{ vehicle_status: string; vehicle_documents_verified: boolean; reviewed_by: string; review_note: string }>(
      `SELECT vehicle_status, vehicle_documents_verified, reviewed_by, review_note FROM public.vehicles WHERE id=$1`,
      [vehicle],
    );
    assert.equal(row[0]!.vehicle_status, 'approved');
    assert.equal(row[0]!.vehicle_documents_verified, true);
    assert.equal(row[0]!.reviewed_by, ops);
    assert.equal(row[0]!.review_note, 'papers ok');
  });
});

test('27: needs_changes sends an under_review vehicle back to pending_docs', async () => {
  await scoped(async () => {
    const ops = await mkUser('ops_admin');
    const driver = await mkUser('driver');
    const vehicle = await mkVehicle(driver, 'under_review');
    await asClient(ops, 'authenticated', () =>
      run(`SELECT public.tld_fleet_review('vehicle', $1, 'needs_changes', 'blurred card') AS out`, [vehicle]),
    );
    const row = await query<{ vehicle_status: string; vehicle_documents_verified: boolean }>(
      `SELECT vehicle_status, vehicle_documents_verified FROM public.vehicles WHERE id=$1`,
      [vehicle],
    );
    assert.equal(row[0]!.vehicle_status, 'pending_docs');
    assert.equal(row[0]!.vehicle_documents_verified, false);
  });
});

test("28: the vehicle event row records target_type='vehicle' and both statuses", async () => {
  await scoped(async () => {
    const ops = await mkUser('ops_admin');
    const driver = await mkUser('driver');
    const vehicle = await mkVehicle(driver, 'under_review');
    await asClient(ops, 'authenticated', () =>
      run(`SELECT public.tld_fleet_review('vehicle', $1, 'approved', 'ok') AS out`, [vehicle]),
    );
    const event = await query<Record<string, unknown>>(
      `SELECT target_type, status_before, status_after, decision FROM public.staff_review_events WHERE target_id=$1`,
      [vehicle],
    );
    assert.equal(event.length, 1);
    assert.equal(event[0]!.target_type, 'vehicle');
    assert.equal(event[0]!.status_before, 'under_review');
    assert.equal(event[0]!.status_after, 'approved');
    assert.equal(event[0]!.decision, 'approved');
  });
});

test('29: finance_admin cannot review a vehicle', async () => {
  await scoped(async () => {
    const fin = await mkUser('finance_admin');
    const driver = await mkUser('driver');
    const vehicle = await mkVehicle(driver);
    const out = await asClient(fin, 'authenticated', () =>
      run(`SELECT public.tld_fleet_review('vehicle', $1, 'approved', 'ok')`, [vehicle]),
    );
    assertRejected(out, '42501', 'staff role is required to review records');
  });
});

test('30: the owner cannot review their own vehicle', async () => {
  await scoped(async () => {
    const ops = await mkUser('ops_admin');
    const vehicle = await mkVehicle(ops);
    const out = await asClient(ops, 'authenticated', () =>
      run(`SELECT public.tld_fleet_review('vehicle', $1, 'approved', 'ok')`, [vehicle]),
    );
    assertRejected(out, '42501', 'staff cannot review their own fleet record');
  });
});

for (const status of ['suspended', 'retired']) {
  test(`31: a ${status} vehicle cannot be reviewed`, async () => {
    await scoped(async () => {
      const ops = await mkUser('ops_admin');
      const driver = await mkUser('driver');
      const vehicle = await mkVehicle(driver, status);
      const out = await asClient(ops, 'authenticated', () =>
        run(`SELECT public.tld_fleet_review('vehicle', $1, 'approved', 'ok')`, [vehicle]),
      );
      assertRejected(out, '23514', 'fleet record cannot be reviewed from this status');
    });
  });
}

test('32: an invalid fleet decision is rejected with 23514', async () => {
  await scoped(async () => {
    const ops = await mkUser('ops_admin');
    const driver = await mkUser('driver');
    const vehicle = await mkVehicle(driver);
    const out = await asClient(ops, 'authenticated', () =>
      run(`SELECT public.tld_fleet_review('vehicle', $1, 'rejected', 'ok')`, [vehicle]),
    );
    assertRejected(out, '23514', 'fleet review decision is invalid');
  });
});

test('33: a nonexistent vehicle is rejected with the stable not-found message', async () => {
  await scoped(async () => {
    const ops = await mkUser('ops_admin');
    const out = await asClient(ops, 'authenticated', () =>
      run(`SELECT public.tld_fleet_review('vehicle', '00000000-0000-4000-8000-000000000000', 'approved', 'ok')`),
    );
    assertRejected(out, 'P0002', 'fleet review target was not found');
  });
});

/* ------------------------------------------------------------------------- */
/* 34-38. fleet trailers and the failed-review guarantee                     */
/* ------------------------------------------------------------------------- */

test("34: super_admin approves a trailer and the event says target_type='trailer'", async () => {
  await scoped(async () => {
    const admin = await mkUser('super_admin');
    const driver = await mkUser('driver');
    const trailer = await mkTrailer(driver);
    await asClient(admin, 'authenticated', () =>
      run(`SELECT public.tld_fleet_review('trailer', $1, 'approved', 'ok') AS out`, [trailer]),
    );
    const row = await query<{ vehicle_status: string; vehicle_documents_verified: boolean }>(
      `SELECT vehicle_status, vehicle_documents_verified FROM public.trailers WHERE id=$1`,
      [trailer],
    );
    assert.equal(row[0]!.vehicle_status, 'approved');
    assert.equal(row[0]!.vehicle_documents_verified, true);
    const event = await query<{ target_type: string }>(
      `SELECT target_type FROM public.staff_review_events WHERE target_id=$1`,
      [trailer],
    );
    assert.equal(event[0]!.target_type, 'trailer');
  });
});

test('35: needs_changes on a trailer returns it to pending_docs and clears verification', async () => {
  await scoped(async () => {
    const ops = await mkUser('ops_admin');
    const driver = await mkUser('driver');
    const trailer = await mkTrailer(driver, 'under_review');
    await asClient(ops, 'authenticated', () =>
      run(`SELECT public.tld_fleet_review('trailer', $1, 'needs_changes', 'photo missing') AS out`, [trailer]),
    );
    const row = await query<{ vehicle_status: string; vehicle_documents_verified: boolean }>(
      `SELECT vehicle_status, vehicle_documents_verified FROM public.trailers WHERE id=$1`,
      [trailer],
    );
    assert.equal(row[0]!.vehicle_status, 'pending_docs');
    assert.equal(row[0]!.vehicle_documents_verified, false);
  });
});

test('36: the owner cannot review their own trailer', async () => {
  await scoped(async () => {
    const ops = await mkUser('ops_admin');
    const trailer = await mkTrailer(ops);
    const out = await asClient(ops, 'authenticated', () =>
      run(`SELECT public.tld_fleet_review('trailer', $1, 'approved', 'ok')`, [trailer]),
    );
    assertRejected(out, '42501', 'staff cannot review their own fleet record');
  });
});

test('37: an invalid target type is rejected with 23514', async () => {
  await scoped(async () => {
    const ops = await mkUser('ops_admin');
    const out = await asClient(ops, 'authenticated', () =>
      run(`SELECT public.tld_fleet_review('boat', '00000000-0000-4000-8000-000000000000', 'approved', 'ok')`),
    );
    assertRejected(out, '23514', 'fleet review target type is invalid');
  });
});

test('38: a failed fleet review inserts zero trail rows', async () => {
  await scoped(async () => {
    const ops = await mkUser('ops_admin');
    const driver = await mkUser('driver');
    const vehicle = await mkVehicle(driver, 'retired');
    const before = await query<{ n: number }>(`SELECT count(*)::int AS n FROM public.staff_review_events`);
    const out = await asClient(ops, 'authenticated', () =>
      run(`SELECT public.tld_fleet_review('vehicle', $1, 'approved', 'ok')`, [vehicle]),
    );
    assert.equal(out.error.code, '23514');
    const afterCount = await query<{ n: number }>(`SELECT count(*)::int AS n FROM public.staff_review_events`);
    assert.equal(afterCount[0]!.n, before[0]!.n);
  });
});

test('39: an anonymous caller is rejected before the role check', async () => {
  await scoped(async () => {
    const driver = await mkUser('driver');
    const kyc = await mkKyc(driver, 'pending');
    const out = await asUser(null, async () => {
      const call = kycCall(kyc, 'approved');
      return run(call.sql, call.params);
    });
    assertRejected(out, '42501', 'staff review requires an authenticated user');
  });
});

test('40: a suspended super_admin cannot review', async () => {
  await scoped(async () => {
    const admin = await mkUser('super_admin', 'suspended');
    const driver = await mkUser('driver');
    const kyc = await mkKyc(driver, 'pending');
    const out = await asClient(admin, 'authenticated', async () => {
      const call = kycCall(kyc, 'approved');
      return run(call.sql, call.params);
    });
    assertRejected(out, '42501', 'staff role is required to review records');
  });
});

test('41: the fleet RPC returns the documented jsonb body', async () => {
  await scoped(async () => {
    const ops = await mkUser('ops_admin');
    const driver = await mkUser('driver');
    const vehicle = await mkVehicle(driver);
    const out = await asClient(ops, 'authenticated', () =>
      run(`SELECT public.tld_fleet_review('vehicle', $1, 'approved', 'body check') AS out`, [vehicle]),
    );
    const body = out.rows[0]!.out as Record<string, unknown>;
    assert.equal(body.targetType, 'vehicle');
    assert.equal(body.id, vehicle);
    assert.equal(body.status, 'approved');
    assert.equal(body.documentsVerified, true);
    assert.equal(body.reviewedBy, ops);
    assert.ok(body.reviewedAt);
    assert.equal(body.reviewNote, 'body check');
  });
});

test('42: the trail is readable by every staff role but not by a driver', async () => {
  await scoped(async () => {
    const ops = await mkUser('ops_admin');
    const driver = await mkUser('driver');
    const kyc = await mkKyc(driver, 'pending');
    await asClient(ops, 'authenticated', async () => {
      const call = kycCall(kyc, 'approved');
      await run(call.sql, call.params);
    });
    for (const role of ['super_admin', 'ops_admin', 'finance_admin', 'dispute_arbitrator']) {
      const staff = await mkUser(role);
      const rows = await asClient(staff, 'authenticated', () =>
        run(`SELECT count(*)::int AS n FROM public.staff_review_events`),
      );
      assert.equal(rows.error.code, undefined, `${role}: ${rows.error.message}`);
      assert.ok(Number(rows.rows[0]!.n) >= 1, `${role} must see the trail`);
    }
    const rows = await asClient(driver, 'authenticated', () =>
      run(`SELECT count(*)::int AS n FROM public.staff_review_events`),
    );
    assert.equal(rows.error.code, undefined, 'RLS filters rather than raising');
    assert.equal(Number(rows.rows[0]!.n), 0, 'a driver sees none of the trail');
  });
});

test('43: the trail rejects an unknown target type at the table', async () => {
  await scoped(async () => {
    const out = await run(
      `INSERT INTO public.staff_review_events (target_type, target_id, actor_id, decision, status_before, status_after, reason)
       VALUES ('boat', gen_random_uuid(), gen_random_uuid(), 'approved', 'a', 'b', 'c')`,
    );
    assert.equal(out.error.code, '23514', 'the target_type check is evaluated first');
    const out2 = await run(
      `INSERT INTO public.staff_review_events (target_type, target_id, actor_id, decision, status_before, status_after, reason)
       VALUES ('boat', gen_random_uuid(), '00000000-0000-4000-8000-000000000000', 'approved', 'a', 'b', 'c')`,
    );
    assert.equal(out2.error.code, '23514');
    const actor = await mkUser('ops_admin');
    const out3 = await run(
      `INSERT INTO public.staff_review_events (target_type, target_id, actor_id, decision, status_before, status_after, reason)
       VALUES ('boat', gen_random_uuid(), $1, 'approved', 'a', 'b', 'c')`,
      [actor],
    );
    assert.equal(out3.error.code, '23514', 'with a real actor the target_type check is the one that fires');
  });
});

test('44: needs_changes is refused for KYC and accepted for fleet', async () => {
  await scoped(async () => {
    const ops = await mkUser('ops_admin');
    const driver = await mkUser('driver');
    const kyc = await mkKyc(driver, 'pending');
    const out = await asClient(ops, 'authenticated', async () => {
      const call = kycCall(kyc, 'needs_changes');
      return run(call.sql, call.params);
    });
    assertRejected(out, '23514', 'kyc review decision is invalid');
    const vehicle = await mkVehicle(driver);
    const ok = await asClient(ops, 'authenticated', () =>
      run(`SELECT public.tld_fleet_review('vehicle', $1, 'needs_changes', 'again') AS out`, [vehicle]),
    );
    assert.equal(ok.error.code, undefined, ok.error.message);
  });
});

test('45: #23 adds exactly one table and no enum', async () => {
  const tables = await query<{ n: number }>(
    `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema='public' AND table_name='staff_review_events'`,
  );
  assert.equal(tables[0]!.n, 1);
  const enums = await query<{ n: number }>(
    `SELECT count(*)::int AS n FROM pg_type t JOIN pg_enum e ON e.enumtypid=t.oid WHERE t.typname='staff_review_decision'`,
  );
  assert.equal(enums[0]!.n, 0, 'no new enum was created');
});
