import { NotFoundException } from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  ESCROW_COLUMNS,
  toEscrowResponse,
  toWebhookResponse,
  type EscrowResponse,
  type EscrowRow,
  type RpcWebhookResult,
  type WebhookResponse,
} from './payments.contract.js';
import { mapPspDatabaseError } from './payments.errors.js';

/**
 * The two payment reads.
 *
 * The webhook runs as `anon`: `tld_psp_event_record` is the only function with
 * PUBLIC EXECUTE and it decides everything itself, so the API never carries a
 * user token here and never re-checks a rule the database already enforces.
 * The escrow read runs as the caller, so row-level security decides what exists
 * and a trip that is not visible answers exactly like a trip that is absent.
 * A settlement that leaves a dispute needs a ruling bound to a consumed `aal2`
 * challenge (migration #28, `tld_escrow_assert_invariants`); the webhook path
 * itself is gated in `tld_psp_event_record` (migration #27).
 */

export interface PspEventInput {
  /** The exact bytes of the request body. Never re-serialised: the signature covers them. */
  rawBody: string;
  signature: string;
  timestamp: number;
}

const ESCROW_NOT_FOUND_BODY = {
  code: 'ESCROW_NOT_FOUND',
  message: 'the escrow does not exist or is not visible to you',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

async function call<T>(work: () => PromiseLike<unknown>): Promise<T | null> {
  let result: unknown;

  try {
    result = await work();
  } catch (error) {
    throw mapPspDatabaseError(error);
  }

  if (!isRecord(result)) {
    throw mapPspDatabaseError(result);
  }

  const { data, error } = result as { data?: unknown; error?: unknown };

  if (error !== null && error !== undefined) {
    throw mapPspDatabaseError(error);
  }

  return (data ?? null) as T | null;
}

export async function recordPspEvent(
  client: SupabaseClient,
  input: PspEventInput,
): Promise<WebhookResponse> {
  const data = await call<RpcWebhookResult>(() =>
    client.rpc('tld_psp_event_record', {
      p_raw_body: input.rawBody,
      p_signature: input.signature,
      p_timestamp: input.timestamp,
    }),
  );

  return toWebhookResponse(data ?? {});
}

export async function getEscrowForTrip(
  client: SupabaseClient,
  tripId: string,
): Promise<EscrowResponse> {
  const row = await call<EscrowRow>(() =>
    client.from('escrows').select(ESCROW_COLUMNS).eq('trip_id', tripId).maybeSingle(),
  );

  if (row === null) {
    throw new NotFoundException(ESCROW_NOT_FOUND_BODY);
  }

  return toEscrowResponse(row);
}
