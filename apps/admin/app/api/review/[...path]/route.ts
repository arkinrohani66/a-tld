import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';

import { SESSION_COOKIE, StaffApiError, persianMessage, staffRequest } from '../../../../lib/staff-api';

/**
 * The review forms post here. The handler forwards the decision to `apps/api`
 * with the httpOnly session token, so the browser never sees the token and the
 * database RPC still sees the real actor.
 */
export async function POST(request: Request, context: { params: Promise<{ path: string[] }> }): Promise<NextResponse> {
  const { path } = await context.params;
  const token = (await cookies()).get(SESSION_COOKIE)?.value ?? '';
  const form = await request.formData();
  const decision = String(form.get('decision') ?? '');
  const reason = String(form.get('reason') ?? '');

  const [kind, ...rest] = path;
  let target = '';
  if (kind === 'kyc' && rest.length === 1) {
    target = `/staff/kyc/${rest[0]}`;
  } else if (kind === 'fleet' && rest.length === 2) {
    target = `/staff/fleet/${rest[0]}/${rest[1]}`;
  } else {
    return NextResponse.json({ code: 'INTERNAL_ERROR', message: 'unknown review target' }, { status: 404 });
  }

  try {
    await staffRequest(target, token, { method: 'PATCH', body: { decision, reason } });
  } catch (caught) {
    const status = caught instanceof StaffApiError ? caught.status : 500;
    return NextResponse.json({ code: 'REVIEW_FAILED', message: persianMessage(caught) }, { status });
  }

  return NextResponse.redirect(new URL(kind === 'kyc' ? '/kyc' : '/fleet', request.url), { status: 303 });
}
