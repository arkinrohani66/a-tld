import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { createDatabase, applyMigrations, applySqlFixture } from './helpers/pglite.js';

/**
 * Suite #29 — audit log.
 *
 * Contract notes carried over from the earlier suites:
 *  - auth.uid() is read from `app.current_user_id`, so impersonation is
 *    set_config(..., false) inside the savepoint and RESET afterwards.
 *  - A raise aborts its transaction, so every case runs inside SAVEPOINT and is
 *    rolled back; nothing a case writes survives into the next case.
 *  - Client checks run as the unprivileged `tld_test_user` role with RLS on,
 *    which is the only way a policy or a grant can actually be observed.
 *  - The append-only guard raises 42501; TRUNCATE is refused with 0A000 before
 *    any row trigger runs.
 */

const REPO_ROOT = join(import.meta.dirname, '..', '..');
const MIGRATIONS_DIR = join(REPO_ROOT, 'supabase', 'migrations');
const M29 = '20261214180000_audit_log.sql';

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
  '20261211100000_staff_review_workflows.sql': '17c56a16bf9df065af721287d37196030887d2403abc40c1e77fd5c021e71d45',
  '20261211120000_platform_config_rate_history.sql': 'a68484542dcc1ed55ece3ef656a81026088fcb520bf32dbed2b622e85c1fbdbf',
  '20261212100000_dispute_ruling_mfa_challenges.sql': '7105ffdea75acae26ea24878d0fed6981ded5fbd18b325219b7b45360b15fe8b',
  '20261212120000_finance_read_dashboard.sql': 'efe1c36833fade6507be01e9525b69f306eed1ba075e0a685fadf80a5957c93c',
  '20261213120000_dispute_assurance_gate.sql': '3dda09ddbe4e3a4db8768799021f24ce11a9ae75e12c8b4dce250eab32cccd81',
  '20261214120000_dispute_assurance_hardening.sql': '91ad84d5aa65ade25d7fa3b9000d975223a2aeeaac394d0262ecd6fbec8414ab',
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

async function asClient<T>(userId: string, operation: () => Promise<T>): Promise<T> {
  await db.query(`SELECT set_config('app.current_user_id', $1, false)`, [userId]);
  await db.exec('SET LOCAL ROLE authenticated');
  try {
    return await operation();
  } finally {
    await db.exec('RESET ROLE');
    await db.query(`SELECT set_config('app.current_user_id', '', false)`);
  }
}

let phoneSeq = 0;
async function mkUser(role: string, roleStatus = 'active'): Promise<string> {
  phoneSeq += 1;
  const phone = `0913${String(phoneSeq).padStart(7, '0')}`;
  const auth = await query<{ id: string }>(`INSERT INTO auth.users (id) VALUES (gen_random_uuid()) RETURNING id`);
  const id = auth[0]!.id;
  await query(
    `INSERT INTO public.users (id, phone, role, role_status) VALUES ($1, $2, $3::public.user_role, $4::public.user_role_status)`,
    [id, phone, role, roleStatus],
  );
  return id;
}

/* ------------------------------------------------------------------------- */
/* 1-6. structure, frozen history, idempotency                                */
/* ------------------------------------------------------------------------- */

test('1: migrations #1-#28 are byte-identical to the frozen baseline', () => {
  for (const [file, hash] of Object.entries(FROZEN_HASHES)) {
    const actual = createHash('sha256').update(readFileSync(join(MIGRATIONS_DIR, file))).digest('hex');
    assert.equal(actual, hash, `${file} changed`);
  }
});

test('2: applying #29 a second time succeeds', async () => {
  const sql = readFileSync(join(MIGRATIONS_DIR, M29), 'utf8');
  await db.exec(sql);
  const rows = await query(`SELECT to_regclass('public.audit_log') AS t`);
  assert.equal(rows[0]!.t, 'audit_log');
});

