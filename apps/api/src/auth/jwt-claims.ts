/**
 * The one thing read from an access token without verifying it: its `jti`.
 *
 * The token already passed Supabase's or the self-hosted service's own
 * verification before this runs; the jti is only a placeholder to bind an OTP
 * proof to the session that made it, and the database compares it with the
 * claims of the same token on later requests. No signature check happens here
 * and none may be inferred from it.
 */
export function readJwtId(accessToken: string): string | null {
  const payload = accessToken.split('.')[1];
  if (payload === undefined || payload === '') {
    return null;
  }

  try {
    const json = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      jti?: unknown;
    };

    return typeof json.jti === 'string' && json.jti !== '' ? json.jti : null;
  } catch {
    return null;
  }
}
