/**
 * The dispute surface of the panel, server-side only.
 *
 * Two rules this file exists to hold:
 *   1. The role lists below are UI convenience. The database RPC reads the
 *      caller's own role row and is the real authority; a hidden button is not
 *      a permission.
 *   2. `contentHash`, `expectedEscrowStatus`, `disputedAt`, `ruledAt` and
 *      `nextCursor` travel as the opaque strings the API returned. Nothing here
 *      parses them into a Date, because a Date truncates microseconds and a
 *      re-serialised cursor silently skips rows.
 */

import { staffRequest } from './staff-api';

export const DISPUTE_READ_ROLES: readonly string[] = ['super_admin', 'dispute_arbitrator', 'finance_admin'];
export const DISPUTE_RULE_ROLES: readonly string[] = ['super_admin', 'dispute_arbitrator'];

export function canReadDisputes(role: string | null | undefined): boolean {
  return typeof role === 'string' && DISPUTE_READ_ROLES.includes(role);
}

export function canRuleDisputes(role: string | null | undefined): boolean {
  return typeof role === 'string' && DISPUTE_RULE_ROLES.includes(role);
}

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
  mimeType: string | null;
  recordedAt: string;
}

export interface DisputeRuling {
  id: string;
  ruling: string;
  ruledBy: string;
  mfaVerified: boolean;
  reason: string;
  ruledAt: string;
}

export interface DisputeDetail {
  trip: Record<string, unknown>;
  escrow: Record<string, unknown>;
  consignmentNoteNumber: string | null;
  documents: DisputeDocument[];
  electronicConfirmations: Array<Record<string, unknown>>;
  rulingCount: number;
}

export interface DisputeLedger {
  escrowId: string;
  transactions: Array<Record<string, unknown>>;
  entries: Array<Record<string, unknown>>;
  totalDebitIrr: string;
  totalCreditIrr: string;
  balanced: boolean;
}

export interface ChallengeResponse {
  challengeId: string;
  expiresAt: string;
}

export const DISPUTE_STATUS_LABELS: Record<string, string> = {
  open: 'باز',
  final: 'پایان‌یافته',
  all: 'همه',
};

export const ESCROW_STATUS_LABELS: Record<string, string> = {
  pending: 'در انتظار پرداخت',
  funded: 'تأمین‌شده',
  locked_for_trip: 'قفل‌شده برای سفر',
  disputed: 'در اختلاف',
  released: 'آزادشده به راننده',
  refunded: 'بازگشت به صاحب بار',
};

export const RULING_LABELS: Record<string, string> = {
  release_approved: 'آزادسازی تأیید شد',
  release_denied: 'بازگشت وجه تأیید شد',
  kept_in_dispute: 'در اختلاف نگه داشته شد',
};

/** The one failure an operator can act on: reload, never retry blindly. */
export function disputeFailureMessage(error: unknown): string {
  const code = (error as { code?: string } | null)?.code;
  const status = (error as { status?: number } | null)?.status;
  if (code === 'DISPUTE_STALE' || status === 409 || code === 'DISPUTE_NOT_DISPUTED') {
    return 'این پرونده تغییر کرده است. صفحه را دوباره بارگذاری کنید.';
  }
  if (code === 'DISPUTE_CHALLENGE_EXPIRED') {
    return 'کد یک‌بارمصرف منقضی شده است. کد تازه بگیرید.';
  }
  return 'خطا در ارتباط با سرور. دوباره تلاش کنید.';
}

export async function fetchDisputes(
  token: string,
  filter: { status?: string; limit?: number; cursor?: string } = {},
): Promise<DisputePage> {
  const query = new URLSearchParams();
  if (filter.status !== undefined) query.set('status', filter.status);
  if (filter.limit !== undefined) query.set('limit', String(filter.limit));
  if (filter.cursor !== undefined) query.set('cursor', filter.cursor);
  const suffix = query.toString();
  return staffRequest<DisputePage>(`/staff/disputes${suffix ? `?${suffix}` : ''}`, token);
}

export async function fetchDisputeDetail(token: string, tripId: string): Promise<DisputeDetail> {
  return staffRequest<DisputeDetail>(`/staff/disputes/${tripId}`, token);
}

export async function fetchDisputeLedger(token: string, tripId: string): Promise<DisputeLedger> {
  return staffRequest<DisputeLedger>(`/staff/disputes/${tripId}/ledger`, token);
}

export async function fetchDisputeRulings(token: string, tripId: string): Promise<DisputeRuling[]> {
  return staffRequest<DisputeRuling[]>(`/staff/disputes/${tripId}/rulings`, token);
}

export async function requestChallenge(
  token: string,
  tripId: string,
  body: { intendedOutcome: string; contentHash: string; ttlSeconds: number },
): Promise<ChallengeResponse> {
  return staffRequest<ChallengeResponse>(`/staff/disputes/${tripId}/mfa-challenge`, token, {
    method: 'POST',
    body,
  });
}

export async function submitRuling(
  token: string,
  tripId: string,
  body: {
    outcome: string;
    reason: string;
    challengeId: string;
    expectedEscrowStatus: string;
    contentHash: string;
  },
): Promise<{ ruling: DisputeRuling; escrowStatus: string }> {
  return staffRequest<{ ruling: DisputeRuling; escrowStatus: string }>(
    `/staff/disputes/${tripId}/ruling`,
    token,
    { method: 'POST', body },
  );
}
