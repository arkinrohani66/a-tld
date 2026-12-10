import 'reflect-metadata';

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';

import { PGlite } from '@electric-sql/pglite';
import { citext } from '@electric-sql/pglite/contrib/citext';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { DEFAULT_FEE_CONFIG } from '@tld/contracts';

import {
  CONFIRMATION_COLUMNS,
  DELIVERY_TRIP_COLUMNS,
  RULING_COLUMNS,
} from './delivery.contract.js';
import { ARBITRATION_DECISIONS, CONFIRMATION_DECISIONS } from './delivery.validation.js';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..', '..', '..');
const migrationsDir = join(repoRoot, 'supabase', 'migrations');
const authStub = join(repoRoot, 'supabase', 'tests', 'helpers', 'auth-stub.sql');

/** The type every selected column must keep for the DTO to stay honest. */
const COLUMN_TYPES = {
  electronic_confirmations: {
    id: 'uuid',
    trip_id: 'uuid',
    decision: 'text',
    content_hash: 'text',
    document_hashes: 'ARRAY',
    confirmed_by: 'uuid',
    confirmed_at: 'timestamp with time zone',
  },
  arbitration_rulings: {
    id: 'uuid',
    trip_id: 'uuid',
    ruling: 'text',
    reason: 'text',
    ruled_by: 'uuid',
    ruled_at: 'timestamp with time zone',
  },
  trips: {
    id: 'uuid',
    trip_status: 'USER-DEFINED',
    completed_at: 'timestamp with time zone',
    disputed_at: 'timestamp with time zone',
    dispute_reason: 'text',
    weight_discrepancy_status: 'text',
  },
} as const satisfies Record<string, Record<string, string>>;

/** `platform_config` is a singleton row: the id is the primary key and must be true. */
const PLATFORM_CONFIG_COLUMNS = [
  'id',
  'weight_discrepancy_threshold_bps',
  'platform_fee_bps',
  'tax_bps',
  'carrier_share_bps',
  'updated_at',
];

const THRESHOLD_DEFAULT_BPS = 500;

let db: PGlite;

before(async () => {
  db = new PGlite({ extensions: { citext, pgcrypto } });
  await db.waitReady;
  await db.exec(readFileSync(authStub, 'utf8'));

  const files = readdirSync(migrationsDir)
    .filter((name) => name.endsWith('.sql'))
    .sort();

  for (const name of files) {
    await db.exec(readFileSync(join(migrationsDir, name), 'utf8'));
  }
});

after(async () => {
  await db.close();
});

function names(selectList: string): string[] {
  return selectList.split(',').map((column) => column.trim());
}

async function columnsOf(table: string): Promise<Map<string, string>> {
  const result = await db.query<{ column_name: string; data_type: string }>(
    `SELECT column_name, data_type FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = $1`,
    [table],
  );

  return new Map(result.rows.map((row) => [row.column_name, row.data_type]));
}

async function definitionOf(table: string, constraint: string): Promise<string> {
  const result = await db.query<{ def: string }>(
    `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
      WHERE conrelid = $1::regclass AND conname = $2`,
    [`public.${table}`, constraint],
  );

  return result.rows[0]?.def ?? '';
}

async function defaultsOf(table: string): Promise<Map<string, string | null>> {
  const result = await db.query<{ column_name: string; column_default: string | null }>(
    `SELECT column_name, column_default FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = $1
      ORDER BY ordinal_position`,
    [table],
  );

  return new Map(result.rows.map((row) => [row.column_name, row.column_default]));
}

async function prosecdefOf(proname: string): Promise<boolean | undefined> {
  const result = await db.query<{ prosecdef: boolean }>(
    `SELECT p.prosecdef FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname = $1`,
    [proname],
  );

  return result.rows[0]?.prosecdef;
}

/** A column the select list names but this spec forgot to type is a spec bug, not a pass. */
function declaredType(types: Readonly<Record<string, string>>, column: string): string {
  const type = types[column];

  assert.ok(type, `${column} has no declared type in this spec`);

  return type;
}

test('every confirmation column the DTO selects exists with its type', async () => {
  const actual = await columnsOf('electronic_confirmations');

  for (const column of names(CONFIRMATION_COLUMNS)) {
    assert.ok(actual.has(column), `public.electronic_confirmations.${column} is gone`);
    assert.equal(
      actual.get(column),
      declaredType(COLUMN_TYPES.electronic_confirmations, column),
      `public.electronic_confirmations.${column} type changed`,
    );
  }
});

test('every ruling column the DTO selects exists with its type', async () => {
  const actual = await columnsOf('arbitration_rulings');

  for (const column of names(RULING_COLUMNS)) {
    assert.ok(actual.has(column), `public.arbitration_rulings.${column} is gone`);
    assert.equal(
      actual.get(column),
      declaredType(COLUMN_TYPES.arbitration_rulings, column),
      `public.arbitration_rulings.${column} type changed`,
    );
  }
});

test('every delivery trip column the DTO selects exists with its type', async () => {
  const actual = await columnsOf('trips');

  for (const column of names(DELIVERY_TRIP_COLUMNS)) {
    assert.ok(actual.has(column), `public.trips.${column} is gone`);
    assert.equal(
      actual.get(column),
      declaredType(COLUMN_TYPES.trips, column),
      `public.trips.${column} type changed`,
    );
  }
});

