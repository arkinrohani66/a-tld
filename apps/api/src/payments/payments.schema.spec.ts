import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, test } from 'node:test';

import { PGlite } from '@electric-sql/pglite';
import { citext } from '@electric-sql/pglite/contrib/citext';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';

import { ESCROW_COLUMNS } from './payments.contract.js';

/**
 * The payments DTO against the live catalog of Migration #22.
 *
 * This is the only place in the API that applies the migrations, so a column
 * renamed or dropped by a later migration fails here instead of in production.
 * engine: local in-process PGlite/WASM — the auth schema is a stub, not real
 * Supabase auth.
 */

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..', '..', '..');
const migrationsDir = join(repoRoot, 'supabase', 'migrations');
const authStub = join(repoRoot, 'supabase', 'tests', 'helpers', 'auth-stub.sql');

let db: PGlite;

before(async () => {
  db = new PGlite({ extensions: { citext, pgcrypto } });
  await db.waitReady;
  await db.exec(readFileSync(authStub, 'utf8'));

  const names = readdirSync(migrationsDir)
    .filter((entry) => entry.endsWith('.sql'))
    .sort();

  for (const name of names) {
    await db.exec(readFileSync(join(migrationsDir, name), 'utf8'));
  }
});

after(async () => {
  await db.close();
});

async function rows<T extends Record<string, unknown>>(sql: string): Promise<T[]> {
  const result = await db.query<T>(sql);
  return (result.rows ?? []) as T[];
}

async function column(sql: string): Promise<string> {
  const [row] = await rows(sql);
  const value = row ? Object.values(row)[0] : '';

  return value === null || value === undefined ? '' : String(value);
}

describe('psp_events', () => {
  test('the table exists with the nine documented columns', async () => {
    const present = await rows<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'psp_events' ORDER BY ordinal_position`,
    );
    assert.deepEqual(
      present.map((row) => row.column_name),
      ['id', 'event_id', 'event_type', 'payload', 'signature_ok', 'received_at', 'processed_at', 'escrow_id', 'trip_id'],
    );
  });

  test('event_id is unique', async () => {
    assert.equal(
      await column(
        `SELECT count(*) FROM pg_constraint
          WHERE conrelid = 'public.psp_events'::regclass AND conname = 'psp_events_event_id_key'`,
      ),
      '1',
    );
  });

  test('row level security is on and the client holds SELECT only', async () => {
    assert.equal(await column(`SELECT relrowsecurity FROM pg_class WHERE oid = 'public.psp_events'::regclass`), 'true');
    assert.equal(
      await column(
        `SELECT string_agg(privilege_type, ',' ORDER BY privilege_type)
           FROM information_schema.role_table_grants
          WHERE table_name = 'psp_events' AND grantee = 'authenticated'`,
      ),
      'SELECT',
    );
  });

  test('the append-only guard is installed', async () => {
    assert.equal(
      await column(
        `SELECT count(*) FROM pg_trigger
          WHERE tgrelid = 'public.psp_events'::regclass AND tgname = 'tld_psp_events_guard_append_only'`,
      ),
      '1',
    );
  });

  test('the five event types are the table check', async () => {
    const check = await rows<{ def: string }>(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conrelid = 'public.psp_events'::regclass AND conname = 'psp_events_event_type_check'`,
    );
    const def = check[0]?.def ?? '';

    for (const type of ['payment_received', 'trip_started', 'trip_delivered', 'trip_disputed', 'arbitration_ruling']) {
      assert.ok(def.includes(type), type);
    }
  });
});

describe('the webhook secret', () => {
  test('the table exists in tld_internal and starts empty', async () => {
    assert.equal(await column(`SELECT count(*)::int FROM tld_internal.psp_webhook_secrets`), '0');
  });

  test('an empty or short secret is refused by the table', async () => {
    for (const value of ['', 'short']) {
      await assert.rejects(
        db.query(`INSERT INTO tld_internal.psp_webhook_secrets (secret) VALUES ($1)`, [value]),
        /psp_webhook_secrets_secret_check/u,
      );
    }
  });

  test('no client role is granted anything on the secret table', async () => {
    assert.equal(
      await column(
        `SELECT count(*) FROM information_schema.role_table_grants
          WHERE table_schema = 'tld_internal' AND table_name = 'psp_webhook_secrets'
            AND grantee IN ('authenticated','PUBLIC')`,
      ),
      '0',
    );
  });
});

describe('the functions', () => {
  test('the dispatcher is definer and PUBLIC-executable', async () => {
    assert.equal(
      await column(`SELECT prosecdef FROM pg_proc WHERE oid = 'public.tld_psp_event_record(text,text,bigint)'::regprocedure`),
      'true',
    );
    assert.equal(
      await column(`SELECT has_function_privilege('public', 'public.tld_psp_event_record(text,text,bigint)', 'EXECUTE')`),
      'true',
    );
  });

  test('the five edge functions are invoker and granted to no client', async () => {
    for (const signature of [
      'public.tld_escrow_fund(uuid,bigint)',
      'public.tld_escrow_lock(uuid)',
      'public.tld_escrow_dispute(uuid)',
      'public.tld_escrow_release(uuid)',
      'public.tld_escrow_refund(uuid)',
    ]) {
      assert.equal(await column(`SELECT prosecdef FROM pg_proc WHERE oid = '${signature}'::regprocedure`), 'false', signature);
      assert.equal(
        await column(`SELECT has_function_privilege('public', '${signature}', 'EXECUTE')`),
        'false',
        signature,
      );
    }
  });
});

describe('the escrow DTO columns', () => {
  test('every selected column exists on public.escrows', async () => {
    const present = await rows<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'escrows'`,
    );
    const names = new Set(present.map((row) => row.column_name));

    for (const column of ESCROW_COLUMNS.split(',').map((part) => part.trim())) {
      assert.ok(names.has(column), `escrows.${column} must exist`);
    }
  });

  test('the escrow_status labels match the contract order', async () => {
    const labels = await rows<{ enumlabel: string }>(
      `SELECT enumlabel FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
        WHERE t.typname = 'escrow_status' ORDER BY enumsortorder`,
    );
    assert.deepEqual(
      labels.map((row) => row.enumlabel),
      ['pending', 'funded', 'locked_for_trip', 'released', 'refunded', 'disputed'],
    );
  });

  test('platform_config carries the two rates the snapshot reads', async () => {
    const present = await rows<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'platform_config'
          AND column_name IN ('platform_fee_bps','tax_bps') ORDER BY column_name`,
    );
    assert.deepEqual(present.map((row) => row.column_name), ['platform_fee_bps', 'tax_bps']);
  });
});
