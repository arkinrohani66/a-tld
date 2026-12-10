import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';

import { API_BASE_URL, SESSION_COOKIE } from '../../../lib/staff-api';

/**
 * The login shell of 4-A: the panel takes a staff bearer token, proves it
 * against `GET /api/me`, and keeps it in an httpOnly cookie. There is no
 * Supabase client here and no service-role key anywhere in this app.
 *
 * 4-B widens the door to the finance roles. This list is a sign-in convenience:
 * every route behind it re-checks the caller in the database RPC, which stays
 * the only authority.
 */
export const STAFF_SESSION_ROLES: readonly string[] = [
  'super_admin',
  'ops_admin',
  'finance_admin',
  'dispute_arbitrator',
];
export async function POST(request: Request): Promise<NextResponse> {
  const contentType = request.headers.get('content-type') ?? '';
  const raw: unknown = contentType.includes('application/x-www-form-urlencoded')
    ? (await request.formData()).get('token')
    : ((await request.json().catch(() => ({}))) as { token?: unknown }).token;
  const token = typeof raw === 'string' ? raw.trim() : '';
  if (token.length === 0) {
    return NextResponse.json({ code: 'UNAUTHENTICATED', message: 'authentication is required' }, { status: 401 });
  }

  const me = await fetch(`${API_BASE_URL}/api/me`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    cache: 'no-store',
  }).catch(() => null);

  if (me === null || !me.ok) {
    return NextResponse.json({ code: 'UNAUTHENTICATED', message: 'authentication is required' }, { status: 401 });
  }

  const profile = (await me.json()) as { role?: string; roleStatus?: string };
  if (!STAFF_SESSION_ROLES.includes(String(profile.role)) || profile.roleStatus !== 'active') {
    return NextResponse.json({ code: 'STAFF_ROLE_REQUIRED', message: 'a staff role is required' }, { status: 403 });
  }

  const jar = await cookies();
  jar.set(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'strict',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: 60 * 60 * 8,
  });

  return NextResponse.json({ role: profile.role });
}

export async function DELETE(): Promise<NextResponse> {
  const jar = await cookies();
  jar.delete(SESSION_COOKIE);
  return NextResponse.json({ signedOut: true });
}
