import { Injectable } from '@nestjs/common';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

import { loadSupabaseConfig, type SupabaseEnv } from './supabase-config.js';

/**
 * Creates Supabase clients. The platform never uses the service-role key here:
 * every client carries the caller's own bearer token, so every query runs under
 * that user's RLS. (The one service-role client lives in `service-role.factory.ts`
 * and is used only by the outbox worker.)
 */
@Injectable()
export class SupabaseClientFactory {
  constructor(private readonly env: SupabaseEnv) {}

  /**
   * A client scoped to one request: no session persistence, no token refresh,
   * and the caller's bearer token on every request.
   */
  createForAccessToken(accessToken: string): SupabaseClient {
    const config = loadSupabaseConfig(this.env);

    return createClient(config.url, config.anonKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
      global: {
        headers: { Authorization: `Bearer ${accessToken}` },
      },
      db: { schema: 'public' },
    });
  }

  /**
   * A client for the unauthenticated entry points (OTP send and verify): the
   * anon key identifies the platform, and no caller token exists yet.
   */
  createAnon(): SupabaseClient {
    const config = loadSupabaseConfig(this.env);

    return createClient(config.url, config.anonKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
      db: { schema: 'public' },
    });
  }
}
