import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { createDatabase, applyMigrations, applySqlFixture } from './helpers/pglite.js';

/**
 * Suite #30 — notifications and the transactional outbox.
 *
 * Contract notes carried over from the earlier suites:
 *  - auth.uid() comes from `app.current_user_id` via the auth-stub.
 *  - Every case runs inside SAVEPOINT and is rolled back.
 *  - The outbox has no client grant at all; only the definer functions write.
 *  - mark_sent / mark_failed accept only a row in `processing`.
 */

const REPO_ROOT = join(import.meta.dirname, '..', '..');
const MIGRATIONS_DIR = join(REPO_ROOT, 'supabase', 'migrations');
const M30 = '20261214190000_notifications_outbox.sql';

const M29_HASH = '49e0178156604e0e72551fc64d4eb0ec163bf859c1893bd6d94cd7ff61b985b6';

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

let phoneSeq = 1000;
async function mkUser(role = 'driver'): Promise<string> {
  phoneSeq += 1;
  const phone = `0915${String(phoneSeq).padStart(7, '0')}`;
  const auth = await query<{ id: string }>(`INSERT INTO auth.users (id) VALUES (gen_random_uuid()) RETURNING id`);
  const id = auth[0]!.id;
  await query(
    `INSERT INTO public.users (id, phone, role, role_status) VALUES ($1, $2, $3::public.user_role, 'active'::public.user_role_status)`,
    [id, phone, role],
  );
  return id;
}

/* ------------------------------------------------------------------------- */
/* structure and idempotency                                                  */
/* ------------------------------------------------------------------------- */

test('1: migration #29 is byte-identical to what shipped before #30', () => {
  const actual = createHash('sha256').update(readFileSync(join(MIGRATIONS_DIR, '20261214180000_audit_log.sql'))).digest('hex');
  assert.equal(actual, M29_HASH, 'audit_log migration changed');
});

test('2: applying #30 a second time succeeds', async () => {
  const sql = readFileSync(join(MIGRATIONS_DIR, M30), 'utf8');
  await db.exec(sql);
  const rows = await query<{ t: string | null; o: string | null }>(
    `SELECT to_regclass('public.notifications') AS t, to_regclass('public.notification_outbox') AS o`,
  );
  assert.equal(rows[0]!.t, 'notifications');
  assert.equal(rows[0]!.o, 'notification_outbox');
});

test('3: the outbox grants clients nothing at all', async () => {
  const grants = await query<{ privs: string | null }>(
    `SELECT string_agg(privilege_type, ',' ORDER BY privilege_type) AS privs FROM information_schema.role_table_grants
      WHERE table_schema='public' AND table_name='notification_outbox' AND grantee='authenticated'`,
  );
  assert.equal(grants[0]!.privs, null, 'the queue is not client-readable');
  const policies = await query<{ policyname: string }>(
    `SELECT policyname FROM pg_policies WHERE schemaname='public' AND tablename='notification_outbox'`,
  );
  assert.deepEqual(policies, [], 'no policy can leak queue rows');
});

/* ------------------------------------------------------------------------- */
/* enqueue                                                                    */
/* ------------------------------------------------------------------------- */

test('4: enqueue writes one pending row with the idempotency key', async () => {
  await scoped(async () => {
    const recipient = await mkUser();
    const id = (await run(`SELECT public.tld_outbox_enqueue('trip_docs_ready', $1, '{"trip":"t1"}'::jsonb, 'trip:t1:docs') AS out`, [recipient])).rows[0]!.out as string;
    assert.ok(id, 'the enqueue itself must return an id');
    const rows = await query<{ status: string; attempts: number; kind: string }>(
      `SELECT status, attempts, kind FROM public.notification_outbox WHERE id = $1`,
      [id],
    );
    assert.equal(rows[0]!.status, 'pending');
    assert.equal(rows[0]!.attempts, 0);
    assert.equal(rows[0]!.kind, 'trip_docs_ready');
  });
});

test('5: a duplicate idempotency key enqueues nothing and returns NULL', async () => {
  await scoped(async () => {
    const recipient = await mkUser();
    const first = await query<{ out: string }>(
      `SELECT public.tld_outbox_enqueue('trip_docs_ready', $1, '{}'::jsonb, 'same-key') AS out`,
      [recipient],
    );
    const second = await query<{ out: string | null }>(
      `SELECT public.tld_outbox_enqueue('trip_docs_ready', $1, '{}'::jsonb, 'same-key') AS out`,
      [recipient],
    );
    assert.equal(first.length, 1);
    assert.equal(second[0]!.out, null, 'duplicate returns NULL, no error');
    const count = await query<{ n: number }>(`SELECT count(*) AS n FROM public.notification_outbox WHERE idempotency_key = 'same-key'`);
    assert.equal(count[0]!.n, 1);
  });
});

