import { Body, Controller, Get, Post } from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';

import { SupabaseClientFactory } from '../supabase/supabase-client.factory.js';
import { OtpService, type OtpSession } from './otp.service.js';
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
    if (this.selfHosted.enabled) {
      return this.selfHosted.verify(payload?.phone, payload?.token);
    }
    const phone = assertPhone(payload?.phone);
    const token = assertOtpCode(payload?.token);
    return this.otp.verify(this.clients.createAnon(), phone, token);
  }
}
