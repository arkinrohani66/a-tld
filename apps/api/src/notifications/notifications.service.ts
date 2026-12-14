import { HttpException, Injectable } from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';

import { mapDatabaseError } from '../errors/database-error.js';

/** One notification as the mobile app renders it. Amounts stay strings. */
export interface NotificationView {
  id: string;
  kind: string;
  body: string;
  readAt: string | null;
  createdAt: string;
}

interface NotificationRow {
  id: string;
  kind: string;
  body: string;
  read_at: string | null;
  created_at: string;
}

/**
 * Reads the caller's own feed through RLS. No query filters by user_id here:
 * the policy of Migration #30 decides ownership, and duplicating it in
 * JavaScript would be a second, weaker source of truth.
 */
@Injectable()
export class NotificationsService {
  async list(client: SupabaseClient, limit: number): Promise<{ items: NotificationView[] }> {
    const { data, error } = await client
      .from('notifications')
      .select('id, kind, body, read_at, created_at')
      .order('created_at', { ascending: false })
      .limit(limit);
    if (error) {
      throw databaseException(error);
    }
    return { items: ((data ?? []) as NotificationRow[]).map(toView) };
  }

  async detail(client: SupabaseClient, id: string): Promise<NotificationView | null> {
    const { data, error } = await client
      .from('notifications')
      .select('id, kind, body, read_at, created_at')
      .eq('id', id)
      .maybeSingle();
    if (error) {
      throw databaseException(error);
    }
    return data ? toView(data as NotificationRow) : null;
  }

  async markRead(client: SupabaseClient, id: string): Promise<NotificationView | null> {
    const { data, error } = await client
      .from('notifications')
      .update({ read_at: new Date().toISOString() })
      .eq('id', id)
      .select('id, kind, body, read_at, created_at')
      .maybeSingle();
    if (error) {
      throw databaseException(error);
    }
    return data ? toView(data as unknown as NotificationRow) : null;
  }
}

/**
 * Nest turns a thrown plain object into a generic 500, so the mapped status and
 * code have to travel inside an HttpException — the shape the other modules use.
 */
function databaseException(error: unknown): HttpException {
  const mapped = mapDatabaseError(error);
  return new HttpException(
    { statusCode: mapped.statusCode, code: mapped.code, message: mapped.message },
    mapped.statusCode,
  );
}

function toView(row: NotificationRow): NotificationView {
  return {
    id: String(row.id),
    kind: String(row.kind),
    body: String(row.body),
    readAt: row.read_at === null || row.read_at === undefined ? null : String(row.read_at),
    createdAt: String(row.created_at),
  };
}
