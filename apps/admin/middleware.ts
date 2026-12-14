import { NextResponse, type NextRequest } from 'next/server';

import { SESSION_COOKIE } from './lib/staff-api';

const PROTECTED = ['/kyc', '/fleet', '/reviews', '/config', '/disputes', '/finance'];

/**
 * A protected page is never rendered without the session cookie, so an
 * unauthenticated visitor cannot reach a review form at all.
 */
export function middleware(request: NextRequest): NextResponse {
  const { pathname } = request.nextUrl;
  const isProtected = PROTECTED.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
  if (!isProtected) {
    return NextResponse.next();
  }
  const token = request.cookies.get(SESSION_COOKIE)?.value ?? '';
  if (token.length === 0) {
    const url = request.nextUrl.clone();
    url.pathname = '/login';
    url.search = '';
    return NextResponse.redirect(url);
  }
  return NextResponse.next();
}

export const config = {
  matcher: [
    '/kyc/:path*',
    '/fleet/:path*',
    '/reviews/:path*',
    '/config/:path*',
    '/disputes/:path*',
    '/finance/:path*',
  ],
};
