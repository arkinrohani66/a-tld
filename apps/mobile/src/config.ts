/**
 * Where the mobile app points.
 *
 * Only the NestJS API is configured here: the app never holds a Supabase URL
 * or key. Override with EXPO_PUBLIC_API_BASE_URL when the API is not local.
 */

interface ProcessLike {
  env?: Record<string, string | undefined>;
}

const processLike = (globalThis as { process?: ProcessLike }).process;

export const API_BASE_URL: string =
  processLike?.env?.['EXPO_PUBLIC_API_BASE_URL'] ?? 'http://localhost:4000/api';

/** Product language of this phase; the API keeps serving all three. */
export const LOCALE = 'fa-IR';
