import type { SupabaseClient } from '@supabase/supabase-js';

import { mapTripDatabaseError } from './trips.errors.js';
import { tripNotFound } from './trips.service.js';
import type { CreateLocationPayload } from './trip-locations.validation.js';

/** One position report as the API returns it. */
export interface LocationResponse {
  latitude: number;
  longitude: number;
  accuracyM: number | null;
  headingDeg: number | null;
  speedMps: number | null;
  recordedAt: string;
}

interface LocationRow {
  latitude: number;
  longitude: number;
  accuracy_m: number | null;
  heading_deg: number | null;
  speed_mps: number | null;
  recorded_at: string;
}

function toLocationResponse(row: LocationRow): LocationResponse {
  return {
    latitude: row.latitude,
    longitude: row.longitude,
    accuracyM: row.accuracy_m,
    headingDeg: row.heading_deg,
    speedMps: row.speed_mps,
    recordedAt: row.recorded_at,
  };
}

const LATEST_SELECT = 'latitude, longitude, accuracy_m, heading_deg, speed_mps, recorded_at';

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

/**
 * The driver appends one report. The trip must be visible to the caller first,
 * so a missing trip is a 404; then the database guard decides whether the trip
 * is under way and belongs to this driver. A refused write is a 403/422 from the
 * mapped database error, never a silent no-op.
 */
export async function reportLocation(
  client: SupabaseClient,
  tripId: string,
  driverId: string,
  payload: CreateLocationPayload,
): Promise<LocationResponse> {
  const probe = await run<{ id: string }>(() =>
    client.from('trips').select('id').eq('id', tripId).maybeSingle(),
  );

  if (probe === null) {
    throw tripNotFound();
  }

  const row = await run<LocationRow>(() =>
    client
      .from('trip_locations')
      .insert({
        trip_id: tripId,
        driver_id: driverId,
        latitude: payload.latitude,
        longitude: payload.longitude,
        accuracy_m: payload.accuracyM,
        heading_deg: payload.headingDeg,
        speed_mps: payload.speedMps,
        ...(payload.recordedAt === null ? {} : { recorded_at: payload.recordedAt }),
      })
      .select(LATEST_SELECT)
      .maybeSingle(),
  );

  if (row === null) {
    throw tripNotFound();
  }

  return toLocationResponse(row);
}

/**
 * The newest report of one trip, for a map poll. The trip must be visible to
 * the caller; then RLS on the location table decides whether a row comes back.
 * A trip nobody follows yet answers `null` rather than 404.
 */
export async function latestLocation(
  client: SupabaseClient,
  tripId: string,
): Promise<LocationResponse | null> {
  const probe = await run<{ id: string }>(() =>
    client.from('trips').select('id').eq('id', tripId).maybeSingle(),
  );

  if (probe === null) {
    throw tripNotFound();
  }

  const row = await run<LocationRow>(() =>
    client
      .from('trip_locations')
      .select(LATEST_SELECT)
      .eq('trip_id', tripId)
      .order('recorded_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(1)
      .maybeSingle(),
  );

  return row === null ? null : toLocationResponse(row);
}
