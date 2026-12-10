/**
 * Column lists and transport shapes for `public.trips` and
 * `public.shipment_documents`.
 *
 * Both lists are explicit because `trips.schema.spec.ts` checks every name
 * against the real catalog: a dropped or renamed column fails a test here
 * instead of at runtime, and no endpoint ever sends `select('*')`.
 */

export const TRIP_COLUMNS = [
  'id',
  'offer_id',
  'load_id',
  'driver_id',
  'trip_status',
  'scheduled_at',
  'en_route_at',
  'arrived_at',
  'completed_at',
  'cancelled_at',
  'disputed_at',
  'cancellation_reason',
  'dispute_reason',
  'created_at',
  'updated_at',
  'metadata',
  'tare_weight_kg',
  'laden_weight_kg',
  'weight_discrepancy_status',
] as const;

export const TRIP_SELECT = TRIP_COLUMNS.join(', ');

/**
 * The columns a presence probe reads. Departing and listing documents need to
 * know that the trip exists and is visible to the caller; nothing else.
 */
export const TRIP_PROBE_SELECT = 'id';

export const DOCUMENT_COLUMNS = [
  'id',
  'trip_id',
  'document_type',
  'storage_key',
  'consignment_note_number',
  'issuing_company',
  'issue_date',
  'weight_kg',
  'recorded_by',
  'recorded_at',
  'content_sha256',
  'mime_type',
] as const;

export const DOCUMENT_SELECT = DOCUMENT_COLUMNS.join(', ');

export interface TripRow {
  id: string;
  offer_id: string;
  load_id: string;
  driver_id: string;
  trip_status: string;
  scheduled_at: string | null;
  en_route_at: string | null;
  arrived_at: string | null;
  completed_at: string | null;
  cancelled_at: string | null;
  disputed_at: string | null;
  cancellation_reason: string | null;
  dispute_reason: string | null;
  created_at: string;
  updated_at: string;
  metadata: Record<string, unknown> | null;
  tare_weight_kg: string | number | null;
  laden_weight_kg: string | number | null;
  weight_discrepancy_status: string;
}

export interface DocumentRow {
  id: string;
  trip_id: string;
  document_type: string;
  storage_key: string;
  consignment_note_number: string | null;
  issuing_company: string | null;
  issue_date: string | null;
  weight_kg: string | number | null;
  recorded_by: string;
  recorded_at: string;
  content_sha256: string;
  mime_type: string;
}

/** The trip as the API returns it. Database column names never leave this file. */
export interface TripResponse {
  id: string;
  offerId: string;
  loadId: string;
  driverId: string;
  tripStatus: string;
  scheduledAt: string | null;
  enRouteAt: string | null;
  arrivedAt: string | null;
  completedAt: string | null;
  cancelledAt: string | null;
  disputedAt: string | null;
  cancellationReason: string | null;
  disputeReason: string | null;
  createdAt: string;
  updatedAt: string;
  metadata: Record<string, unknown>;
  /** `bigint` in the database, a canonical decimal string on the wire. */
  tareWeightKg: string | null;
  ladenWeightKg: string | null;
  weightDiscrepancyStatus: string;
}

export interface DocumentResponse {
  id: string;
  tripId: string;
  documentType: string;
  storageKey: string;
  consignmentNoteNumber: string | null;
  issuingCompany: string | null;
  issueDate: string | null;
  weightKg: string | null;
  recordedBy: string;
  recordedAt: string;
  contentSha256: string;
  mimeType: string;
}

export interface TripListResponse {
  items: TripResponse[];
  limit: number;
  offset: number;
  hasMore: boolean;
}

export interface DocumentListResponse {
  items: DocumentResponse[];
  limit: number;
  offset: number;
  hasMore: boolean;
}

function decimalOrNull(value: string | number | null): string | null {
  return value === null ? null : String(value);
}

export function toTripResponse(row: TripRow): TripResponse {
  return {
    id: row.id,
    offerId: row.offer_id,
    loadId: row.load_id,
    driverId: row.driver_id,
    tripStatus: row.trip_status,
    scheduledAt: row.scheduled_at,
    enRouteAt: row.en_route_at,
    arrivedAt: row.arrived_at,
    completedAt: row.completed_at,
    cancelledAt: row.cancelled_at,
    disputedAt: row.disputed_at,
    cancellationReason: row.cancellation_reason,
    disputeReason: row.dispute_reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    metadata: row.metadata ?? {},
    tareWeightKg: decimalOrNull(row.tare_weight_kg),
    ladenWeightKg: decimalOrNull(row.laden_weight_kg),
    weightDiscrepancyStatus: row.weight_discrepancy_status,
  };
}

export function toDocumentResponse(row: DocumentRow): DocumentResponse {
  return {
    id: row.id,
    tripId: row.trip_id,
    documentType: row.document_type,
    storageKey: row.storage_key,
    consignmentNoteNumber: row.consignment_note_number,
    issuingCompany: row.issuing_company,
    issueDate: row.issue_date,
    weightKg: decimalOrNull(row.weight_kg),
    recordedBy: row.recorded_by,
    recordedAt: row.recorded_at,
    contentSha256: row.content_sha256,
    mimeType: row.mime_type,
  };
}
