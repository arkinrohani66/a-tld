import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { PGlite } from '@electric-sql/pglite';
import * as contracts from '@tld/contracts';
import {
  CommercialFreightIneligibilityReason,
  Currency,
  DisputeStatus,
  EscrowStatus,
  IntegrationsMode,
  KycStatus,
  Language,
  LedgerAccountCode,
  LedgerEntryType,
  LoadStatus,
  NotificationChannel,
  NotificationStatus,
  OfferStatus,
  OutboxStatus,
  PlateBackgroundColor,
  PlateType,
  TripStatus,
  UserRole,
  UserRoleStatus,
  VehicleStatus,
  VehicleType,
} from '@tld/contracts';
import {
  applyMigrations,
  createDatabase,
  listMigrations,
  queryRows,
  readMigration,
} from './helpers/pglite.js';

/**
 * The 21 TypeScript enums that are persisted as PostgreSQL enum types.
 * TldErrorCode is an application/API error enum and is deliberately absent:
 * it is never stored in the database.
 */
const PERSISTED_ENUM_NAMES = [
  'UserRole',
  'UserRoleStatus',
  'KycStatus',
  'PlateType',
  'VehicleType',
  'VehicleStatus',
  'LoadStatus',
  'OfferStatus',
  'TripStatus',
  'EscrowStatus',
  'DisputeStatus',
  'NotificationChannel',
  'NotificationStatus',
  'OutboxStatus',
  'LedgerEntryType',
  'LedgerAccountCode',
  'Currency',
  'Language',
  'IntegrationsMode',
  'PlateBackgroundColor',
  'CommercialFreightIneligibilityReason',
] as const;

type PersistedEnumName = (typeof PERSISTED_ENUM_NAMES)[number];

const CONTRACTS_ENUMS: Record<PersistedEnumName, Record<string, string>> = {
  UserRole,
  UserRoleStatus,
  KycStatus,
  PlateType,
  VehicleType,
  VehicleStatus,
  LoadStatus,
  OfferStatus,
  TripStatus,
  EscrowStatus,
  DisputeStatus,
  NotificationChannel,
  NotificationStatus,
  OutboxStatus,
  LedgerEntryType,
  LedgerAccountCode,
  Currency,
  Language,
  IntegrationsMode,
  PlateBackgroundColor,
  CommercialFreightIneligibilityReason,
};

const NON_PERSISTED_ENUM_NAMES = new Set(['TldErrorCode']);

/** snake_case of the TypeScript enum name: EscrowStatus -> escrow_status. */
function toSnakeCase(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
}

/** Runtime labels of a string enum, in declaration order. */
function labelsOf(name: PersistedEnumName): string[] {
  return Object.values(CONTRACTS_ENUMS[name]);
}

/**
 * TypeScript string enums are the only module exports whose keys are all
 * CONSTANT_CASE and whose values are all strings. ESCROW_TRANSITIONS, fee
 * configs and money constants do not match this shape.
 */
function detectContractsStringEnums(): string[] {
  return Object.entries(contracts)
    .filter(([name, value]) => {
      if (NON_PERSISTED_ENUM_NAMES.has(name)) {
        return false;
      }
      if (typeof value !== 'object' || value === null) {
        return false;
      }
      const entries = Object.entries(value);
      return (
        entries.length > 0 &&
        entries.every(([key, label]) => /^[A-Z][A-Z0-9_]*$/.test(key) && typeof label === 'string')
      );
    })
    .map(([name]) => name)
    .sort();
}

interface DbEnumRow {
  name: string;
  labels: string[];
}

async function readDbEnums(db: PGlite): Promise<DbEnumRow[]> {
  return queryRows<DbEnumRow>(
    db,
    `SELECT t.typname AS name,
            array_agg(e.enumlabel::text ORDER BY e.enumsortorder) AS labels
       FROM pg_type t
       JOIN pg_namespace n ON n.oid = t.typnamespace
       JOIN pg_enum e ON e.enumtypid = t.oid
      WHERE n.nspname = 'public' AND t.typtype = 'e'
      GROUP BY t.typname
      ORDER BY t.typname`,
  );
}

