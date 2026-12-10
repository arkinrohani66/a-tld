/**
 * Wire shapes for the dispute surface. Every timestamp is carried as the
 * opaque string the database returned: nothing here parses a date, because a
 * JavaScript Date silently truncates the microseconds a cursor or a stale
 * comparison depends on.
 */

export const DISPUTE_STATUS_FILTERS = ['open', 'final', 'all'] as const;
export type DisputeStatusFilter = (typeof DISPUTE_STATUS_FILTERS)[number];

export const RULING_OUTCOMES = ['release_approved', 'release_denied', 'kept_in_dispute'] as const;
export type RulingOutcome = (typeof RULING_OUTCOMES)[number];

export interface DisputeListItem {
  tripId: string;
  escrowId: string;
  escrowStatus: string;
  tripStatus: string;
  disputeReason: string | null;
  disputedAt: string | null;
  grossAmountIrr: string;
  platformFeeBps: number;
  taxBps: number;
  platformFeeIrr: string;
  taxOnFeeIrr: string;
  netDriverAmountIrr: string;
}

export interface DisputePage {
  items: DisputeListItem[];
  nextCursor: string | null;
}

export interface DisputeDocument {
  id: string;
  documentType: string;
  storageKey: string;
  contentSha256: string;
  consignmentNoteNumber: string | null;
  weightKg: string | null;
  mimeType: string | null;
  recordedBy: string;
  recordedAt: string;
}

export interface DisputeConfirmation {
  id: string;
  confirmationType: string;
  decision: string;
  contentHash: string;
  confirmedBy: string;
  confirmedAt: string;
}

export interface DisputeDetail {
  trip: Record<string, unknown>;
  escrow: Record<string, unknown>;
  consignmentNoteNumber: string | null;
  documents: DisputeDocument[];
  electronicConfirmations: DisputeConfirmation[];
  rulingCount: number;
}

export interface LedgerTransaction {
  id: string;
  purpose: string;
  idempotencyKey: string;
  reversesTransactionId: string | null;
  createdAt: string;
}

export interface LedgerEntry {
  transactionId: string;
  accountCode: string;
  entryType: string;
  amountIrr: string;
}

export interface DisputeLedger {
  escrowId: string;
  transactions: LedgerTransaction[];
  entries: LedgerEntry[];
  totalDebitIrr: string;
  totalCreditIrr: string;
  balanced: boolean;
}

export interface DisputeRuling {
  id: string;
  tripId: string;
  ruling: string;
  ruledBy: string;
  mfaVerified: boolean;
  reason: string;
  ruledAt: string;
}

export interface ChallengeResponse {
  challengeId: string;
  expiresAt: string;
}

export interface RulingResponse {
  ruling: DisputeRuling;
  escrowStatus: string;
}

export interface ChallengeBody {
  intendedOutcome: RulingOutcome;
  contentHash: string;
  ttlSeconds: number;
}

export interface RulingBody {
  outcome: RulingOutcome;
  reason: string;
  challengeId: string | null;
  expectedEscrowStatus: string;
  contentHash: string;
}
