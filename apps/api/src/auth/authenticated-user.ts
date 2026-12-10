import type { SupabaseClient } from '@supabase/supabase-js';

/** The identity proved by a valid Supabase access token. */
export interface AuthenticatedUser {
  readonly userId: string;
  readonly email: string | null;
  readonly phone: string | null;
}

/** What the guard attaches to an authenticated request. */
export interface AuthenticatedRequest {
  headers: Record<string, string | string[] | undefined>;
  auth?: AuthenticatedUser;
  supabase?: SupabaseClient;
}