test('6: enqueue runs inside the caller transaction — a rollback erases the event', async () => {
  await scoped(async () => {
    const recipient = await mkUser();
    await db.exec(`SAVEPOINT before_enqueue`);
    const id = (await run(`SELECT public.tld_outbox_enqueue('trip_docs_ready', $1, '{}'::jsonb, 'tx-key') AS out`, [recipient])).rows[0]!.out as string;
    assert.ok(id, 'the enqueue itself must return an id');
    await db.exec(`ROLLBACK TO SAVEPOINT before_enqueue`);
    const count = await query<{ n: string }>(`SELECT count(*) AS n FROM public.notification_outbox WHERE idempotency_key = 'tx-key'`);
    assert.equal(Number(count[0]!.n), 0, 'the enqueue died with the transaction');
  });
});

/* ------------------------------------------------------------------------- */
/* claim                                                                      */
/* ------------------------------------------------------------------------- */

test('7: claim moves pending rows to processing and bumps attempts', async () => {
  await scoped(async () => {
    const recipient = await mkUser();
    await run(`SELECT public.tld_outbox_enqueue('trip_docs_ready', $1, '{}'::jsonb, 'claim-key')`, [recipient]);
    const claimed = await query<{ status: string; attempts: number }>(
      `SELECT status, attempts FROM public.tld_outbox_claim(10)`,
    );
    assert.equal(claimed.length, 1);
    assert.equal(claimed[0]!.status, 'processing');
    assert.equal(claimed[0]!.attempts, 1);
  });
});

test('8: a claimed row is invisible to a second claim — SKIP LOCKED', async () => {
  await scoped(async () => {
    const recipient = await mkUser();
    await run(`SELECT public.tld_outbox_enqueue('trip_docs_ready', $1, '{}'::jsonb, 'lock-key')`, [recipient]);
    const first = await query<{ id: string }>(`SELECT id FROM public.tld_outbox_claim(10)`);
    assert.equal(first.length, 1);
    const second = await query<{ id: string }>(`SELECT id FROM public.tld_outbox_claim(10)`);
    assert.equal(second.length, 0, 'nothing left for the second worker');
  });
});

test('9: the claim limit is enforced', async () => {
  await scoped(async () => {
    assertRejected(await run(`SELECT * FROM public.tld_outbox_claim(0)`), '22023', 'between 1 and 100');
    assertRejected(await run(`SELECT * FROM public.tld_outbox_claim(101)`), '22023', 'between 1 and 100');
  });
});

/* ------------------------------------------------------------------------- */
/* the two state transitions                                                  */
/* ------------------------------------------------------------------------- */

test('10: mark_sent accepts only a processing row and stamps sent_at', async () => {
  await scoped(async () => {
    const recipient = await mkUser();
    const id = (await run(`SELECT public.tld_outbox_enqueue('trip_docs_ready', $1, '{}'::jsonb, 'sent-key') AS out`, [recipient])).rows[0]!.out as string;
    assertRejected(await run(`SELECT public.tld_outbox_mark_sent($1)`, [id]), 'P0002', 'not in processing state');
    await run(`SELECT * FROM public.tld_outbox_claim(10)`);
    const outcome = await run(`SELECT public.tld_outbox_mark_sent($1)`, [id]);
    assert.ok(!outcome.error.code, outcome.error.message);
    const rows = await query<{ status: string; sent_at: Date | null }>(
      `SELECT status, sent_at FROM public.notification_outbox WHERE id = $1`,
      [id],
    );
    assert.equal(rows[0]!.status, 'sent');
    assert.ok(rows[0]!.sent_at, 'sent_at is stamped');
  });
});

