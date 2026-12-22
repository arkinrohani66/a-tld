import { Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';

import { ServiceRoleClientFactory } from '../supabase/service-role.factory.js';

/** One row as `tld_outbox_claim` returns it. */
export interface OutboxRow {
  id: string;
  kind: string;
  recipient_id: string;
  payload: Record<string, unknown> | null;
  attempts: number;
}

export interface OutboxRun {
  claimed: number;
  sent: number;
  failed: number;
  /** The claim itself failed; nothing was dispatched and the error is logged. */
  claimFailed: boolean;
}

const MAX_ERROR_LENGTH = 2000;

/**
 * The outbox kinds the dispatcher knows how to turn into a notification.
 *
 * `notification` is the generic kind; `load_match` is what Migration #35's
 * auto dispatch enqueues for every eligible driver when a load is posted.
 * Anything else is parked with an explicit reason instead of being guessed.
 */
export const SUPPORTED_OUTBOX_KINDS: ReadonlySet<string> = new Set(['notification', 'load_match']);

function message(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.slice(0, MAX_ERROR_LENGTH);
}

/**
 * Drains `notification_outbox`.
 *
 * The database owns the queue: `tld_outbox_claim` takes rows with SKIP LOCKED
 * and moves them to `processing`, `tld_outbox_mark_sent` finishes them, and
 * `tld_outbox_mark_failed` returns them to `pending` with a five minute backoff
 * until five attempts are spent (Migration #31). This class only decides what a
 * row means — today the one kind is `notification`, which becomes a row in
 * `notifications` — and it runs on the service-role client, because the outbox
 * has no policy or grant for any client role.
 */
@Injectable()
export class OutboxWorker implements OnApplicationShutdown {
  private readonly logger = new Logger(OutboxWorker.name);
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly clients: ServiceRoleClientFactory) {}

  /** Nest calls this on SIGTERM once `app.enableShutdownHooks()` is on. */
  onApplicationShutdown(): void {
    this.stop();
  }

  /**
   * Starts the interval loop when a service-role key exists. Returns false when
   * it does not, so a deployment without the key runs without a dispatcher
   * instead of pretending to dispatch.
   */
  start(intervalMs: number): boolean {
    if (this.timer !== null) {
      return true;
    }
    const client = this.clients.create();
    if (client === null) {
      this.logger.warn('SUPABASE_SERVICE_ROLE_KEY is not set; the outbox worker stays off');
      return false;
    }
    this.timer = setInterval(() => {
      void this.runOnce(client).catch((error: unknown) => {
        this.logger.error(`outbox tick failed: ${message(error)}`);
      });
    }, intervalMs);
    this.timer.unref();
    return true;
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async runOnce(client: SupabaseClient, limit = 10): Promise<OutboxRun> {
    const claimed = await client.rpc('tld_outbox_claim', { p_limit: limit });
    if (claimed.error !== null) {
      this.logger.error(`outbox claim failed: ${claimed.error.message}`);
      return { claimed: 0, sent: 0, failed: 0, claimFailed: true };
    }

    const rows = (claimed.data ?? []) as OutboxRow[];
    let sent = 0;
    let failed = 0;

    for (const row of rows) {
      const outcome = await this.dispatch(client, row);
      if (outcome === 'sent') {
        sent += 1;
      } else {
        failed += 1;
      }
    }

    return { claimed: rows.length, sent, failed, claimFailed: false };
  }

  private async dispatch(client: SupabaseClient, row: OutboxRow): Promise<'sent' | 'failed'> {
    const rejection = this.reject(row);
    if (rejection !== null) {
      return this.markFailed(client, row.id, rejection);
    }

    const payload = row.payload as { body: string; kind?: unknown };
    const kind = typeof payload.kind === 'string' && payload.kind !== '' ? payload.kind : row.kind;
    const inserted = await client
      .from('notifications')
      .insert({ user_id: row.recipient_id, kind, body: payload.body });

    if (inserted.error !== null) {
      return this.markFailed(client, row.id, inserted.error.message);
    }

    const marked = await client.rpc('tld_outbox_mark_sent', { p_id: row.id });
    if (marked.error !== null) {
      // The notification row exists; leaving the outbox row in processing would
      // stall it, so it goes back through the retry path and the duplicate is
      // prevented by the outbox key rather than by this process.
      this.logger.error(`outbox mark_sent failed for ${row.id}: ${marked.error.message}`);
      return 'failed';
    }
    return 'sent';
  }

  /** Why this row cannot become a notification, or null when it can. */
  private reject(row: OutboxRow): string | null {
    if (!SUPPORTED_OUTBOX_KINDS.has(row.kind)) {
      return `unsupported outbox kind: ${row.kind}`;
    }
    const payload = row.payload as { body?: unknown; kind?: unknown } | null;
    const body = payload?.body;
    if (typeof body !== 'string' || body.trim() === '') {
      return 'payload.body is required for a notification';
    }
    if (body.length > 2000) {
      return 'payload.body is longer than 2000 characters';
    }
    if (payload?.kind !== undefined && (typeof payload.kind !== 'string' || payload.kind.length === 0 || payload.kind.length > 64)) {
      return 'payload.kind must be a 1..64 character string when present';
    }
    return null;
  }

  private async markFailed(client: SupabaseClient, id: string, reason: string): Promise<'failed'> {
    const marked = await client.rpc('tld_outbox_mark_failed', {
      p_id: id,
      p_error: reason.slice(0, MAX_ERROR_LENGTH),
    });
    if (marked.error !== null) {
      this.logger.error(`outbox mark_failed failed for ${id}: ${marked.error.message}`);
    }
    return 'failed';
  }
}
