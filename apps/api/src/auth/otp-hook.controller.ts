import {
  Controller,
  Headers,
  HttpCode,
  Inject,
  Post,
  Req,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';

import { SmsGateway } from './sms.gateway.js';
import { parseHookHeaders, parseHookPayload, toIranianMobile, verifyHookSignature } from './otp-hook.validation.js';

/** Only the part of the request the hook needs: the exact received bytes. */
interface RawRequestBody {
  rawBody?: Buffer | string;
}

export const OTP_HOOK_SECRET_ENV = 'SEND_SMS_HOOK_SECRET';

/**
 * POST /api/auth/otp-hook
 *
 * The "send SMS" hook of Supabase Auth. Supabase generates the OTP, signs this
 * request with the hook secret, and expects a 200 for "handled". The order is
 * the contract: configured, then signature, then payload, then the provider.
 * No database is touched and no code is ever logged.
 *
 * This route has no user guard on purpose: the caller is Supabase itself, and
 * the HMAC signature is the authentication, exactly like the PSP webhook.
 */
@Controller('auth')
export class OtpHookController {
  constructor(@Inject(SmsGateway) private readonly sms: SmsGateway) {}

  @Post('otp-hook')
  @HttpCode(200)
  async sendOtpHook(
    @Req() request: RawRequestBody,
    @Headers() headers: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (!this.sms.configured) {
      throw new ServiceUnavailableException({
        code: 'SMS_NOT_CONFIGURED',
        message: 'the SMS provider is not configured',
      });
    }

    const secret = (process.env[OTP_HOOK_SECRET_ENV] ?? '').trim();
    if (secret === '') {
      throw new ServiceUnavailableException({
        code: 'SMS_NOT_CONFIGURED',
        message: 'the SMS hook secret is not configured',
      });
    }

    const rawBody = request.rawBody;
    const exact = typeof rawBody === 'string' ? rawBody : rawBody?.toString('utf8');
    if (exact === undefined || exact === '') {
      throw new UnauthorizedException({ code: 'HOOK_SIGNATURE_INVALID', message: 'the raw body is required' });
    }

    let parsedHeaders: ReturnType<typeof parseHookHeaders>;
    let payload: ReturnType<typeof parseHookPayload>;
    try {
      parsedHeaders = parseHookHeaders(headers);
    } catch {
      throw new UnauthorizedException({ code: 'HOOK_SIGNATURE_INVALID', message: 'the signature headers are missing' });
    }

    if (!verifyHookSignature(secret, exact, parsedHeaders)) {
      throw new UnauthorizedException({ code: 'HOOK_SIGNATURE_INVALID', message: 'the signature is invalid' });
    }

    try {
      payload = parseHookPayload(JSON.parse(exact));
    } catch {
      throw new UnauthorizedException({ code: 'HOOK_PAYLOAD_INVALID', message: 'the hook payload is invalid' });
    }

    const mobile = toIranianMobile(payload.user.phone);
    if (mobile === null) {
      // Not an Iranian mobile: nothing to send, and saying so is not an error
      // Supabase needs to retry.
      return {};
    }

    const outcome = await this.sms.sendOtp(mobile, payload.sms.otp);
    if (!outcome.sent) {
      // A 500 makes Supabase retry; the OTP stays valid meanwhile.
      throw new ServiceUnavailableException({
        code: 'SMS_SEND_FAILED',
        message: 'the SMS could not be sent',
      });
    }

    return {};
  }
}
