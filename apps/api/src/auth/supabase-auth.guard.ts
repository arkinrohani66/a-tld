import {
  Inject,
  Injectable,
  UnauthorizedException,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';

import { SupabaseClientFactory } from '../supabase/supabase-client.factory.js';
import type { AuthenticatedRequest } from './authenticated-user.js';

export const AUTH_TOKEN_MISSING = 'AUTH_TOKEN_MISSING';
export const AUTH_TOKEN_INVALID = 'AUTH_TOKEN_INVALID';

/** Extracts a bearer token, ignoring case and extra whitespace. */
export function readBearerToken(header: string | string[] | undefined): string | null {
  const raw = Array.isArray(header) ? header[0] : header;

  if (typeof raw !== 'string') {
    return null;
  }

  const match = /^Bearer\s+(.+)$/iu.exec(raw.trim());

  return match?.[1]?.trim() ?? null;
}

/**
 * Proves the caller's token with Supabase, then pins that same token on a
 * request-scoped client so every query runs with the caller's RLS.
 */
@Injectable()
export class SupabaseAuthGuard implements CanActivate {
  constructor(@Inject(SupabaseClientFactory) private readonly clients: SupabaseClientFactory) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const token = readBearerToken(request.headers.authorization);

    if (token === null) {
      throw new UnauthorizedException({
        code: AUTH_TOKEN_MISSING,
        message: 'An Authorization: Bearer <access token> header is required',
      });
    }

    const client = this.clients.createForAccessToken(token);
    const { data, error } = await client.auth.getUser(token);
    const user = data?.user ?? null;

    if (error !== null || user === null) {
      throw new UnauthorizedException({
        code: AUTH_TOKEN_INVALID,
        message: 'The access token is missing, expired or invalid',
      });
    }

    request.auth = {
      userId: user.id,
      email: user.email ?? null,
      phone: user.phone ?? null,
    };
    request.supabase = client;

    return true;
  }
}
