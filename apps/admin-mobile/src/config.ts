/**
 * Where the staff app points: the same NestJS API, admin base URL override
 * included so a staff build can target a deployment without a code change.
 */
interface ProcessLike {
  env?: Record<string, string | undefined>;
}

const processLike = (globalThis as { process?: ProcessLike }).process;

export const API_BASE_URL: string =
  processLike?.env?.['EXPO_PUBLIC_API_BASE_URL'] ?? 'http://localhost:4000/api';
