import { NotFoundException } from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';

import { mapTripDatabaseError } from './trips.errors.js';
import {
  DOCUMENT_SELECT,
  TRIP_PROBE_SELECT,
  TRIP_SELECT,
  toDocumentResponse,
  toTripResponse,
  type DocumentListResponse,
  type DocumentResponse,
  type DocumentRow,
  type TripListResponse,
  type TripResponse,
  type TripRow,
} from './trips.contract.js';
import type { CreateDocumentPayload } from './trips.validation.js';
import type { Page } from '../loads/loads.validation.js';

/**
 * Every query the trip endpoints run.
 *
 * The client is the caller's own, carrying the caller's token: row-level
 * security decides what exists, and the database decides every rule. Reads
 * return 0 rows for a row the caller may not see, so each path that needs one
 * answers 404 itself — with one body, identical on every route.
 */

const TRIP_NOT_FOUND_BODY = {
  code: 'TRIP_NOT_FOUND',
  message: 'the trip does not exist or is not visible to you',
};

export function tripNotFound(): NotFoundException {
  return new NotFoundException(TRIP_NOT_FOUND_BODY);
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
    client.from('trips').select(TRIP_PROBE_SELECT).eq('id', tripId).maybeSingle(),
  );

  if (probe === null) {
    throw tripNotFound();
  }
}

export async function listTrips(
  client: SupabaseClient,
  page: Page,
  status: string | undefined,
): Promise<TripListResponse> {
  const rows = await run<TripRow[]>(() => {
    const query = client
      .from('trips')
      .select(TRIP_SELECT)
      .order('created_at', { ascending: false })
      .order('id', { ascending: false });

    return (status === undefined ? query : query.eq('trip_status', status)).range(
      page.offset,
      page.offset + page.limit,
    );
  });

  const all = rows ?? [];
  const items = all.slice(0, page.limit).map(toTripResponse);

  return { items, limit: page.limit, offset: page.offset, hasMore: all.length > page.limit };
}

export async function getTrip(client: SupabaseClient, tripId: string): Promise<TripResponse> {
  const row = await run<TripRow>(() =>
    client.from('trips').select(TRIP_SELECT).eq('id', tripId).maybeSingle(),
  );

  if (row === null) {
    throw tripNotFound();
  }

  return toTripResponse(row);
}

export async function listDocuments(
  client: SupabaseClient,
  tripId: string,
  page: Page,
): Promise<DocumentListResponse> {
  await requireVisibleTrip(client, tripId);

  const rows = await run<DocumentRow[]>(() =>
    client
      .from('shipment_documents')
      .select(DOCUMENT_SELECT)
      .eq('trip_id', tripId)
      .order('recorded_at', { ascending: false })
      .order('id', { ascending: false })
      .range(page.offset, page.offset + page.limit),
  );

  const all = rows ?? [];
  const items = all.slice(0, page.limit).map(toDocumentResponse);

  return { items, limit: page.limit, offset: page.offset, hasMore: all.length > page.limit };
}

export async function createDocument(
  client: SupabaseClient,
  tripId: string,
  payload: CreateDocumentPayload,
  recordedBy: string,
): Promise<DocumentResponse> {
  await requireVisibleTrip(client, tripId);

  const row = await run<DocumentRow>(() =>
    client
      .from('shipment_documents')
      .insert({
        trip_id: tripId,
        document_type: payload.documentType,
        storage_key: payload.storageKey,
        consignment_note_number: payload.consignmentNoteNumber,
        issuing_company: payload.issuingCompany,
        issue_date: payload.issueDate,
        weight_kg: payload.weightKg,
        recorded_by: recordedBy,
        content_sha256: payload.contentSha256,
        mime_type: payload.mimeType,
      })
      .select(DOCUMENT_SELECT)
      .maybeSingle(),
  );

  if (row === null) {
    throw new NotFoundException({
      code: 'DOCUMENT_NOT_RETURNED',
      message: 'the document was recorded but is not visible to the caller',
    });
  }

  return toDocumentResponse(row);
}

/**
 * `scheduled -> en_route`. The read first, so an invisible or missing trip is a
 * 404 rather than a silent no-op; then one UPDATE whose only writable column is
 * `trip_status`, and the database stamps `en_route_at` and applies the tare and
 * consignment gates itself.
 */
export async function departTrip(client: SupabaseClient, tripId: string): Promise<TripResponse> {
  await requireVisibleTrip(client, tripId);

  const row = await run<TripRow>(() =>
    client
      .from('trips')
      .update({ trip_status: 'en_route' })
      .eq('id', tripId)
      .select(TRIP_SELECT)
      .maybeSingle(),
  );

  if (row === null) {
    throw tripNotFound();
  }

  return toTripResponse(row);
}
