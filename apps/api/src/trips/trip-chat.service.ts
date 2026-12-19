import { NotFoundException } from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';

import { mapTripDatabaseError } from './trips.errors.js';
import { tripNotFound } from './trips.service.js';

/** One chat message as the API returns it. */
export interface TripMessageResponse {
  id: string;
  tripId: string;
  senderId: string;
  body: string;
  createdAt: string;
}

interface TripMessageRow {
  id: string;
  trip_id: string;
  sender_id: string;
  body: string;
  created_at: string;
}

export const MESSAGE_COLUMNS = 'id,trip_id,sender_id,body,created_at';

function toMessageResponse(row: TripMessageRow): TripMessageResponse {
  return {
    id: row.id,
    tripId: row.trip_id,
    senderId: row.sender_id,
    body: row.body,
    createdAt: row.created_at,
  };
}

async function run<T>(work: () => PromiseLike<unknown>): Promise<T | null> {
  let result: unknown;

  try {
    result = await work();
  } catch (error) {
    throw mapTripDatabaseError(error);
  }

  const { data, error } = result as { data?: unknown; error?: unknown };

  if (error !== null && error !== undefined) {
    throw mapTripDatabaseError(error);
  }

  return (data ?? null) as T | null;
}

async function requireVisibleTrip(client: SupabaseClient, tripId: string): Promise<void> {
  const probe = await run<{ id: string }>(() =>
    client.from('trips').select('id').eq('id', tripId).maybeSingle(),
  );

  if (probe === null) {
    throw tripNotFound();
  }
}

export interface MessagePage {
  items: TripMessageResponse[];
  after: string | null;
  hasMore: boolean;
}

/**
 * One page of a trip's chat, oldest first. `after` is the last message id the
 * caller already has, so a poll appends instead of re-reading everything.
 */
export async function listMessages(
  client: SupabaseClient,
  tripId: string,
  after: string | null,
  limit: number,
): Promise<MessagePage> {
  await requireVisibleTrip(client, tripId);

  let query = client
    .from('trip_messages')
    .select(MESSAGE_COLUMNS)
    .eq('trip_id', tripId)
    .order('created_at', { ascending: true })
    .order('id', { ascending: true });

  if (after !== null) {
    // The cursor is a message id: read its timestamp, then take what follows.
    const cursor = await run<{ created_at: string }>(() =>
      client.from('trip_messages').select('created_at').eq('id', after).maybeSingle(),
    );
    if (cursor !== null) {
      query = query.gt('created_at', cursor.created_at);
    }
  }

  const rows = await run<TripMessageRow[]>(() => query.limit(limit + 1));

  const all = rows ?? [];
  const items = all.slice(0, limit).map(toMessageResponse);

  return {
    items,
    after: items.length > 0 ? (items[items.length - 1]?.id ?? null) : after,
    hasMore: all.length > limit,
  };
}

/** The caller sends one message; the database guard decides whether it may. */
export async function sendMessage(
  client: SupabaseClient,
  tripId: string,
  senderId: string,
  body: string,
): Promise<TripMessageResponse> {
  await requireVisibleTrip(client, tripId);

  const row = await run<TripMessageRow>(() =>
    client
      .from('trip_messages')
      .insert({ trip_id: tripId, sender_id: senderId, body })
      .select(MESSAGE_COLUMNS)
      .maybeSingle(),
  );

  if (row === null) {
    throw new NotFoundException({
      code: 'MESSAGE_NOT_RETURNED',
      message: 'the message was recorded but is not visible to the caller',
    });
  }

  return toMessageResponse(row);
}
