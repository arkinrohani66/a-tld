import 'reflect-metadata';

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';

import { PGlite } from '@electric-sql/pglite';
import { citext } from '@electric-sql/pglite/contrib/citext';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';

import { DOCUMENT_COLUMNS, TRIP_COLUMNS } from './trips.contract.js';
import { TRIP_ERROR_NAMES } from './trips.errors.js';
import { DOCUMENT_MIME_TYPES, DOCUMENT_TYPES, TRIP_STATUSES } from './trips.validation.js';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..', '..', '..');
const migrationsDir = join(repoRoot, 'supabase', 'migrations');
const authStub = join(repoRoot, 'supabase', 'tests', 'helpers', 'auth-stub.sql');

/** The type the trip DTO assumes for each column it selects. */
const TRIP_TYPES: Record<string, string> = {
  id: 'uuid',
  offer_id: 'uuid',
  load_id: 'uuid',
  driver_id: 'uuid',
  trip_status: 'USER-DEFINED',
  scheduled_at: 'timestamp with time zone',
  en_route_at: 'timestamp with time zone',
  arrived_at: 'timestamp with time zone',
  completed_at: 'timestamp with time zone',
  cancelled_at: 'timestamp with time zone',
  disputed_at: 'timestamp with time zone',
  cancellation_reason: 'text',
  dispute_reason: 'text',
  created_at: 'timestamp with time zone',
  updated_at: 'timestamp with time zone',
  metadata: 'jsonb',
  tare_weight_kg: 'bigint',
  laden_weight_kg: 'bigint',
  weight_discrepancy_status: 'text',
};

const DOCUMENT_TYPES_BY_COLUMN: Record<string, string> = {
  id: 'uuid',
  trip_id: 'uuid',
  document_type: 'USER-DEFINED',
  storage_key: 'text',
  consignment_note_number: 'text',
  issuing_company: 'text',
  issue_date: 'date',
  weight_kg: 'bigint',
  recorded_by: 'uuid',
  recorded_at: 'timestamp with time zone',
  content_sha256: 'text',
  mime_type: 'text',
};

const DOCUMENT_CHECKS = [
  'shipment_documents_consignment_metadata_only',
  'shipment_documents_consignment_number_not_empty',
  'shipment_documents_content_sha256_format',
  'shipment_documents_mime_type_format',
  'shipment_documents_required_consignment_fields',
  'shipment_documents_storage_key_check',
  'shipment_documents_storage_key_nonblank',
  'shipment_documents_weighbridge_weight',
  'shipment_documents_weight_on_tickets_only',
  'shipment_documents_weight_positive',
];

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

async function columnsOf(table: string): Promise<Map<string, string>> {
  const result = await db.query<{ column_name: string; data_type: string }>(
    `SELECT column_name, data_type FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = $1`,
    [table],
  );

  return new Map(result.rows.map((row) => [row.column_name, row.data_type]));
}

async function enumLabels(name: string): Promise<string[]> {
  const result = await db.query<{ enumlabel: string }>(
    `SELECT e.enumlabel FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
      WHERE t.typname = $1 ORDER BY e.enumsortorder`,
    [name],
  );

  return result.rows.map((row) => row.enumlabel);
}

test('every trip column this module selects exists with the type the DTO assumes', async () => {
  const actual = await columnsOf('trips');

  for (const column of TRIP_COLUMNS) {
    assert.ok(actual.has(column), `public.trips.${column} is gone; the select list must change`);
    assert.equal(actual.get(column), TRIP_TYPES[column], `public.trips.${column} type changed`);
  }
});

test('the trip select list covers the whole table and nothing else', async () => {
  const actual = await columnsOf('trips');

  assert.deepEqual(
    [...actual.keys()].sort(),
    [...TRIP_COLUMNS].sort(),
    'a new or dropped trip column must be added to TRIP_COLUMNS and to the DTO',
  );
});

test('every document column this module selects exists with the type the DTO assumes', async () => {
  const actual = await columnsOf('shipment_documents');

  for (const column of DOCUMENT_COLUMNS) {
    assert.ok(
      actual.has(column),
      `public.shipment_documents.${column} is gone; the select list must change`,
    );
    assert.equal(
      actual.get(column),
      DOCUMENT_TYPES_BY_COLUMN[column],
      `public.shipment_documents.${column} type changed`,
    );
  }
});

