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

async function createApp() {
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

  return app;
}

export async function bootstrap(): Promise<void> {
  const app = await createApp();
  const config = app.get(ConfigService);

  await app.listen(resolveApiPort(config.get<string>('API_PORT')));
}

function isEntryPoint(): boolean {
  const entry = process.argv[1];

  return entry !== undefined && import.meta.url === pathToFileURL(entry).href;
}

/**
 * Vercel's NestJS preset imports this file and requires a default export that
 * is a function or a server. The handler boots the app once per instance and
 * forwards every request to the Express instance Nest created (the same
 * pattern as the Express preset: one function runs the whole app).
 */
let cachedHandler: ((request: unknown, response: unknown) => void) | null = null;

async function vercelHandler(request: unknown, response: unknown): Promise<void> {
  if (cachedHandler === null) {
    const app = await createApp();
    await app.init();
    cachedHandler = app.getHttpAdapter().getInstance() as (request: unknown, response: unknown) => void;
  }

  cachedHandler(request, response);
}

export default vercelHandler;

// A local run listens normally; an import (the specs) or the serverless
// default export stays side-effect free.
if (isEntryPoint()) {
  void bootstrap();
}
