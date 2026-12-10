import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';

import { SESSION_COOKIE, StaffApiError } from '../../../../lib/staff-api';
import { configMessage, fetchHistory } from '../../../../lib/config-api';

/** The history table pages through here; the cursor is passed on untouched. */
export async function GET(request: Request): Promise<NextResponse> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value ?? '';
  const cursor = new URL(request.url).searchParams.get('cursor');
  try {
    return NextResponse.json(await fetchHistory(token, cursor === null ? undefined : cursor));
  } catch (caught) {
    const status = caught instanceof StaffApiError ? caught.status : 500;
    return NextResponse.json({ message: configMessage(caught) }, { status });
  }
}