test('the document select list covers the whole table and nothing else', async () => {
  const actual = await columnsOf('shipment_documents');

  assert.deepEqual([...actual.keys()].sort(), [...DOCUMENT_COLUMNS].sort());
});

test('the trip status enum still has exactly the labels the API accepts, in order', async () => {
  assert.deepEqual(await enumLabels('trip_status'), [...TRIP_STATUSES]);
});

test('the document type enum still has exactly the six types the API accepts, in order', async () => {
  assert.deepEqual(await enumLabels('shipment_document_type'), [...DOCUMENT_TYPES]);
});

test('the closed MIME list matches the check constraint that enforces it', async () => {
  const result = await db.query<{ def: string }>(
    `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
      WHERE conrelid = 'public.shipment_documents'::regclass
        AND conname = 'shipment_documents_mime_type_format'`,
  );
  const definition = result.rows[0]?.def ?? '';

  for (const mime of DOCUMENT_MIME_TYPES) {
    assert.ok(definition.includes(mime), `${mime} must be one of the accepted values`);
  }

  assert.deepEqual([...DOCUMENT_MIME_TYPES], [
    'image/jpeg',
    'image/png',
    'image/webp',
    'application/pdf',
  ]);
  assert.equal(definition.includes('image/heic'), false, 'HEIC is not a document witness');
  assert.equal(DOCUMENT_MIME_TYPES.length, 4, 'the list is closed at four values');
});

test('the ten document checks are present and validated', async () => {
  const result = await db.query<{ conname: string; convalidated: boolean }>(
    `SELECT conname, convalidated FROM pg_constraint
      WHERE conrelid = 'public.shipment_documents'::regclass AND contype = 'c'
      ORDER BY conname`,
  );
  const checks = result.rows.filter((row) => DOCUMENT_CHECKS.includes(row.conname));

  assert.equal(checks.length, DOCUMENT_CHECKS.length, 'a document check constraint is missing');

  for (const row of checks) {
    assert.equal(row.convalidated, true, `${row.conname} is not validated`);
  }
});

test('the trip checks this module maps are present and validated', async () => {
  const names = [
    'trips_timeline_order',
    'trips_scheduled_timestamp_order',
    'trips_en_route_timestamp_consistency',
    'trips_tare_weight_positive',
    'trips_laden_weight_positive',
  ];
  const result = await db.query<{ conname: string; convalidated: boolean }>(
    `SELECT conname, convalidated FROM pg_constraint
      WHERE conrelid = 'public.trips'::regclass AND contype = 'c' AND conname = ANY($1)`,
    [names],
  );

  assert.equal(result.rows.length, names.length);

  for (const row of result.rows) {
    assert.equal(row.convalidated, true, `${row.conname} is not validated`);
  }
});

test('the three guards still fire before insert, update and delete as documented', async () => {
  const result = await db.query<{ tgname: string; def: string }>(
    `SELECT tgname, pg_get_triggerdef(oid) AS def FROM pg_trigger
      WHERE tgrelid IN ('public.trips'::regclass, 'public.shipment_documents'::regclass)
        AND NOT tgisinternal ORDER BY tgname`,
  );
  const byName = new Map(result.rows.map((row) => [row.tgname, row.def]));

  assert.match(byName.get('tld_shipment_docs_guard_content') ?? '', /BEFORE INSERT ON public\.shipment_documents/u);
  assert.match(byName.get('tld_shipment_docs_guard_append_only') ?? '', /BEFORE DELETE OR UPDATE/u);
  assert.match(byName.get('tld_trips_assert_departure_note') ?? '', /BEFORE UPDATE ON public\.trips/u);
  assert.match(
    byName.get('tld_trips_guard_write') ?? '',
    /BEFORE INSERT OR UPDATE ON public\.trips/u,
  );
});

test('the guard functions keep the security attributes the freeze pinned', async () => {
  const result = await db.query<{ proname: string; secdef: boolean; args: string }>(
    `SELECT p.proname, p.prosecdef AS secdef, pg_get_function_identity_arguments(p.oid) AS args
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND p.proname IN ('tld_trips_guard_write', 'tld_shipment_docs_guard_order',
                          'tld_shipment_docs_guard_content', 'tld_shipment_docs_guard_append_only')
      ORDER BY p.proname`,
  );
  const byName = new Map(result.rows.map((row) => [row.proname, row]));

  assert.equal(byName.get('tld_shipment_docs_guard_content')?.secdef, false);
  assert.equal(byName.get('tld_shipment_docs_guard_order')?.secdef, true);

  for (const name of [
    'tld_trips_guard_write',
    'tld_shipment_docs_guard_order',
    'tld_shipment_docs_guard_content',
    'tld_shipment_docs_guard_append_only',
  ]) {
    assert.ok(byName.has(name), `${name} must still exist`);
  }
});