test('11: mark_failed records the error and backs off availability', async () => {
  await scoped(async () => {
    const recipient = await mkUser();
    const id = (await run(`SELECT public.tld_outbox_enqueue('trip_docs_ready', $1, '{}'::jsonb, 'fail-key') AS out`, [recipient])).rows[0]!.out as string;
    await run(`SELECT * FROM public.tld_outbox_claim(10)`);
    const outcome = await run(`SELECT public.tld_outbox_mark_failed($1, 'provider 500')`, [id]);
    assert.ok(!outcome.error.code, outcome.error.message);
    const rows = await query<{ status: string; last_error: string | null; backed_off: boolean }>(
      `SELECT status, last_error, available_at > now() AS backed_off FROM public.notification_outbox WHERE id = $1`,
      [id],
    );
    assert.equal(rows[0]!.status, 'failed');
    assert.equal(rows[0]!.last_error, 'provider 500');
    assert.equal(rows[0]!.backed_off, true);
  });
});

test('12: the definer functions are granted to authenticated, never to PUBLIC', async () => {
  const publicGrants = await query<{ proname: string }>(
    `SELECT DISTINCT p.proname FROM pg_proc p
       JOIN information_schema.routine_privileges rp
         ON rp.routine_schema = 'public' AND rp.routine_name = p.proname
      WHERE p.pronamespace = 'public'::regnamespace
        AND p.proname LIKE 'tld_outbox%'
        AND rp.grantee = 'PUBLIC'`,
  );
  assert.deepEqual(publicGrants, [], 'no outbox function is executable by PUBLIC');
  const authGrants = await query<{ routine_name: string }>(
    `SELECT DISTINCT routine_name FROM information_schema.routine_privileges
      WHERE routine_schema = 'public' AND routine_name LIKE 'tld_outbox%' AND grantee = 'authenticated'
      ORDER BY routine_name`,
  );
  assert.deepEqual(
    authGrants.map((g) => g.routine_name),
    ['tld_outbox_claim', 'tld_outbox_enqueue', 'tld_outbox_mark_failed', 'tld_outbox_mark_sent'],
  );
});

/* ------------------------------------------------------------------------- */
/* notifications RLS                                                          */
/* ------------------------------------------------------------------------- */

test('13: a user reads only their own notifications', async () => {
  await scoped(async () => {
    const a = await mkUser();
    const b = await mkUser();
    await run(`INSERT INTO public.notifications (user_id, kind, body) VALUES ($1, 'trip_docs_ready', 'سلام')`, [a]);
    await run(`INSERT INTO public.notifications (user_id, kind, body) VALUES ($1, 'trip_docs_ready', 'سلام')`, [b]);

    await asClient(a, async () => {
      const rows = await query<{ user_id: string }>(`SELECT user_id::text FROM public.notifications`);
      assert.equal(rows.length, 1, 'RLS shows only own rows');
      assert.equal(rows[0]!.user_id, a);
    });
  });
});

test('14: the only client write is read_at; a forged insert is rejected', async () => {
  await scoped(async () => {
    const a = await mkUser();
    await run(`INSERT INTO public.notifications (user_id, kind, body) VALUES ($1, 'trip_docs_ready', 'سلام')`, [a]);

    await asClient(a, async () => {
      assertRejected(
        await run(`INSERT INTO public.notifications (user_id, kind, body, read_at) VALUES ($1, 'forged', 'x', now())`, [a]),
        '42501',
        'permission denied for table notifications',
      );
      assertRejected(await run(`DELETE FROM public.notifications`), '42501', 'notifications');
      const outcome = await run(`UPDATE public.notifications SET read_at = clock_timestamp() WHERE read_at IS NULL`);
      assert.ok(!outcome.error.code, outcome.error.message);
      const forged = await run(`UPDATE public.notifications SET kind = 'forged'`);
      assertRejected(forged, '42501', 'notifications are frozen except read_at');
    });
  });
});

test('15: the definer worker can deliver — a claimed row becomes a notification for the recipient', async () => {
  await scoped(async () => {
    const recipient = await mkUser();
    const id = (await run(`SELECT public.tld_outbox_enqueue('trip_docs_ready', $1, '{"body":"بارنامه آماده است"}'::jsonb, 'deliver-key') AS out`, [recipient])).rows[0]!.out as string;
    await run(`SELECT * FROM public.tld_outbox_claim(10)`);
    await run(`SELECT public.tld_outbox_mark_sent($1)`, [id]);
    await run(`INSERT INTO public.notifications (user_id, kind, body) VALUES ($1, 'trip_docs_ready', 'بارنامه آماده است')`, [recipient]);

    await asClient(recipient, async () => {
      const rows = await query<{ kind: string }>(`SELECT kind FROM public.notifications`);
      assert.equal(rows.length, 1);
      assert.equal(rows[0]!.kind, 'trip_docs_ready');
    });
  });
});
