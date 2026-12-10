import { HttpException, Injectable } from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';

import { mapDatabaseError } from '../errors/database-error.js';
import type {
  ChallengeBody,
  ChallengeResponse,
  DisputeDetail,
  DisputeLedger,
  DisputeListItem,
  DisputePage,
  DisputeRuling,
  RulingBody,
  RulingResponse,
} from './disputes.contract.js';
import { disputeFailureFor, toHttpException } from './disputes.errors.js';

/**
 * The dispute surface. Every call is a SECURITY DEFINER function of Migration
 * #25 that reads the caller's own role row and MFA challenge; no query is
 * built here, so no row is filtered in JavaScript. `authenticated` holds no
 * privilege on escrows, ledger_*, shipment_documents, psp_events or
 * mfa_challenges, which is why a client session cannot read them directly.
 */
@Injectable()
export class DisputesService {
  async list(
    client: SupabaseClient,
    filter: { status: string; limit: number; cursor: string | undefined },
  ): Promise<DisputePage> {
    const { data, error } = await client.rpc('tld_dispute_list', {
      p_status: filter.status,
      p_limit: filter.limit,
      p_cursor: filter.cursor ?? null,
    });
    if (error) {
      throw this.mapRpc(error);
    }
    const payload = (data ?? {}) as { items?: unknown; nextCursor?: unknown };
    const items = Array.isArray(payload.items) ? payload.items.map((row) => this.toListItem(row)) : [];
    return {
      items,
      nextCursor: typeof payload.nextCursor === 'string' ? payload.nextCursor : null,
    };
  }

  async detail(client: SupabaseClient, tripId: string): Promise<DisputeDetail> {
    const { data, error } = await client.rpc('tld_dispute_detail', { p_trip_id: tripId });
    if (error) {
      throw this.mapRpc(error);
    }
    return this.toDetail(data);
  }

  async ledger(client: SupabaseClient, tripId: string): Promise<DisputeLedger> {
    const { data, error } = await client.rpc('tld_dispute_ledger', { p_trip_id: tripId });
    if (error) {
      throw this.mapRpc(error);
    }
    const payload = (data ?? {}) as Record<string, unknown>;
    return {
      escrowId: String(payload.escrowId),
      transactions: Array.isArray(payload.transactions)
        ? payload.transactions.map((row) => {
            const tx = row as Record<string, unknown>;
            return {
              id: String(tx.id),
              purpose: String(tx.purpose),
              idempotencyKey: String(tx.idempotencyKey),
              reversesTransactionId:
                tx.reversesTransactionId === null || tx.reversesTransactionId === undefined
                  ? null
                  : String(tx.reversesTransactionId),
              createdAt: String(tx.createdAt),
            };
          })
        : [],
      entries: Array.isArray(payload.entries)
        ? payload.entries.map((row) => {
            const entry = row as Record<string, unknown>;
            return {
              transactionId: String(entry.transactionId),
              accountCode: String(entry.accountCode),
              entryType: String(entry.entryType),
              amountIrr: String(entry.amountIrr),
            };
          })
        : [],
      totalDebitIrr: String(payload.totalDebitIrr ?? '0'),
      totalCreditIrr: String(payload.totalCreditIrr ?? '0'),
      balanced: payload.balanced === true,
    };
  }

  async rulings(client: SupabaseClient, tripId: string): Promise<DisputeRuling[]> {
    const { data, error } = await client.rpc('tld_dispute_rulings', { p_trip_id: tripId });
    if (error) {
      throw this.mapRpc(error);
    }
    return Array.isArray(data) ? data.map((row) => this.toRuling(row)) : [];
  }

  async issueChallenge(
    client: SupabaseClient,
    tripId: string,
    body: ChallengeBody,
  ): Promise<ChallengeResponse> {
    const { data, error } = await client.rpc('tld_mfa_challenge_issue', {
      p_trip_id: tripId,
      p_intended_outcome: body.intendedOutcome,
      p_content_hash: body.contentHash,
      p_ttl_seconds: body.ttlSeconds,
    });
    if (error) {
      throw this.mapRpc(error);
    }
    const row = (data ?? {}) as Record<string, unknown>;
    return { challengeId: String(row.id), expiresAt: String(row.expires_at) };
  }