async function assertEnumParity(db: PGlite): Promise<void> {
  const dbEnums = await readDbEnums(db);
  const byName = new Map(dbEnums.map((row) => [row.name, row.labels]));

  assert.equal(
    dbEnums.length,
    PERSISTED_ENUM_NAMES.length,
    `expected ${PERSISTED_ENUM_NAMES.length} enum types in public, found ${dbEnums.length}`,
  );

  for (const name of PERSISTED_ENUM_NAMES) {
    const typeName = toSnakeCase(name);
    const expected = labelsOf(name);
    const actual = byName.get(typeName);
    assert.ok(actual !== undefined, `missing PostgreSQL enum type: public.${typeName} (from ${name})`);
    assert.deepEqual(
      actual,
      expected,
      `public.${typeName} labels must equal @tld/contracts ${name} values in declaration order`,
    );
  }

  const totalLabels = dbEnums.reduce((sum, row) => sum + row.labels.length, 0);
  const expectedTotal = PERSISTED_ENUM_NAMES.reduce((sum, name) => sum + labelsOf(name).length, 0);
  assert.equal(totalLabels, expectedTotal, 'total enum labels must equal the contracts label total');
  assert.equal(expectedTotal, 96, 'the brief fixes the persisted label total at 96');

  const allowlist = new Set(PERSISTED_ENUM_NAMES.map(toSnakeCase));
  const unexpected = dbEnums.map((row) => row.name).filter((name) => !allowlist.has(name));
  assert.deepEqual(unexpected, [], 'no PostgreSQL enum may exist that the allowlist does not name');
}

let db: PGlite;

const MIGRATION_01 = '20261205172551_core_extensions_enums_and_helpers.sql';

before(async () => {
  db = await createDatabase();
  const applied = await applyMigrations(db, { only: [MIGRATION_01] });
  assert.deepEqual(applied, [MIGRATION_01], 'this suite applies Migration #1 only');
  const version = await queryRows<{ server_version: string }>(db, 'SHOW server_version');
  console.log(
    `# engine: local in-process PGlite/WASM (PostgreSQL ${version[0]?.server_version ?? 'unknown'}), no Supabase instance contacted`,
  );
});

after(async () => {
  await db.close();
});

test('migration inventory: sorted filenames, strictly increasing timestamps, Migration #1 first', () => {
  const migrations = listMigrations();
  assert.ok(migrations.length >= 1, 'at least one migration must exist');
  assert.equal(migrations[0], MIGRATION_01, 'Migration #1 must stay the first entry');
  assert.deepEqual(migrations, [...migrations].sort(), 'the migration list must be sorted by filename');
  assert.ok(!migrations.some((name) => /down|rollback/i.test(name)), 'migrations must be forward-only');

  const timestamps = migrations.map((name) => {
    const match = /^(\d{14})_/.exec(name);
    assert.ok(match, `migration filename must start with a UTC timestamp: ${name}`);
    return match[1] as string;
  });
  for (let index = 1; index < timestamps.length; index += 1) {
    assert.ok(
      timestamps[index]! > timestamps[index - 1]!,
      `timestamps must strictly increase: ${migrations[index - 1]} -> ${migrations[index]}`,
    );
  }

  const sql = readMigration(MIGRATION_01);
  assert.ok(!/DROP\s+TYPE|DROP\s+FUNCTION|DROP\s+EXTENSION/i.test(sql), 'migration must not drop objects');
});

test('extensions: only pgcrypto and citext are installed beyond plpgsql', async () => {
  const rows = await queryRows<{ extname: string }>(db, 'SELECT extname FROM pg_extension ORDER BY 1');
  const installed = rows.map((row) => row.extname);
  assert.deepEqual(installed, ['citext', 'pgcrypto', 'plpgsql']);
});

test('migration scope: no tables, domains, policies or seed rows', async () => {
  const tables = await queryRows<{ count: string }>(
    db,
    "SELECT count(*)::text AS count FROM pg_tables WHERE schemaname = 'public'",
  );
  assert.equal(tables[0]?.count, '0', 'no table DDL is allowed in migration #1');

  const domains = await queryRows<{ count: string }>(
    db,
    "SELECT count(*)::text AS count FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = 'public' AND t.typtype = 'd'",
  );
  assert.equal(domains[0]?.count, '0', 'no domain types are allowed in migration #1');

  const policies = await queryRows<{ count: string }>(
    db,
    "SELECT count(*)::text AS count FROM pg_policies WHERE schemaname = 'public'",
  );
  assert.equal(policies[0]?.count, '0', 'no RLS policies are allowed in migration #1');
});