test('trip_status has completed and disputed and never gains a delivered label', async () => {
  const result = await db.query<{ enumlabel: string }>(
    `SELECT e.enumlabel FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
      WHERE t.typname = 'trip_status' ORDER BY e.enumsortorder`,
  );
  const labels = result.rows.map((row) => row.enumlabel);

  assert.ok(labels.includes('completed'), 'completion must be a status the driver can reach');
  assert.ok(labels.includes('disputed'), 'a discrepancy must be a status of its own');
  assert.equal(labels.includes('delivered'), false, 'delivered is not a status of this system');
});

test('the ruling check allows exactly the labels the DTO accepts', async () => {
  const ruling = await definitionOf('arbitration_rulings', 'arbitration_rulings_ruling_check');

  assert.deepEqual(
    [...new Set(ruling.match(/'([^']+)'::text/gu) ?? [])].sort(),
    ARBITRATION_DECISIONS.map((label) => `'${label}'::text`).sort(),
    'the ruling check is a closed list and must mirror ARBITRATION_DECISIONS exactly',
  );
});

test('the confirmation check allows exactly the decisions the DTO accepts', async () => {
  const decision = await definitionOf('electronic_confirmations', 'electronic_confirmations_decision_check');

  assert.deepEqual(
    [...new Set(decision.match(/'([^']+)'::text/gu) ?? [])].sort(),
    CONFIRMATION_DECISIONS.map((label) => `'${label}'::text`).sort(),
    'the decision check is a closed list and must mirror CONFIRMATION_DECISIONS exactly',
  );
});

test('a release approval cannot be recorded without MFA', async () => {
  const definition = await definitionOf('arbitration_rulings', 'arbitration_rulings_release_requires_mfa');

  assert.ok(definition.includes('release_approved'), 'the check must name the only releasing label');
  assert.ok(definition.includes('mfa_verified'), 'the check must require the MFA flag');
});

test('completion runs as SECURITY DEFINER and the weight functions do not', async () => {
  assert.equal(await prosecdefOf('tld_trip_complete'), true, 'completion needs the definer to write across RLS');
  assert.equal(await prosecdefOf('tld_trip_lock_weights'), false, 'the weight lock must keep the caller\'s rights');
  assert.equal(
    await prosecdefOf('tld_shipment_docs_sync_trip_weight'),
    false,
    'the ticket sync must keep the caller\'s rights',
  );
});

test('exactly one function of the delivery surface is SECURITY DEFINER', async () => {
  const result = await db.query<{ proname: string; prosecdef: boolean }>(
    `SELECT p.proname, p.prosecdef FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND p.proname IN ('tld_trip_complete', 'tld_trip_lock_weights', 'tld_shipment_docs_sync_trip_weight')
      ORDER BY p.proname`,
  );
  const definers = result.rows.filter((row) => row.prosecdef).map((row) => row.proname);

  assert.deepEqual(definers, ['tld_trip_complete'], 'only the completion path may bypass RLS');
});

test('platform_config has exactly its six columns and every one is NOT NULL', async () => {
  const result = await db.query<{ column_name: string; is_nullable: string }>(
    `SELECT column_name, is_nullable FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'platform_config'
      ORDER BY ordinal_position`,
  );

  assert.deepEqual(result.rows.map((row) => row.column_name), PLATFORM_CONFIG_COLUMNS);

  for (const row of result.rows) {
    assert.equal(row.is_nullable, 'NO', `platform_config.${row.column_name} must be NOT NULL`);
  }
});

test('the platform rates default from contracts, not from a second copy of the numbers', async () => {
  const defaults = await defaultsOf('platform_config');

  assert.equal(defaults.get('platform_fee_bps'), String(DEFAULT_FEE_CONFIG.platformFeeBps));
  assert.equal(defaults.get('tax_bps'), String(DEFAULT_FEE_CONFIG.taxBps));
  assert.equal(defaults.get('weight_discrepancy_threshold_bps'), String(THRESHOLD_DEFAULT_BPS));
  assert.equal(defaults.get('carrier_share_bps'), '0', 'the carrier split is reserved and stays 0');
  assert.equal(defaults.get('id'), 'true', 'the singleton row defaults to the only legal id');
});

test('platform_config is a singleton: the primary key is the id and it must be true', async () => {
  const primaryKey = await definitionOf('platform_config', 'platform_config_pkey');
  const idCheck = await definitionOf('platform_config', 'platform_config_id_check');

  assert.equal(primaryKey, 'PRIMARY KEY (id)', 'a second row must be a primary key violation');
  assert.equal(idCheck, 'CHECK (id)', 'the only id is true');
});

test('every bps column is capped at 10000 by a validated check', async () => {
  const bps = ['weight_discrepancy_threshold_bps', 'platform_fee_bps', 'tax_bps', 'carrier_share_bps'];

  for (const column of bps) {
    const definition = await definitionOf('platform_config', `platform_config_${column}_check`);

    assert.ok(definition.includes('10000'), `${column} must be capped at 10000 bps`);
    assert.ok(definition.includes('0'), `${column} must not go negative`);
    assert.ok(definition.includes(column), `${column} check must constrain its own column`);
  }
});
