/**
 * Supabase configuration for the API.
 *
 * Validation is deterministic and secret-free: it names the missing variable and
 * never echoes a key, so a startup failure can be pasted into a ticket.
 */

export interface SupabaseConfig {
  readonly url: string;
  readonly anonKey: string;
}

export class SupabaseConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SupabaseConfigurationError';
  }
}

export interface SupabaseEnv {
  readonly SUPABASE_URL?: string | undefined;
  readonly SUPABASE_ANON_KEY?: string | undefined;
}

/**
 * Reads and validates the two values the API needs at startup. Throws a
 * `SupabaseConfigurationError` naming every missing variable at once.
 */
export function loadSupabaseConfig(env: SupabaseEnv): SupabaseConfig {
  const url = (env.SUPABASE_URL ?? '').trim();
  const anonKey = (env.SUPABASE_ANON_KEY ?? '').trim();

  const missing: string[] = [];
  if (url === '') {
    missing.push('SUPABASE_URL');
  }
  if (anonKey === '') {
    missing.push('SUPABASE_ANON_KEY');
  }

  if (missing.length > 0) {
    throw new SupabaseConfigurationError(
      `Supabase configuration is incomplete: ${missing.join(', ')} must be set`,
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new SupabaseConfigurationError('SUPABASE_URL must be an absolute http(s) URL');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new SupabaseConfigurationError('SUPABASE_URL must be an absolute http(s) URL');
  }

  return {
    url: parsed.toString().replace(/\/+$/u, ''),
    anonKey,
  };
}