test('enum parity: contracts and PostgreSQL hold the same 21 types and 96 labels', async () => {
  await assertEnumParity(db);
});

test('enum parity: no contracts enum is missing from the allowlist or the database', async () => {
  assert.deepEqual(
    detectContractsStringEnums(),
    [...PERSISTED_ENUM_NAMES].sort(),
    'a new string enum in @tld/contracts must be added to PERSISTED_ENUM_NAMES and to migration #1',
  );

  const dbEnumNames = (await readDbEnums(db)).map((row) => row.name);
  assert.deepEqual(
    dbEnumNames,
    [...PERSISTED_ENUM_NAMES].map(toSnakeCase).sort(),
    'PostgreSQL enum types and the persisted allowlist must be the same set',
  );
});

test('enum comments: every type points at @tld/contracts as the source of truth', async () => {
  const rows = await queryRows<{ name: string; comment: string | null }>(
    db,
    `SELECT t.typname AS name, obj_description(t.oid, 'pg_type') AS comment
       FROM pg_type t
       JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE n.nspname = 'public' AND t.typtype = 'e'
      ORDER BY t.typname`,
  );
  assert.equal(rows.length, PERSISTED_ENUM_NAMES.length);
  for (const row of rows) {
    assert.ok(row.comment, `missing COMMENT ON TYPE public.${row.name}`);
    assert.match(row.comment, /@tld\/contracts/, `public.${row.name} comment must cite @tld/contracts`);
    assert.match(
      row.comment,
      /packages\/contracts\/src\/enums\.ts/,
      `public.${row.name} comment must name the contracts source file`,
    );
  }
});

test('helpers: exactly three functions with the required signatures, both boolean helpers STRICT', async () => {
  const rows = await queryRows<{
    name: string;
    args: string;
    result: string;
    language: string;
    volatility: string;
    strict: boolean;
    security_definer: boolean;
    comment: string | null;
  }>(
    db,
    `SELECT p.proname AS name,
            pg_get_function_identity_arguments(p.oid) AS args,
            pg_get_function_result(p.oid) AS result,
            l.lanname AS language,
            p.provolatile AS volatility,
            p.proisstrict AS strict,
            p.prosecdef AS security_definer,
            obj_description(p.oid, 'pg_proc') AS comment
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       JOIN pg_language l ON l.oid = p.prolang
      WHERE n.nspname = 'public'
        AND NOT EXISTS (
          SELECT 1 FROM pg_depend d
           WHERE d.classid = 'pg_proc'::regclass
             AND d.objid = p.oid
             AND d.deptype = 'e'
        )
      ORDER BY p.proname`,
  );

  const byName = new Map(rows.map((row) => [row.name, row]));
  assert.deepEqual(
    [...byName.keys()],
    ['tld_is_canonical_bigint_text', 'tld_is_within_bigint', 'tld_updated_at_touch'],
    'migration #1 defines exactly the three base helpers',
  );

  const canonical = byName.get('tld_is_canonical_bigint_text');
  assert.ok(canonical);
  assert.equal(canonical.args, 'value text');
  assert.equal(canonical.result, 'boolean');
  assert.equal(canonical.language, 'sql');
  assert.equal(canonical.volatility, 'i', 'tld_is_canonical_bigint_text must be IMMUTABLE');
  assert.equal(canonical.strict, true, 'tld_is_canonical_bigint_text must be STRICT');

  const within = byName.get('tld_is_within_bigint');
  assert.ok(within);
  assert.equal(within.args, 'value numeric');
  assert.equal(within.result, 'boolean');
  assert.equal(within.language, 'sql');
  assert.equal(within.volatility, 'i', 'tld_is_within_bigint must be IMMUTABLE');
  assert.equal(within.strict, true, 'tld_is_within_bigint must be STRICT');

  const touch = byName.get('tld_updated_at_touch');
  assert.ok(touch);
  assert.equal(touch.args, '');
  assert.equal(touch.result, 'trigger');
  assert.equal(touch.language, 'plpgsql');

  for (const row of rows) {
    assert.equal(row.security_definer, false, `${row.name} must not be SECURITY DEFINER`);
    assert.ok(row.comment, `missing COMMENT ON FUNCTION public.${row.name}`);
    assert.match(row.comment, /@tld\/contracts/, `public.${row.name} comment must cite @tld/contracts`);
  }

  assert.match(
    canonical.comment ?? '',
    /NULL/,
    'tld_is_canonical_bigint_text comment must state that NULL is not validated',
  );
  assert.match(
    within.comment ?? '',
    /NULL/,
    'tld_is_within_bigint comment must state that NULL is not validated',
  );
});

