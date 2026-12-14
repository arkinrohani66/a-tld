'use server';

import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';

import { SESSION_COOKIE } from '../../../lib/staff-api';
import { requestChallenge, submitRuling } from '../../../lib/disputes';

/**
 * The two steps of a ruling, server-side. The hidden fields the page carries
 * (`contentHash`, `expectedEscrowStatus`, `challengeId`) are forwarded exactly
 * as the API returned them; nothing here parses a date, a locale or a number.
 */
export async function requestChallengeAction(formData: FormData): Promise<void> {
  const tripId = String(formData.get('tripId') ?? '');
  const contentHash = String(formData.get('contentHash') ?? '');
  const intendedOutcome = String(formData.get('intendedOutcome') ?? '');
  const token = (await cookies()).get(SESSION_COOKIE)?.value ?? '';

  try {
    const challenge = await requestChallenge(token, tripId, {
      intendedOutcome,
      contentHash,
      ttlSeconds: 300,
    });
    redirect(`/disputes/${tripId}?challenge=${encodeURIComponent(challenge.challengeId)}`);
  } catch (error) {
    if (error instanceof Error && error.message === 'NEXT_REDIRECT') throw error;
    redirect(`/disputes/${tripId}?error=DISPUTE_TTL_INVALID`);
  }
}

export async function submitRulingAction(formData: FormData): Promise<void> {
  const tripId = String(formData.get('tripId') ?? '');
  const token = (await cookies()).get(SESSION_COOKIE)?.value ?? '';

  try {
    await submitRuling(token, tripId, {
      outcome: String(formData.get('outcome') ?? ''),
      reason: String(formData.get('reason') ?? ''),
      challengeId: String(formData.get('challengeId') ?? ''),
      expectedEscrowStatus: String(formData.get('expectedEscrowStatus') ?? ''),
      contentHash: String(formData.get('contentHash') ?? ''),
    });
    redirect(`/disputes/${tripId}?settled=1`);
  } catch (error) {
    if (error instanceof Error && error.message === 'NEXT_REDIRECT') throw error;
    const code = (error as { code?: string }).code ?? 'INTERNAL_ERROR';
    // A conflict is never retried automatically: the page reloads the state and
    // the operator decides again.
    redirect(`/disputes/${tripId}?error=${encodeURIComponent(code)}`);
  }
}
