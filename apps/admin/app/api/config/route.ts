import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';

import { SESSION_COOKIE, StaffApiError } from '../../../lib/staff-api';
import { changeRates, configMessage, fetchRates } from '../../../lib/config-api';

/**
 * The change form posts here. The handler reads the httpOnly session token and
 * forwards the body to `apps/api` unchanged — `expectedUpdatedAt` included,
 * byte for byte. It never rebuilds that value: a Date or a locale formatter here
 * would drop the microseconds and every save would land as a stale conflict.
 */
export async function POST(request: Request): Promise<NextResponse> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value ?? '';
  const form = await request.formData();

  const number = (name: string): number => Number(String(form.get(name) ?? '').trim());

  try {
    const rates = await changeRates(token, {
      expectedUpdatedAt: String(form.get('expectedUpdatedAt') ?? ''),
      platformFeeBps: number('platformFeeBps'),
      taxBps: number('taxBps'),
      weightDiscrepancyThresholdBps: number('weightDiscrepancyThresholdBps'),
      reason: String(form.get('reason') ?? ''),
    });
    return NextResponse.redirect(new URL(`/config?saved=1&at=${encodeURIComponent(rates.updatedAt)}`, request.url), {
      status: 303,
    });
  } catch (caught) {
    const status = caught instanceof StaffApiError ? caught.status : 500;
    const code = caught instanceof StaffApiError ? caught.code : 'INTERNAL_ERROR';
    return NextResponse.json({ code, message: configMessage(caught) }, { status });
  }
}

export async function GET(): Promise<NextResponse> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value ?? '';
  try {
    return NextResponse.json(await fetchRates(token));
  } catch (caught) {
    const status = caught instanceof StaffApiError ? caught.status : 500;
    return NextResponse.json({ message: configMessage(caught) }, { status });
  }
}