test('helper behaviour: tld_is_canonical_bigint_text accepts only canonical non-negative integer text', async () => {
  const row = await queryRows<Record<string, boolean>>(
    db,
    `SELECT public.tld_is_canonical_bigint_text('0') AS zero,
            public.tld_is_canonical_bigint_text('9223372036854775807') AS max,
            public.tld_is_canonical_bigint_text('001') AS leading_zero,
            public.tld_is_canonical_bigint_text('') AS empty,
            public.tld_is_canonical_bigint_text('-250') AS negative,
            public.tld_is_canonical_bigint_text('-1') AS negative_unit,
            public.tld_is_canonical_bigint_text('1.0') AS decimal,
            public.tld_is_canonical_bigint_text('1e3') AS exponent,
            public.tld_is_canonical_bigint_text('+12') AS plus_sign,
            public.tld_is_canonical_bigint_text(' 12') AS leading_space`,
  );
  const values = row[0];
  assert.ok(values);
  assert.equal(values.zero, true, "'0' is canonical");
  assert.equal(values.max, true, 'bigint max as text is canonical');
  assert.equal(values.leading_zero, false, "'001' is not canonical");
  assert.equal(values.empty, false, 'empty text is not canonical');
  assert.equal(values.negative, false, "'-250' is rejected: money is non-negative");
  assert.equal(values.negative_unit, false, "'-1' is rejected: money is non-negative");
  assert.equal(values.decimal, false, "'1.0' is not an integer literal");
  assert.equal(values.exponent, false, "'1e3' is not an integer literal");
  assert.equal(values.plus_sign, false, "'+12' is not canonical");
  assert.equal(values.leading_space, false, "' 12' is not canonical");
});

test('helper behaviour: tld_is_within_bigint requires an integer in 0..bigint max', async () => {
  const row = await queryRows<Record<string, boolean>>(
    db,
    `SELECT public.tld_is_within_bigint(0) AS zero,
            public.tld_is_within_bigint(0.0) AS zero_decimal,
            public.tld_is_within_bigint(1) AS one,
            public.tld_is_within_bigint(9223372036854775807) AS max,
            public.tld_is_within_bigint(9223372036854775807.0) AS max_decimal,
            public.tld_is_within_bigint(1.5) AS fractional,
            public.tld_is_within_bigint(9223372036854775808) AS above_max,
            public.tld_is_within_bigint(-1) AS negative`,
  );
  const values = row[0];
  assert.ok(values);
  assert.equal(values.zero, true, '0 is within range');
  assert.equal(values.zero_decimal, true, '0.0 is an integer value');
  assert.equal(values.one, true, '1 is within range');
  assert.equal(values.max, true, 'bigint max is within range');
  assert.equal(values.max_decimal, true, 'bigint max written as .0 is an integer value');
  assert.equal(values.fractional, false, '1.5 is not an integer');
  assert.equal(values.above_max, false, 'bigint max + 1 is out of range');
  assert.equal(values.negative, false, 'negative money is rejected');
});

test('helpers: NULL input returns NULL for both STRICT boolean helpers', async () => {
  const row = await queryRows<{ canonical_is_null: boolean; within_is_null: boolean }>(
    db,
    `SELECT public.tld_is_canonical_bigint_text(NULL::text) IS NULL AS canonical_is_null,
            public.tld_is_within_bigint(NULL::numeric) IS NULL AS within_is_null`,
  );
  const values = row[0];
  assert.ok(values);
  assert.equal(values.canonical_is_null, true, 'NULL text must return NULL, not true or false');
  assert.equal(values.within_is_null, true, 'NULL numeric must return NULL, not true or false');
});

test('migration is re-applicable: a second run changes nothing', async () => {
  const name = listMigrations()[0];
  assert.ok(name);
  await db.exec(readMigration(name));
  await assertEnumParity(db);

  const functions = await queryRows<{ count: string }>(
    db,
    `SELECT count(*)::text AS count
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname LIKE 'tld\\_%'`,
  );
  assert.equal(functions[0]?.count, '3', 're-applying the migration must not duplicate helpers');
});
