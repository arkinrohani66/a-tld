import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';

import type { AuthenticatedRequest, AuthenticatedUser } from './authenticated-user.js';

/** The identity the guard proved for this request. */
export const CurrentUser = createParamDecorator(
  (_data: unknown, context: ExecutionContext): AuthenticatedUser => {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const user = request.auth;

    if (user === undefined) {
      throw new Error('CurrentUser is only available behind SupabaseAuthGuard');
    }

    return user;
  },
);

/** The request-scoped client carrying the caller's bearer token. */
export const AuthenticatedSupabaseClient = createParamDecorator(
  (_data: unknown, context: ExecutionContext): SupabaseClient => {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const client = request.supabase;

    if (client === undefined) {
      throw new Error('AuthenticatedSupabaseClient is only available behind SupabaseAuthGuard');
    }

    return client;
  },
);
