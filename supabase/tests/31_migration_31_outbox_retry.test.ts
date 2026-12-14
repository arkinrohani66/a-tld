import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { createDatabase, applyMigrations, applySqlFixture } from './helpers/pglite.js';

/**
 * Suite #31 — the outbox retry path.
 *
 * #30 sent every failed dispatch to `failed` while `claim` reads only
 * `pending`, so a transient error was permanent and the backoff was dead.
 * #31 keeps the row `pending` (with the five minute backoff) until five
 * attempts are spent, and only then parks it as `failed`.
 *
 * #30 is committed and hash-frozen; this suite pins its bytes and never
 * touches it. Each case runs in its own transaction and rolls back.
 */

const REPO_ROOT = join(import.meta.dirname, '..', '..');
const MIGRATIONS_DIR = join(REPO_ROOT, 'supabase', 'migrations');
const M30 = '20261214190000_notifications_outbox.sql';
const M31 = '20261214200000_outbox_retry.sql';

const M30_HASH = '4681f87abb3e8c38f11b39a4f59a5dd8d1facd6eea195ca41e0bbf9696903443';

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
  error: { code?: string; message?: string };
}

async function run(sql: string, params: unknown[] = []): Promise<Outcome> {
  savepointSeq += 1;
  const sp = `stmt_${savepointSeq}`;
  await db.exec(`SAVEPOINT ${sp}`);
  try {
    const result = await db.query(sql, params);
    await db.exec(`RELEASE SAVEPOINT ${sp}`);
    return { rows: (result.rows ?? []) as Record<string, unknown>[], error: {} };
  } catch (caught) {
    await db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
    await db.exec(`RELEASE SAVEPOINT ${sp}`);
    const pgError = caught as { code?: string; message?: string };
    return { rows: [], error: { code: pgError.code, message: pgError.message } };
  }
}

/** One transaction per case: SAVEPOINT needs it, and the rollback keeps the database clean. */
async function inTx(body: () => Promise<void>): Promise<void> {
  await db.exec('BEGIN');
  try {
    await body();
  } finally {
    await db.exec('ROLLBACK');
  }
}

let phoneSeq = 2000;
async function mkUser(): Promise<string> {
  phoneSeq += 1;
  const phone = `0916${String(phoneSeq).padStart(7, '0')}`;
  const auth = await query<{ id: string }>(`INSERT INTO auth.users (id) VALUES (gen_random_uuid()) RETURNING id`);
  const id = auth[0]!.id;
  await query(
    `INSERT INTO public.users (id, phone, role, role_status) VALUES ($1, $2, 'driver'::public.user_role, 'active'::public.user_role_status)`,
    [id, phone],
  );
  return id;
}

async function enqueue(recipient: string, key: string): Promise<string> {
  const out = await run(
    `SELECT public.tld_outbox_enqueue('trip_docs_ready', $1, '{"body":"ready"}'::jsonb, $2) AS out`,
    [recipient, key],
  );
  return out.rows[0]!.out as string;
}

interface RowState {
  status: string;
  attempts: number;
  last_error: string | null;
  claimed_at: string | null;
  available_in_minutes: number;
}

async function state(id: string): Promise<RowState> {
  const rows = await query<RowState>(
    `SELECT status, attempts, last_error, claimed_at,
            EXTRACT(EPOCH FROM (available_at - now())) / 60 AS available_in_minutes
     FROM public.notification_outbox WHERE id = $1`,
    [id],
  );
  return rows[0]!;
}

/** Claims once by id, so other pending rows in the shared database never interfere. */
async function claimOne(id: string): Promise<void> {
  const rows = await query<{ id: string }>(`SELECT id FROM public.tld_outbox_claim(100)`);
  assert.ok(
    rows.some((row) => row.id === id),
    'the row under test was not in this claim round',
  );
}

async function spendAttempts(id: string, times: number): Promise<void> {
  for (let attempt = 0; attempt < times; attempt += 1) {
    await db.query(`UPDATE public.notification_outbox SET available_at = now() WHERE id = $1`, [id]);
    await claimOne(id);
    await run(`SELECT public.tld_outbox_mark_failed($1, 'provider timeout')`, [id]);
  }
}

/* ------------------------------------------------------------------------- */
/* structure                                                                  */
/* ------------------------------------------------------------------------- */

test('1: migration #30 is byte-identical to what shipped before #31', () => {
  const actual = createHash('sha256').update(readFileSync(join(MIGRATIONS_DIR, M30))).digest('hex');
  assert.equal(actual, M30_HASH, 'notifications_outbox migration changed');
});

test('2: #31 comes after #30 in the migration set and applies a second time unchanged', async () => {
  const names = readdirSync(MIGRATIONS_DIR).filter((name) => name.endsWith('.sql')).sort();
  assert.ok(names.includes(M30), 'migration #30 is missing');
  assert.ok(names.includes(M31), 'migration #31 is missing');
  assert.ok(names.indexOf(M31) > names.indexOf(M30), '#31 must come after #30');

  const sql = readFileSync(join(MIGRATIONS_DIR, M31), 'utf8');
  await db.exec(sql);
  const fn = await query<{ prosrc: string }>(
    `SELECT prosrc FROM pg_proc WHERE proname = 'tld_outbox_mark_failed'`,
  );
  assert.equal(fn.length, 1);
  assert.ok(fn[0]!.prosrc.includes("'pending'"), 'the redefinition returns rows to pending');
});

