import { Injectable, Logger } from '@nestjs/common';

/**
 * The SMS gateway (s.api.ir), the only place an outbound text message is sent.
 *
 * The OTP itself is generated and checked by Supabase Auth; this class only
 * delivers it. The provider token comes from the environment, never from the
 * code, and a failure is logged without the code or the full number.
 */
export interface SmsGatewayEnv {
  readonly SMS_PROVIDER_TOKEN?: string | undefined;
  readonly SMS_PROVIDER_URL?: string | undefined;
  readonly SMS_OTP_TEMPLATE_ID?: string | undefined;
}

export interface SmsResult {
  sent: boolean;
  reason: string | null;
}

export const DEFAULT_SMS_URL = 'https://s.api.ir/api/sw1/SmsOTP';
export const DEFAULT_TEMPLATE_ID = '1';

/**
 * Supabase Auth gives a hook five seconds. The provider is fast (~2 s) from a
 * local network but slower from Vercel's European regions, so the call is cut
 * just under the hook budget: a hung connection must never eat all of it.
 */
export const SMS_TIMEOUT_MS = 4_600;

@Injectable()
export class SmsGateway {
  private readonly logger = new Logger(SmsGateway.name);

  constructor(private readonly env: SmsGatewayEnv) {}

  /** Whether a token is configured; without one the hook answers 503. */
  get configured(): boolean {
    return (this.env.SMS_PROVIDER_TOKEN ?? '').trim() !== '';
  }

  async sendOtp(mobile: string, code: string): Promise<SmsResult> {
    const token = (this.env.SMS_PROVIDER_TOKEN ?? '').trim();
    if (token === '') {
      return { sent: false, reason: 'SMS_PROVIDER_TOKEN is not configured' };
    }

    const url = (this.env.SMS_PROVIDER_URL ?? '').trim() || DEFAULT_SMS_URL;
    const template = Number.parseInt(this.env.SMS_OTP_TEMPLATE_ID ?? '', 10) || Number(DEFAULT_TEMPLATE_ID);

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ code, mobile, template }),
        signal: AbortSignal.timeout(SMS_TIMEOUT_MS),
      });

      const payload = (await response.json().catch(() => ({}))) as {
        data?: unknown;
        success?: unknown;
        message?: unknown;
      };

      if (!response.ok || payload.success !== true) {
        // Never log the code, and only the last four digits of the number.
        this.logger.warn(
          `SMS delivery failed (${response.status}, success=${String(payload.success)}): ${String(payload.message ?? '')}; mobile ending ${mobile.slice(-4)}`,
        );

        return { sent: false, reason: `provider answered ${response.status}` };
      }

      return { sent: true, reason: null };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`SMS delivery failed: ${message}; mobile ending ${mobile.slice(-4)}`);

      return { sent: false, reason: 'the SMS provider could not be reached' };
    }
  }
}
