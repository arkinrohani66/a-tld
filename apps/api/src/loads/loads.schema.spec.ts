import 'reflect-metadata';

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { before, test } from 'node:test';

import { PGlite } from '@electric-sql/pglite';
import { citext } from '@electric-sql/pglite/contrib/citext';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';

import { LOAD_COLUMNS } from './loads.contract.js';
import { VEHICLE_TYPE_LABELS } from './loads.validation.js';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..', '..', '..');
const migrationsDir = join(repoRoot, 'supabase', 'migrations');
const authStub = join(repoRoot, 'supabase', 'tests', 'helpers', 'auth-stub.sql');

/** Columns this module reads, with the type the DTO assumes for each. */
const EXPECTED_TYPES: Record<string, string> = {
  id: 'uuid',
  shipper_id: 'uuid',
  load_status: 'USER-DEFINED',
  cargo_title: 'text',
  cargo_description: 'text',
  pickup_province: 'text',
  pickup_city: 'text',
  pickup_address: 'text',
  delivery_province: 'text',
  delivery_city: 'text',
  delivery_address: 'text',
  pickup_window_starts_at: 'timestamp with time zone',
  pickup_window_ends_at: 'timestamp with time zone',
  delivery_window_starts_at: 'timestamp with time zone',
  delivery_window_ends_at: 'timestamp with time zone',
  required_vehicle_type: 'USER-DEFINED',
  weight_kg: 'integer',
  amount_irr: 'bigint',
  currency: 'USER-DEFINED',
  notes: 'text',
  cargo_category_code: 'text',
  required_body_type_code: 'text',
  required_min_capacity_kg: 'bigint',
  is_hazardous: 'boolean',
  is_oversized: 'boolean',
  requires_refrigeration: 'boolean',
  required_temp_c: 'smallint',
  requires_laden_weighbridge: 'boolean',
  created_at: 'timestamp with time zone',
  posted_at: 'timestamp with time zone',
  cancelled_at: 'timestamp with time zone',
};

let db: PGlite;

before(async () => {
  db = new PGlite({ extensions: { citext, pgcrypto } });
  await db.waitReady;

  const files = readdirSync(migrationsDir)
    .filter((name) => name.endsWith('.sql'))
    .sort();

  for (const [index, name] of files.entries()) {
    await db.exec(readFileSync(join(migrationsDir, name), 'utf8'));

    if (index === 0) {
      await db.exec(readFileSync(authStub, 'utf8'));
    }
  }
});

test('every column the loads module selects exists with the expected type', async () => {
  const { rows } = await db.query<{ column_name: string; data_type: string }>(
    `select column_name, data_type
       from information_schema.columns
      where table_schema = 'public' and table_name = 'loads'`,
  );

  const actual = new Map(rows.map((row) => [row.column_name, row.data_type]));

  for (const column of LOAD_COLUMNS) {
    assert.ok(actual.has(column), `public.loads.${column} is gone; the select list must change`);
    assert.equal(actual.get(column), EXPECTED_TYPES[column], `public.loads.${column} type changed`);
  }
});

test('the vehicle-type allowlist equals the database enum', async () => {
  const { rows } = await db.query<{ label: string }>(
    `select e.enumlabel as label
       from pg_enum e
       join pg_type t on t.oid = e.enumtypid
       join pg_namespace n on n.oid = t.typnamespace
      where n.nspname = 'public' and t.typname = 'vehicle_type'
      order by e.enumsortorder`,
  );

  assert.deepEqual(
    rows.map((row) => row.label),
    [...VEHICLE_TYPE_LABELS],
  );
});

test('the matching functions the API calls are executable by authenticated with the expected arguments', async () => {
  /** The rpc body keys are the parameter names, so those are part of the contract. */
  const expected = [
    { name: 'tld_offer_matching_violation', names: ['p_load_id', 'p_vehicle_id', 'p_trailer_id'] },
    { name: 'tld_offer_matching_violation', names: ['p_load_id', 'p_vehicle_id'] },
    { name: 'tld_vehicle_freight_ineligibility_reason', names: ['p_vehicle_id'] },
  ];

  const { rows } = await db.query<{ proname: string; proargnames: string[]; auth_exec: boolean }>(
    `select p.proname,
            p.proargnames,
            has_function_privilege('authenticated', p.oid, 'EXECUTE') as auth_exec
       from pg_proc p
       join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public'
        and p.proname in ('tld_offer_matching_violation', 'tld_vehicle_freight_ineligibility_reason')`,
  );

  for (const fn of expected) {
    const match = rows.find(
      (row) =>
        row.proname === fn.name &&
        row.proargnames.length === fn.names.length &&
        row.proargnames.every((name, index) => name === fn.names[index]),
    );

    assert.ok(match, `${fn.name}(${fn.names.join(', ')}) is missing or renamed`);
    assert.equal(match?.auth_exec, true, `authenticated cannot execute ${fn.name}`);
  }
});

test('posted loads are readable by drivers through policy, not by a privileged key', async () => {
  const { rows } = await db.query<{ policyname: string; cmd: string }>(
    `select policyname, cmd from pg_policies
      where schemaname = 'public' and tablename = 'loads'
      order by policyname`,
  );

  const names = rows.map((row) => row.policyname);

  assert.ok(names.includes('loads_select_driver_posted'), 'the driver read path has a policy');
  assert.ok(names.includes('loads_select_shipper_own'), 'the shipper read path has a policy');

  const { rows: rls } = await db.query<{ rowsecurity: boolean }>(
    `select relrowsecurity as rowsecurity from pg_class where oid = 'public.loads'::regclass`,
  );

  assert.equal(rls[0]?.rowsecurity, true, 'RLS must stay enabled on public.loads');
});
