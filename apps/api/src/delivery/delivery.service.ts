import { NotFoundException } from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';
import { randomUUID } from 'node:crypto';

import {
  CONFIRMATION_COLUMNS,
  DELIVERY_TRIP_COLUMNS,
  RULING_COLUMNS,
  toConfirmationResponse,
  toDeliveryStatusResponse,
  toRulingResponse,
  type ConfirmationResponse,
  type ConfirmationRow,
  type DeliveryStatusResponse,
  type DeliveryTripRow,
  type RulingResponse,
  type RulingRow,
  type SignatureChallengeResponse,
} from './delivery.contract.js';
import { mapDeliveryDatabaseError } from './delivery.errors.js';
import type {
  CreateConfirmationPayload,
  CreateRulingPayload,
  CreateSignaturePayload,
} from './delivery.validation.js';

/**
 * The delivery queries.
 *
 * Every call carries the caller's token, so row-level security decides what
 * exists. Completion runs through `public.tld_trip_complete`, which is the only
 * path to `completed` or `disputed` from this API; the function itself checks
 * the driver, the gates and the weight rule, so this layer never re-implements
 * one in TypeScript. The weight review refuses to arbitrate a discrepancy on a
 * ruling that is not bound to a consumed `aal2` challenge (migration #28,
 * `tld_trip_weight_review`).
 */

const TRIP_NOT_FOUND_BODY = {
  code: 'TRIP_NOT_FOUND',
  message: 'the trip does not exist or is not visible to you',
};

export function deliveryTripNotFound(): NotFoundException {
  return new NotFoundException(TRIP_NOT_FOUND_BODY);
}

async function run<T>(work: () => PromiseLike<unknown>): Promise<T | null> {
  let result: unknown;

  try {
    result = await work();
  } catch (error) {
    throw mapDeliveryDatabaseError(error);
  }

  const { data, error } = result as { data?: unknown; error?: unknown };

  if (error !== null && error !== undefined) {
    throw mapDeliveryDatabaseError(error);
  }

  return (data ?? null) as T | null;
}

async function requireVisibleTrip(client: SupabaseClient, tripId: string): Promise<void> {
  const probe = await run<{ id: string }>(() =>
    client.from('trips').select('id').eq('id', tripId).maybeSingle(),
  );

  if (probe === null) {
    throw deliveryTripNotFound();
  }
}

/**
 * Records the receipt confirmation.
 *
 * `notes` is validated by the route but not stored: `electronic_confirmations`
 * has no notes column and Migration #21 adds none, so the value is accepted for
 * the client's benefit and dropped here rather than written somewhere it does
 * not belong.
 */
export async function createConfirmation(
  client: SupabaseClient,
  tripId: string,
  userId: string,
  payload: CreateConfirmationPayload,
): Promise<ConfirmationResponse> {
  await requireVisibleTrip(client, tripId);

  const row = await run<ConfirmationRow>(() =>
    client
      .from('electronic_confirmations')
      .insert({
        trip_id: tripId,
        confirmation_type: 'delivery_confirmation',
        decision: payload.decision,
        confirmed_by: userId,
        challenge_id: randomUUID(),
        content_hash: payload.contentHash,
        document_hashes: [payload.documentHash],
      })
      .select(CONFIRMATION_COLUMNS)
      .single(),
  );

  if (row === null) {
    throw deliveryTripNotFound();
  }

  return toConfirmationResponse(row);
}

/** Runs the single backend completion path and reports the resulting state. */
export async function completeTrip(
  client: SupabaseClient,
  tripId: string,
): Promise<DeliveryStatusResponse> {
  const completed = await run<DeliveryTripRow | DeliveryTripRow[]>(() =>
    client.rpc('tld_trip_complete', { p_trip_id: tripId }),
  );

  const row = Array.isArray(completed) ? (completed[0] ?? null) : completed;

  if (row === null) {
    throw deliveryTripNotFound();
  }

  return getDeliveryStatus(client, tripId);
}

/**
 * Records an arbitration ruling. `mfa_verified` is always false here: this API
 * has no verified second factor, and `release_approved` needs one, so the
 * database refuses that label and the route answers 409.
 */
export async function createRuling(
  client: SupabaseClient,
  tripId: string,
  userId: string,
  payload: CreateRulingPayload,
): Promise<RulingResponse> {
  await requireVisibleTrip(client, tripId);

  const row = await run<RulingRow>(() =>
    client
      .from('arbitration_rulings')
      .insert({
        trip_id: tripId,
        ruling: payload.decision,
        ruled_by: userId,
        mfa_verified: false,
        reason: payload.rationale,
      })
      .select(RULING_COLUMNS)
      .single(),
  );

  if (row === null) {
    throw deliveryTripNotFound();
  }

  return toRulingResponse(row);
}

export async function getDeliveryStatus(
  client: SupabaseClient,
  tripId: string,
): Promise<DeliveryStatusResponse> {
  const trip = await run<DeliveryTripRow>(() =>
    client.from('trips').select(DELIVERY_TRIP_COLUMNS).eq('id', tripId).maybeSingle(),
  );

  if (trip === null) {
    throw deliveryTripNotFound();
  }

  const confirmation = await run<ConfirmationRow>(() =>
    client
      .from('electronic_confirmations')
      .select(CONFIRMATION_COLUMNS)
      .eq('trip_id', tripId)
      .eq('confirmation_type', 'delivery_confirmation')
      .order('confirmed_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(1)
      .maybeSingle(),
  );

  const ruling = await run<RulingRow>(() =>
    client
      .from('arbitration_rulings')
      .select(RULING_COLUMNS)
      .eq('trip_id', tripId)
      .order('ruled_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(1)
      .maybeSingle(),
  );

  return toDeliveryStatusResponse(trip, confirmation, ruling);
}

/**
 * Issues the one-time signature challenge. The database decides who may ask
 * (a party of the trip), which content is signed (it derives the hash itself)
 * and how long the challenge lives.
 */
export async function issueDeliveryChallenge(
  client: SupabaseClient,
  tripId: string,
): Promise<SignatureChallengeResponse> {
  const row = await run<{
    id: string;
    trip_id: string;
    content_hash: string;
    expires_at: string;
  }>(() => client.rpc('tld_delivery_challenge_issue', { p_trip_id: tripId, p_ttl_seconds: 300 }));

  if (row === null) {
    throw deliveryTripNotFound();
  }

  return {
    challengeId: row.id,
    tripId: row.trip_id,
    contentHash: row.content_hash,
    expiresAt: row.expires_at,
  };
}

/**
 * Signs the challenge: the database re-derives the content hash, requires a
 * fresh OTP proof for the caller's phone and token, consumes the challenge and
 * writes the append-only confirmation linked to it.
 */
export async function signDelivery(
  client: SupabaseClient,
  tripId: string,
  payload: CreateSignaturePayload,
): Promise<ConfirmationResponse> {
  const row = await run<ConfirmationRow>(() =>
    client.rpc('tld_delivery_sign', {
      p_trip_id: tripId,
      p_challenge_id: payload.challengeId,
      p_decision: payload.decision,
    }),
  );

  if (row === null) {
    throw deliveryTripNotFound();
  }

  return toConfirmationResponse(row);
}
