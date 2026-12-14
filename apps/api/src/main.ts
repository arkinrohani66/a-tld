import 'reflect-metadata';

import { pathToFileURL } from 'node:url';

import { NestFactory } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';

import { AppModule } from './app.module.js';
import { OutboxWorker } from './outbox/outbox.worker.js';
import { loadSupabaseConfig } from './supabase/supabase-config.js';

const DEFAULT_API_PORT = 4000;
const DEFAULT_API_PREFIX = '/api';

export function resolveApiPort(value: string | undefined): number {
  const candidate = Number.parseInt((value ?? '').trim(), 10);

  if (!Number.isInteger(candidate) || candidate < 1 || candidate > 65535) {
    return DEFAULT_API_PORT;
  }

  return candidate;
}

export function resolveApiPrefix(value: string | undefined): string {
  const candidate = (value ?? DEFAULT_API_PREFIX).trim();

  if (candidate === '' || candidate === '/') {
    return '';
  }

  const withLeadingSlash = candidate.startsWith('/') ? candidate : `/${candidate}`;

  return withLeadingSlash.replace(/\/+$/u, '');
}

const DEFAULT_OUTBOX_INTERVAL_MS = 5000;

/**
 * The outbox worker is opt-in: `OUTBOX_WORKER_ENABLED=true` starts the loop, and
 * without a service-role key `start` reports false and the API runs without a
 * dispatcher. A malformed interval falls back to five seconds.
 */
export function resolveOutboxInterval(value: string | undefined): number {
  const candidate = Number.parseInt((value ?? '').trim(), 10);

  if (!Number.isInteger(candidate) || candidate < 1000) {
    return DEFAULT_OUTBOX_INTERVAL_MS;
  }

  return candidate;
}

export async function bootstrap(): Promise<void> {
  // Fail fast and secret-free: a missing URL or anon key must stop the API
  // before it starts listening, not on the first request.
  loadSupabaseConfig(process.env);

  // `rawBody` keeps the exact bytes of every request: the PSP signature covers
  // the body as sent, so a re-serialised object would not verify.
  const app = await NestFactory.create(AppModule, { rawBody: true });
  const config = app.get(ConfigService);

  app.setGlobalPrefix(resolveApiPrefix(config.get<string>('API_PREFIX')));

  if ((process.env.OUTBOX_WORKER_ENABLED ?? '').trim().toLowerCase() === 'true') {
    const worker = app.get(OutboxWorker);
    worker.start(resolveOutboxInterval(process.env.OUTBOX_WORKER_INTERVAL_MS));
    app.enableShutdownHooks();
  }

  await app.listen(resolveApiPort(config.get<string>('API_PORT')));
}

function isEntryPoint(): boolean {
  const entry = process.argv[1];

  return entry !== undefined && import.meta.url === pathToFileURL(entry).href;
}

if (isEntryPoint()) {
  void bootstrap();
}
