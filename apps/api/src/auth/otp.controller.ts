import { Body, Controller, Get, Post } from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';

import { SupabaseClientFactory } from '../supabase/supabase-client.factory.js';
import { OtpService, type OtpSession } from './otp.service.js';
import { OtpProofService } from './otp-proof.service.js';
import { SelfHostedOtpService } from './selfhosted-otp.service.js';
import { assertOtpCode, assertPhone } from './otp.validation.js';

/** What a caller learns from `GET /api/auth/otp` — the shape, nothing live. */
export interface OtpInfoResponse {
  flow: 'sms';
  send: { method: 'POST'; path: '/api/auth/otp/send'; body: ['phone'] };
  verify: { method: 'POST'; path: '/api/auth/otp/verify'; body: ['phone', 'token'] };
}

@Controller('auth/otp')
export class OtpController {
  constructor(
    private readonly clients: SupabaseClientFactory,
    private readonly otp: OtpService,
    /**
     * The internal OTP service. Always provided; it is in charge only when
     * AUTH_MODE=selfhosted (`enabled`), so the Supabase deployment and every
     * existing spec keep working unchanged.
     */
    private readonly selfHosted: SelfHostedOtpService,
    /**
     * Writes the fresh-OTP proof a delivery signature checks. It never fails
     * the sign-in: without a proof the signature path refuses, nothing else.
     */
    private readonly proofs: OtpProofService,
  ) {}

  @Get()
  info(): OtpInfoResponse {
    return {
      flow: 'sms',
      send: { method: 'POST', path: '/api/auth/otp/send', body: ['phone'] },
      verify: { method: 'POST', path: '/api/auth/otp/verify', body: ['phone', 'token'] },
    };
  }

  @Post('send')
  async send(@Body() body: unknown): Promise<{ sent: true }> {
    const payload = body as { phone?: unknown };
    if (this.selfHosted.enabled) {
      return this.selfHosted.send(payload?.phone);
    }
    const phone = assertPhone(payload?.phone);
    return this.otp.send(this.clients.createAnon(), phone);
  }

  @Post('verify')
  async verify(@Body() body: unknown): Promise<OtpSession> {
    const payload = body as { phone?: unknown; token?: unknown };
    const session = this.selfHosted.enabled
      ? await this.selfHosted.verify(payload?.phone, payload?.token)
      : await this.otp.verify(
          this.clients.createAnon(),
          assertPhone(payload?.phone),
          assertOtpCode(payload?.token),
        );

    // A successful verify is also the fresh-OTP proof a delivery signature
    // checks (phone + token jti + time). Written on the service-role client;
    // a failure here is logged and never fails the sign-in.
    await this.proofs.record(session.phone, session.accessToken, session.userId);

    return session;
  }
}