test('3: the function is still definer-owned and callable only by authenticated', async () => {
  const rows = await query<{ prosecdef: boolean; grants: string | null }>(
    `SELECT p.prosecdef,
            (SELECT string_agg(DISTINCT grantee, ',' ORDER BY grantee)
             FROM information_schema.routine_privileges rp
             WHERE rp.routine_name = p.proname) AS grants
     FROM pg_proc p WHERE p.proname = 'tld_outbox_mark_failed'`,
  );
  assert.equal(rows[0]!.prosecdef, true);
  assert.ok(rows[0]!.grants !== null && rows[0]!.grants.includes('authenticated'));
});

/* ------------------------------------------------------------------------- */
/* retry behaviour                                                            */
/* ------------------------------------------------------------------------- */

test('4: a failed dispatch goes back to pending with the five minute backoff', async () => {
  await inTx(async () => {
    const user = await mkUser();
    const id = await enqueue(user, 'retry-1');
    await claimOne(id);
    const out = await run(`SELECT public.tld_outbox_mark_failed($1, 'provider timeout')`, [id]);
    assert.equal(out.error.code, undefined, `mark_failed raised ${out.error.message}`);

    const row = await state(id);
    assert.equal(row.status, 'pending');
    assert.equal(row.last_error, 'provider timeout');
    assert.equal(row.claimed_at, null);
    assert.ok(row.available_in_minutes >= 4.9 && row.available_in_minutes <= 5.1, `backoff was ${row.available_in_minutes} minutes`);
  });
});

test('5: a retried row is not claimed before its backoff and is claimed after it', async () => {
  await inTx(async () => {
    const user = await mkUser();
    const id = await enqueue(user, 'retry-2');
    await claimOne(id);
    await run(`SELECT public.tld_outbox_mark_failed($1, 'timeout')`, [id]);

    const early = await query<{ id: string }>(`SELECT id FROM public.tld_outbox_claim(100)`);
    assert.ok(!early.some((row) => row.id === id), 'a row inside its backoff was claimed');

    await db.query(`UPDATE public.notification_outbox SET available_at = now() WHERE id = $1`, [id]);
    const later = await query<{ id: string }>(`SELECT id FROM public.tld_outbox_claim(100)`);
    assert.ok(later.some((row) => row.id === id), 'the row was not claimable after the backoff');
    assert.equal((await state(id)).status, 'processing');
  });
});

test('6: five failed attempts park the row as failed, and nothing claims it again', async () => {
  await inTx(async () => {
    const user = await mkUser();
    const id = await enqueue(user, 'retry-3');

    await spendAttempts(id, 5);

    const row = await state(id);
    assert.equal(row.status, 'failed');
    assert.equal(row.attempts, 5);
    assert.equal(row.last_error, 'provider timeout');

    await db.query(`UPDATE public.notification_outbox SET available_at = now() WHERE id = $1`, [id]);
    const again = await query<{ id: string }>(`SELECT id FROM public.tld_outbox_claim(100)`);
    assert.ok(!again.some((candidate) => candidate.id === id), 'an exhausted row was claimed again');
  });
});

test('7: four failures are still pending, so the fifth is what makes it final', async () => {
  await inTx(async () => {
    const user = await mkUser();
    const id = await enqueue(user, 'retry-4');

    await spendAttempts(id, 4);
    assert.equal((await state(id)).status, 'pending');
    assert.equal((await state(id)).attempts, 4);

    await db.query(`UPDATE public.notification_outbox SET available_at = now() WHERE id = $1`, [id]);
    await claimOne(id);
    await run(`SELECT public.tld_outbox_mark_failed($1, 'timeout')`, [id]);
    assert.equal((await state(id)).status, 'failed');
  });
});

test('8: mark_sent is unchanged by the retry redefinition', async () => {
  await inTx(async () => {
    const user = await mkUser();
    const id = await enqueue(user, 'retry-5');
    await claimOne(id);
    await run(`SELECT public.tld_outbox_mark_sent($1)`, [id]);
    assert.equal((await state(id)).status, 'sent');
  });
});

test('9: mark_failed still refuses a row that is not processing', async () => {
  await inTx(async () => {
    const user = await mkUser();
    const id = await enqueue(user, 'retry-6');
    const out = await run(`SELECT public.tld_outbox_mark_failed($1, 'too early')`, [id]);
    assert.equal(out.error.code, 'P0002');
    assert.equal((await state(id)).status, 'pending');
  });
});

test('10: a client role still cannot reach the outbox directly', async () => {
  await inTx(async () => {
    const user = await mkUser();
    await db.query(`SELECT set_config('app.current_user_id', $1, false)`, [user]);
    await db.exec('SET LOCAL ROLE authenticated');
    try {
      const out = await run(`SELECT * FROM public.notification_outbox LIMIT 1`);
      assert.equal(out.error.code, '42501');
    } finally {
      await db.exec('RESET ROLE');
      await db.query(`SELECT set_config('app.current_user_id', '', false)`);
    }
  });
});