  async rule(client: SupabaseClient, tripId: string, body: RulingBody): Promise<RulingResponse> {
    const { data, error } = await client.rpc('tld_dispute_rule', {
      p_trip_id: tripId,
      p_outcome: body.outcome,
      p_reason: body.reason,
      p_challenge_id: body.challengeId,
      p_expected_escrow_status: body.expectedEscrowStatus,
      p_content_hash: body.contentHash,
    });
    if (error) {
      throw this.mapRpc(error);
    }
    const payload = (data ?? {}) as { ruling?: unknown; escrowStatus?: unknown };
    return {
      ruling: this.toRuling(payload.ruling),
      escrowStatus: String(payload.escrowStatus),
    };
  }

  /**
   * One mapping path for every call site.
   *
   * 1. The exact-message allowlist of Migration #25 answers the messages its
   *    functions raise by name.
   * 2. Everything else is the shared `mapDatabaseError`: an unnamed
   *    insufficient-privilege error is a 403 there, and an unrecognised error
   *    becomes the sanitised 500 with no database text in the body.
   */
  private mapRpc(error: { code?: string; message?: string }): HttpException {
    if (disputeFailureFor(error.message) !== null) {
      return toHttpException(error.message as string);
    }
    const mapped = mapDatabaseError(error);
    return new HttpException(
      { statusCode: mapped.statusCode, code: mapped.code, message: mapped.message },
      mapped.statusCode,
    );
  }

  private toListItem(row: unknown): DisputeListItem {
    const value = row as Record<string, unknown>;
    return {
      tripId: String(value.trip_id),
      escrowId: String(value.escrow_id),
      escrowStatus: String(value.escrow_status),
      tripStatus: String(value.trip_status),
      disputeReason: value.dispute_reason === null ? null : String(value.dispute_reason),
      disputedAt: value.disputed_at === null ? null : String(value.disputed_at),
      grossAmountIrr: String(value.gross_amount_irr),
      platformFeeBps: Number(value.platform_fee_bps),
      taxBps: Number(value.tax_bps),
      platformFeeIrr: String(value.platform_fee_irr),
      taxOnFeeIrr: String(value.tax_on_fee_irr),
      netDriverAmountIrr: String(value.net_driver_amount_irr),
    };
  }

  private toDetail(data: unknown): DisputeDetail {
    const value = (data ?? {}) as Record<string, unknown>;
    const documents = Array.isArray(value.documents)
      ? value.documents.map((row) => {
          const doc = row as Record<string, unknown>;
          return {
            id: String(doc.id),
            documentType: String(doc.documentType),
            storageKey: String(doc.storageKey),
            contentSha256: String(doc.contentSha256),
            consignmentNoteNumber:
              doc.consignmentNoteNumber === null ? null : String(doc.consignmentNoteNumber),
            weightKg: doc.weightKg === null || doc.weightKg === undefined ? null : String(doc.weightKg),
            mimeType: doc.mimeType === null ? null : String(doc.mimeType),
            recordedBy: String(doc.recordedBy),
            recordedAt: String(doc.recordedAt),
          };
        })
      : [];
    const confirmations = Array.isArray(value.electronicConfirmations)
      ? value.electronicConfirmations.map((row) => {
          const confirmation = row as Record<string, unknown>;
          return {
            id: String(confirmation.id),
            confirmationType: String(confirmation.confirmationType),
            decision: String(confirmation.decision),
            contentHash: String(confirmation.contentHash),
            confirmedBy: String(confirmation.confirmedBy),
            confirmedAt: String(confirmation.confirmedAt),
          };
        })
      : [];
    return {
      trip: (value.trip ?? {}) as Record<string, unknown>,
      escrow: (value.escrow ?? {}) as Record<string, unknown>,
      consignmentNoteNumber:
        value.consignmentNoteNumber === null || value.consignmentNoteNumber === undefined
          ? null
          : String(value.consignmentNoteNumber),
      documents,
      electronicConfirmations: confirmations,
      rulingCount: Number(value.rulingCount ?? 0),
    };
  }

  private toRuling(row: unknown): DisputeRuling {
    const value = (row ?? {}) as Record<string, unknown>;
    return {
      id: String(value.id),
      tripId: String(value.tripId),
      ruling: String(value.ruling),
      ruledBy: String(value.ruledBy),
      mfaVerified: value.mfaVerified === true,
      reason: String(value.reason),
      ruledAt: String(value.ruledAt),
    };
  }
}
