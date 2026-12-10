import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { citext } from '@electric-sql/pglite/contrib/citext';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';

const testsRoot = dirname(fileURLToPath(import.meta.url));

export const migrationsDir = join(testsRoot, '..', '..', 'migrations');

export const helpersDir = testsRoot;

export function listMigrations(): string[] {
  return readdirSync(migrationsDir)
    .filter((entry) => entry.endsWith('.sql'))
    .sort();
}

export function readMigration(name: string): string {
  return readFileSync(join(migrationsDir, name), 'utf8');
}

/**
 * In-process PGlite (WASM Postgres). No server, no network, no Supabase.
 * The contrib extensions are registered before the migration runs, otherwise
 * CREATE EXTENSION reports 'extension "pgcrypto" is not available'.
 */
export async function createDatabase(): Promise<PGlite> {
  const db = new PGlite({ extensions: { citext, pgcrypto } });
  await db.waitReady;
  return db;
}

export async function applyMigrations(
  db: PGlite,
  selection: { only?: string[]; through?: string } = {},
): Promise<string[]> {
  const available = listMigrations();
  let names: string[];

  if (selection.only) {
    for (const name of selection.only) {
      if (!available.includes(name)) {
        throw new Error(`unknown migration: ${name}`);
      }
    }
    names = [...selection.only];
  } else if (selection.through) {
    const index = available.indexOf(selection.through);
    if (index === -1) {
      throw new Error(`unknown migration: ${selection.through}`);
    }
    names = available.slice(0, index + 1);
  } else {
    names = available;
  }

  for (const name of names) {
    await db.exec(readMigration(name));
  }
  return names;
}

/** Reads a non-migration SQL fixture, such as the PGlite auth stub. */
export function readSqlFixture(name: string): string {
  return readFileSync(join(helpersDir, name), 'utf8');
}

/** Applies a SQL fixture outside supabase/migrations (test scaffolding only). */
export async function applySqlFixture(db: PGlite, name: string): Promise<void> {
  await db.exec(readSqlFixture(name));
}

export async function queryRows<T>(
  db: PGlite,
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  const result = await db.query<T>(sql, params);
  return result.rows;
}
