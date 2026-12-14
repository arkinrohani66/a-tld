import { createClient, type SupabaseClient } from '@supabase/supabase-js';

import { loadSupabaseConfig, type SupabaseEnv } from './supabase-config.js';

interface ServiceRoleEnv extends SupabaseEnv {
  readonly SUPABASE_SERVICE_ROLE_KEY?: string | undefined;
}

/**
 * The backend-only client. It bypasses RLS, which is exactly why it lives in its
 * own file: `SupabaseClientFactory` serves request paths and must never carry
 * this key, and the only caller is the outbox worker. Returns null when the key
 * is absent, so a deployment without it leaves the worker off.
 */
export class ServiceRoleClientFactory {
  constructor(private readonly env: ServiceRoleEnv) {}

  create(): SupabaseClient | null {
    const key = (this.env.SUPABASE_SERVICE_ROLE_KEY ?? '').trim();
    if (key === '') {
      return null;
    }
    const config = loadSupabaseConfig(this.env);

    return createClient(config.url, key, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
      db: { schema: 'public' },
    });
  }
}