test('the policies on both tables are the ones the freeze recorded', async () => {
  const result = await db.query<{ tablename: string; policyname: string }>(
    `SELECT tablename, policyname FROM pg_policies
      WHERE schemaname = 'public' AND tablename IN ('trips', 'shipment_documents')
      ORDER BY tablename, policyname`,
  );

  assert.deepEqual(
    result.rows.map((row) => `${row.tablename}.${row.policyname}`),
    [
      'shipment_documents.shipment_documents_insert_driver_own',
      'shipment_documents.shipment_documents_insert_staff',
      'shipment_documents.shipment_documents_select_driver_own',
      'shipment_documents.shipment_documents_select_shipper_load',
      'shipment_documents.shipment_documents_select_staff',
      'trips.trips_select_driver_own',
      'trips.trips_select_shipper_load',
      'trips.trips_select_staff',
      'trips.trips_update_driver_own',
      'trips.trips_update_shipper_load',
      'trips.trips_update_staff',
    ],
  );
});

test('authenticated holds exactly the grants the endpoints need, and anon holds none', async () => {
  const result = await db.query<{
    table_name: string;
    grantee: string;
    privileges: string;
  }>(
    `SELECT table_name, grantee, string_agg(privilege_type, ',' ORDER BY privilege_type) AS privileges
       FROM information_schema.role_table_grants
      WHERE table_schema = 'public' AND table_name IN ('trips', 'shipment_documents')
      GROUP BY table_name, grantee`,
  );
  const byKey = new Map(result.rows.map((row) => [`${row.table_name}:${row.grantee}`, row.privileges]));

  assert.equal(byKey.get('shipment_documents:authenticated'), 'INSERT,SELECT');
  assert.equal(byKey.get('trips:authenticated'), 'SELECT,UPDATE');

  for (const [key, privileges] of byKey) {
    if (key.startsWith('trips:authenticated') || key.startsWith('shipment_documents:authenticated')) {
      continue;
    }

    if (key.endsWith(':anon')) {
      assert.equal(privileges, '', `anon must hold nothing on ${key}`);
    }
  }
});

test('every exact name the error mapper relies on still exists in the schema', async () => {
  const text = readdirSync(migrationsDir)
    .filter((name) => name.endsWith('.sql'))
    .sort()
    .map((name) => readFileSync(join(migrationsDir, name), 'utf8'))
    .join('\n');

  // A check written inline in CREATE TABLE gets an automatic name
  // (`shipment_documents_storage_key_check`), so a name can exist in the catalog
  // without appearing as text in a migration.
  const catalog = await db.query<{ conname: string }>(
    `SELECT conname FROM pg_constraint
      WHERE conrelid IN ('public.trips'::regclass, 'public.shipment_documents'::regclass)`,
  );
  const names = new Set(catalog.rows.map((row) => row.conname));

  for (const name of TRIP_ERROR_NAMES) {
    assert.ok(
      text.includes(name) || names.has(name),
      `the mapper recognises "${name}" but neither a migration nor the catalog has it`,
    );
  }

  assert.ok(TRIP_ERROR_NAMES.length >= 25, 'the allowlist is an explicit list, not a wildcard');
});

test('the module never names the service role and never selects *', () => {
  const sources = readdirSync(here)
    .filter((name) => name.endsWith('.ts') && !name.endsWith('.spec.ts'))
    .map((name) => readFileSync(join(here, name), 'utf8'))
    .join('\n');

  // Comments may mention the rules; only executable lines are checked.
  const code = sources
    .split('\n')
    .filter((line) => {
      const trimmed = line.trim();

      return (
        trimmed !== '' &&
        !trimmed.startsWith('//') &&
        !trimmed.startsWith('*') &&
        !trimmed.startsWith('/*')
      );
    })
    .join('\n');

  assert.equal(/service[_-]?role/iu.test(code), false, 'no endpoint may run as the service role');
  assert.equal(code.includes("select('*')"), false);
  assert.equal(/SELECT\s+\*/u.test(code), false);
});
