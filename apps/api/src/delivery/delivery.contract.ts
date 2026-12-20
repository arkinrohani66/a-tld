/**
 * The delivery surface: what a client sends and what it receives.
 *
 * Every field here is camelCase and every timestamp is an ISO string, matching
 * the rest of the API. The database columns behind them are listed next to the
 * mapper so a reader can see the whole translation in one place.
 */

/** A receipt confirmation as the API stores it in `public.electronic_confirmations`. */
export interface ConfirmationResponse {
  id: string;
  tripId: string;
  decision: ConfirmationDecision;
  contentHash: string;
  documentHash: string;
  confirmedBy: string;
  confirmedAt: string;
}

export type ConfirmationDecision = 'accepted' | 'rejected';

/** The labels `public.arbitration_rulings_ruling_check` allows, nothing else. */
export type ArbitrationDecision = 'release_approved' | 'release_denied' | 'kept_in_dispute';

export interface RulingResponse {
  id: string;
  tripId: string;
  decision: ArbitrationDecision;
  rationale: string;
  ruledBy: string;
  ruledAt: string;
}

/** The trip fields completion changes, plus the two records that decide it. */
export interface DeliveryStatusResponse {
  tripId: string;
  tripStatus: string;
  completedAt: string | null;
  disputedAt: string | null;
  disputeReason: string | null;
  weightDiscrepancyStatus: string;
  confirmation: ConfirmationResponse | null;
  ruling: RulingResponse | null;
}

/** One open signature challenge: what will be signed and until when. */
export interface SignatureChallengeResponse {
  challengeId: string;
  tripId: string;
  /** The canonical content hash the database derived; the signature covers it. */
  contentHash: string;
  expiresAt: string;
}

export const CONFIRMATION_COLUMNS =
  'id, trip_id, decision, content_hash, document_hashes, confirmed_by, confirmed_at';
export const RULING_COLUMNS = 'id, trip_id, ruling, reason, ruled_by, ruled_at';
export const DELIVERY_TRIP_COLUMNS =
  'id, trip_status, completed_at, disputed_at, dispute_reason, weight_discrepancy_status';

export interface ConfirmationRow {
  id: string;
  trip_id: string;
  decision: ConfirmationDecision;
  content_hash: string;
  document_hashes: string[] | null;
  confirmed_by: string;
  confirmed_at: string;
}

export interface RulingRow {
  id: string;
  trip_id: string;
  ruling: ArbitrationDecision;
  reason: string;
  ruled_by: string;
  ruled_at: string;
}

export interface DeliveryTripRow {
  id: string;
  trip_status: string;
  completed_at: string | null;
  disputed_at: string | null;
  dispute_reason: string | null;
  weight_discrepancy_status: string;
}

export function toConfirmationResponse(row: ConfirmationRow): ConfirmationResponse {
  return {
    id: row.id,
    tripId: row.trip_id,
    decision: row.decision,
    contentHash: row.content_hash,
    documentHash: row.document_hashes?.[0] ?? '',
    confirmedBy: row.confirmed_by,
    confirmedAt: row.confirmed_at,
  };
}

export function toRulingResponse(row: RulingRow): RulingResponse {
  return {
    id: row.id,
    tripId: row.trip_id,
    decision: row.ruling,
    rationale: row.reason,
    ruledBy: row.ruled_by,
    ruledAt: row.ruled_at,
  };
}

export function toDeliveryStatusResponse(
  trip: DeliveryTripRow,
  confirmation: ConfirmationRow | null,
  ruling: RulingRow | null,
): DeliveryStatusResponse {
  return {
    tripId: trip.id,
    tripStatus: trip.trip_status,
    completedAt: trip.completed_at,
    disputedAt: trip.disputed_at,
    disputeReason: trip.dispute_reason,
    weightDiscrepancyStatus: trip.weight_discrepancy_status,
    confirmation: confirmation === null ? null : toConfirmationResponse(confirmation),
    ruling: ruling === null ? null : toRulingResponse(ruling),
  };
}