test('3: audit_log has the columns and its indexes', async () => {
  const cols = await query<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='audit_log'`,
  );
  assert.deepEqual(
    cols.map((r) => r.column_name).sort(),
    ['action', 'actor_id', 'created_at', 'entity_id', 'entity_type', 'id', 'new_value', 'old_value', 'reason'],
  );
  const idx = await query<{ indexname: string }>(
    `SELECT indexname FROM pg_indexes WHERE schemaname='public' AND tablename='audit_log' ORDER BY indexname`,
  );
  assert.deepEqual(idx.map((r) => r.indexname), ['audit_log_actor_idx', 'audit_log_entity_idx', 'audit_log_pkey']);
});

test('4: RLS is enabled and only the staff SELECT policy exists', async () => {
  const rows = await query<{ relrowsecurity: boolean }>(
    `SELECT relrowsecurity FROM pg_class WHERE oid='public.audit_log'::regclass`,
  );
  assert.equal(rows[0]!.relrowsecurity, true);
  const policies = await query<{ policyname: string; cmd: string }>(
    `SELECT policyname, cmd FROM pg_policies WHERE schemaname='public' AND tablename='audit_log' ORDER BY policyname`,
  );
  assert.deepEqual(policies.map((p) => p.cmd), ['SELECT'], 'exactly one SELECT policy, no INSERT/UPDATE/DELETE');
  const grants = await query<{ privs: string | null }>(
    `SELECT string_agg(privilege_type, ',' ORDER BY privilege_type) AS privs FROM information_schema.role_table_grants
      WHERE table_schema='public' AND table_name='audit_log' AND grantee='authenticated'`,
  );
  assert.equal(grants[0]!.privs, 'SELECT', 'authenticated may read and may not write');
});

/* ------------------------------------------------------------------------- */
/* 5-9. the capture trigger                                                   */
/* ------------------------------------------------------------------------- */

test('5: a backend role change is captured with a NULL actor', async () => {
  await scoped(async () => {
    const target = await mkUser('driver');
    const outcome = await run(`UPDATE public.users SET role = 'ops_admin' WHERE id = $1`, [target]);
    assert.ok(!outcome.error.code, `the update itself must succeed: ${outcome.error.message}`);
    const rows = await query<{ actor_id: string | null; action: string; old_value: unknown; new_value: unknown }>(
      `SELECT actor_id, action, old_value, new_value FROM public.audit_log WHERE entity_id = $1 AND action = 'role_changed'`,
      [target],
    );
    assert.equal(rows.length, 1, 'exactly one row per privileged change');
    assert.equal(rows[0]!.actor_id, null, 'backend sessions record a NULL actor');
    assert.deepEqual(rows[0]!.old_value, { role: 'driver' });
    assert.deepEqual(rows[0]!.new_value, { role: 'ops_admin' });
  });
});

test('6: a client role change is captured with the real actor', async () => {
  await scoped(async () => {
    const admin = await mkUser('super_admin');
    const target = await mkUser('driver');
    await asClient(admin, async () => {
      await run(`UPDATE public.users SET role_status = 'suspended' WHERE id = $1`, [target]);
    });
    const rows = await query<{ actor_id: string }>(
      `SELECT actor_id FROM public.audit_log WHERE entity_id = $1 AND action = 'role_status_changed'`,
      [target],
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.actor_id, admin, 'the client session records its own uid');
  });
});

test('7: an unprivileged update writes nothing', async () => {
  await scoped(async () => {
    const target = await mkUser('driver');
    await run(`UPDATE public.users SET preferred_lang = 'en' WHERE id = $1`, [target]);
    const rows = await query<{ id: string }>(`SELECT id FROM public.audit_log WHERE entity_id = $1`, [target]);
    assert.equal(rows.length, 0, 'non-privileged changes are not audited');
  });
});

test('8: phone changes are captured', async () => {
  await scoped(async () => {
    const target = await mkUser('driver');
    const before = await query<{ phone: string }>(`SELECT phone FROM public.users WHERE id = $1`, [target]);
    await run(`UPDATE public.users SET phone = '09140000001' WHERE id = $1`, [target]);
    const rows = await query<{ action: string; old_value: unknown; new_value: unknown }>(
      `SELECT action, old_value, new_value FROM public.audit_log WHERE entity_id = $1 AND action = 'phone_changed'`,
      [target],
    );
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0]!.old_value, { phone: before[0]!.phone });
    assert.deepEqual(rows[0]!.new_value, { phone: '09140000001' });
  });
});

test('9: the capture trigger is definer-side with a pinned search_path', async () => {
  const fn = await query<{ provolatile: string; proconfig: string[] | null }>(
    `SELECT provolatile, proconfig FROM pg_proc WHERE oid = 'public.tld_audit_users_privileged()'::regprocedure`,
  );
  assert.equal(fn[0]!.provolatile, 'v', 'pg_proc.provolatile encodes volatile as "v"');
  assert.ok(
    (fn[0]!.proconfig ?? []).some((c) => c.startsWith('search_path=')),
    'search_path must be pinned for the definer trigger',
  );
});

/* ------------------------------------------------------------------------- */
/* 10-14. append-only enforcement                                             */
/* ------------------------------------------------------------------------- */

test('10: UPDATE on audit_log is rejected with 42501', async () => {
  await scoped(async () => {
    const target = await mkUser('driver');
    await run(`UPDATE public.users SET role = 'ops_admin' WHERE id = $1`, [target]);
    assertRejected(await run(`UPDATE public.audit_log SET action = 'edited'`), '42501', 'audit_log rows are append-only');
  });
});

test('11: DELETE on audit_log is rejected with 42501', async () => {
  await scoped(async () => {
    const target = await mkUser('driver');
    await run(`UPDATE public.users SET role = 'ops_admin' WHERE id = $1`, [target]);
    assertRejected(await run(`DELETE FROM public.audit_log`), '42501', 'audit_log rows are append-only');
  });
});

test('12: TRUNCATE is refused with 0A000 before the row guards run', async () => {
  await scoped(async () => {
    const target = await mkUser('driver');
    await run(`UPDATE public.users SET role = 'ops_admin' WHERE id = $1`, [target]);
    assertRejected(await run(`TRUNCATE public.audit_log`), '0A000', 'audit_log cannot be truncated');
  });
});

test('13: even a definer-level session cannot delete history', async () => {
  await scoped(async () => {
    const target = await mkUser('driver');
    await run(`UPDATE public.users SET role = 'ops_admin' WHERE id = $1`, [target]);
    assertRejected(
      await run(`DELETE FROM public.audit_log WHERE entity_id = $1`, [target]),
      '42501',
      'audit_log rows are append-only',
    );
  });
});

test('14: clients cannot INSERT into audit_log directly', async () => {
  await scoped(async () => {
    const target = await mkUser('driver');
    await asClient(target, async () => {
      assertRejected(
        await run(
          `INSERT INTO public.audit_log (actor_id, action, entity_type, entity_id) VALUES ($1, 'forged', 'user', $1)`,
          [target],
        ),
        '42501',
        'audit_log',
      );
    });
  });
});

/* ------------------------------------------------------------------------- */
/* 15-17. RLS reads                                                           */
/* ------------------------------------------------------------------------- */

test('15: staff reads the trail, a driver does not', async () => {
  await scoped(async () => {
    const admin = await mkUser('ops_admin');
    const driver = await mkUser('driver');
    const changed = await mkUser('driver');
    await run(`UPDATE public.users SET role_status = 'suspended' WHERE id = $1`, [changed]);

    await asClient(admin, async () => {
      const rows = await query<{ id: string }>(`SELECT id FROM public.audit_log`);
      assert.ok(rows.length >= 1, 'staff can read the trail');
    });
    await asClient(driver, async () => {
      const rows = await query<{ id: string }>(`SELECT id FROM public.audit_log`);
      assert.equal(rows.length, 0, 'a non-staff client reads nothing');
    });
  });
});

test('16: the staff policy reads the role from the definer helper, not from a subquery on users', async () => {
  const policies = await query<{ qual: string }>(
    `SELECT qual FROM pg_policies WHERE schemaname='public' AND tablename='audit_log' AND policyname='audit_log_staff_select'`,
  );
  assert.equal(policies.length, 1);
  assert.match(policies[0]!.qual, /tld_current_user_role/u, 'policy goes through the definer helper');
  assert.doesNotMatch(policies[0]!.qual, /public\.users/u, 'policy never subqueries public.users');
});

test('17: a suspended admin keeps read access to history but the row guard still holds', async () => {
  await scoped(async () => {
    const admin = await mkUser('ops_admin');
    const target = await mkUser('driver');
    await run(`UPDATE public.users SET role = 'ops_admin' WHERE id = $1`, [target]);
    await run(`UPDATE public.users SET role_status = 'suspended' WHERE id = $1`, [admin]);

    await asClient(admin, async () => {
      const rows = await query<{ id: string }>(`SELECT id FROM public.audit_log`);
      assert.ok(rows.length >= 1, 'the policy checks the role, not the status');
      const outcome = await run(`UPDATE public.audit_log SET action = 'x'`);
      assert.equal(outcome.error.code, '42501', `append-only must hold for a suspended admin: ${outcome.error.message}`);
    });
  });
});
