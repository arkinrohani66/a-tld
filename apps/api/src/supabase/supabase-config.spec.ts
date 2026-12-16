import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  SupabaseConfigurationError,
  loadSupabaseConfig,
} from './supabase-config.js';

const URL_VALUE = 'https://project.supabase.co';
const ANON = 'anon-key-value';

test('a complete configuration is accepted and trailing slashes are trimmed', () => {
  const config = loadSupabaseConfig({ SUPABASE_URL: `${URL_VALUE}/`, SUPABASE_ANON_KEY: ANON });

  assert.deepEqual(config, { url: URL_VALUE, anonKey: ANON });
});

test('a missing URL fails startup and names the variable, not a value', () => {
  assert.throws(
    () => loadSupabaseConfig({ SUPABASE_ANON_KEY: ANON }),
    (error: unknown) => {
      assert.ok(error instanceof SupabaseConfigurationError);
      assert.match(error.message, /SUPABASE_URL/u);
      assert.doesNotMatch(error.message, new RegExp(ANON, 'u'));
      return true;
    },
  );
});

test('a missing anon key fails startup and names the variable', () => {
  assert.throws(
    () => loadSupabaseConfig({ SUPABASE_URL: URL_VALUE }),
    (error: unknown) => {
      assert.ok(error instanceof SupabaseConfigurationError);
      assert.match(error.message, /SUPABASE_ANON_KEY/u);
      return true;
    },
  );
});

test('both missing variables are reported together', () => {
  assert.throws(() => loadSupabaseConfig({}), /SUPABASE_URL, SUPABASE_ANON_KEY/u);
});

test('a malformed or non-http URL is refused', () => {
  assert.throws(
    () => loadSupabaseConfig({ SUPABASE_URL: 'not-a-url', SUPABASE_ANON_KEY: ANON }),
    /absolute http\(s\) URL/u,
  );
  assert.throws(
    () => loadSupabaseConfig({ SUPABASE_URL: 'ftp://example.test', SUPABASE_ANON_KEY: ANON }),
    /absolute http\(s\) URL/u,
  );
});

test('the configuration never reads the service-role variable', async () => {
  const { readFileSync } = await import('node:fs');
  const configSource = readFileSync(new URL('./supabase-config.ts', import.meta.url), 'utf8');
  const factorySource = readFileSync(new URL('./supabase-client.factory.ts', import.meta.url), 'utf8');

  for (const source of [configSource, factorySource]) {
    assert.doesNotMatch(source, /SERVICE_ROLE/iu, 'the API must never read the service-role key');
  }
});

test('the service-role key is read in exactly one file, and only the outbox worker uses it', async () => {
  const { readFileSync, readdirSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  // A filesystem path, not a URL pathname: on Windows the pathname is
  // `/C:/...` and percent-encodes non-ASCII folder names.
  const srcDir = fileURLToPath(new URL('..', import.meta.url));

  const files = (readdirSync(srcDir, { recursive: true }) as string[])
    .filter((name) => name.endsWith('.ts') && !name.endsWith('.spec.ts'))
    .map((name) => join(srcDir, name));

  const holders = files
    .filter((file) => /\.SUPABASE_SERVICE_ROLE_KEY/u.test(readFileSync(file, 'utf8')))
    .map((file) =>
      file.replaceAll('\\', '/').endsWith('service-role.factory.ts')
        ? 'service-role.factory.ts'
        : file.slice(srcDir.length).replaceAll('\\', '/'),
    );

  assert.deepEqual(holders, ['service-role.factory.ts'], 'only the dedicated factory may read the service-role key');

  const worker = readFileSync(new URL('../outbox/outbox.worker.ts', import.meta.url), 'utf8');
  assert.match(worker, /from '\.\.\/supabase\/service-role\.factory\.js'/u);
  assert.doesNotMatch(worker, /SupabaseClientFactory/u, 'the outbox worker must not use the request client');
});
