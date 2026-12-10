import { Inject, Injectable } from '@nestjs/common';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

import { loadSupabaseConfig } from '../supabase/supabase-config.js';

/**
 * The anon client for the webhook.
 *
 * No Authorization header, no session: the PSP has no user, and
 * `tld_psp_event_record` is the one function granted to PUBLIC for exactly this
 * caller. The service-role key is never used here.
 */
@Injectable()
export class PspClientFactory {
  createAnonymous(): SupabaseClient {
    const config = loadSupabaseConfig(process.env);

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
