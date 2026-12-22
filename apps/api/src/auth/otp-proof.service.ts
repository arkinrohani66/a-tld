import { Injectable, Logger } from '@nestjs/common';

import { ServiceRoleClientFactory } from '../supabase/service-role.factory.js';
import { readJwtId } from './jwt-claims.js';

/**
 * Records the fresh OTP proof a signature needs.
 *
 * After a successful OTP verify the API writes one row into
 * `public.otp_signature_proofs` (phone, token jti, time) on the service-role
 * client, because that table has no client write grant. The row is not a
 * session: it proves only that this phone and this token were verified now,
 * which is exactly what `tld_delivery_sign` checks before it signs.
 *
 * It never blocks the sign-in itself: a failed write is logged (without the
 * token) and the caller still receives the session; the signature path then
 * simply refuses until a fresh verify succeeds.
 */
@Injectable()
export class OtpProofService {
  private readonly logger = new Logger(OtpProofService.name);

  constructor(private readonly clients: ServiceRoleClientFactory) {}

  async record(phone: string, accessToken: string, userId: string): Promise<void> {
    const jwtId = readJwtId(accessToken);
    if (jwtId === null) {
      return;
    }

    const client = this.clients.create();
    if (client === null) {
      this.logger.warn('SUPABASE_SERVICE_ROLE_KEY is not set; the otp proof is not recorded');
      return;
    }

    try {
      const { error } = await client
        .from('otp_signature_proofs')
        .insert({ user_id: userId, phone, jwt_id: jwtId });
      if (error !== null) {
        this.logger.warn(`otp proof was not recorded: ${error.message}`);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`otp proof was not recorded: ${message}`);
    }
  }
}
