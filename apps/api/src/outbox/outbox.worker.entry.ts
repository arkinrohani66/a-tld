import 'reflect-metadata';

import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';

import { AppModule } from '../app.module.js';
import { OutboxWorker } from './outbox.worker.js';
import { loadSupabaseConfig } from '../supabase/supabase-config.js';

const DEFAULT_INTERVAL_MS = 5000;

/**
 * Standalone outbox dispatcher: an always-on process for hosts where the API
 * itself is serverless (Vercel) and cannot keep an interval loop alive.
 *
 * It boots the full Nest context (the worker needs the service-role factory)
 * but never listens on a port. Deployment sets OUTBOX_WORKER_ENABLED=true and
 * this becomes the only process draining `notification_outbox`; the API
 * deployment keeps it false so rows are not claimed twice.
 */
async function main(): Promise<void> {
  loadSupabaseConfig(process.env);

  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn', 'log'],
  });
  app.enableShutdownHooks();

  const worker = app.get(OutboxWorker);
  const raw = (process.env.OUTBOX_WORKER_INTERVAL_MS ?? '').trim();
  const parsed = Number.parseInt(raw, 10);
  const interval = Number.isInteger(parsed) && parsed >= 1000 ? parsed : DEFAULT_INTERVAL_MS;

  const started = worker.start(interval);
  const logger = new Logger('OutboxWorkerEntry');
  if (!started) {
    logger.error('the outbox worker could not start (SUPABASE_SERVICE_ROLE_KEY missing?)');
    await app.close();
    process.exitCode = 1;
    return;
  }

  logger.log(`outbox worker running every ${interval}ms`);

  // Keep the process alive until a signal; enableShutdownHooks closes it.
  const forever = new Promise<void>(() => {});
  await forever;
}

await main();
