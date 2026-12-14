import { Body, Controller, Get, Post } from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';

import { SupabaseClientFactory } from '../supabase/supabase-client.factory.js';
import { OtpService, type OtpSession } from './otp.service.js';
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
    const phone = assertPhone(payload?.phone);
    return this.otp.send(this.clients.createAnon(), phone);
  }

  @Post('verify')
  async verify(@Body() body: unknown): Promise<OtpSession> {
    const payload = body as { phone?: unknown; token?: unknown };
    const phone = assertPhone(payload?.phone);
    const token = assertOtpCode(payload?.token);
    return this.otp.verify(this.clients.createAnon(), phone, token);
  }
}
