import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';

/** The signed-in session a successful verify answers with. */
export interface OtpSession {
  accessToken: string;
  refreshToken: string;
  expiresAt: string;
  userId: string;
  phone: string;
}

export const OTP_SEND_FAILED = 'OTP_SEND_FAILED';
export const OTP_RATE_LIMITED = 'OTP_RATE_LIMITED';
export const OTP_INVALID = 'OTP_INVALID';

interface AuthFailure {
  status: number;
  code?: string | undefined;
  message: string;
}

function failure(status: number, code: string, message: string): HttpException {
  return new HttpException({ statusCode: status, code, message }, status);
}

/**
 * The two unauthenticated entry points of the platform. Both run on the anon
 * client: Supabase Auth owns the phone codes, this service only forwards them
 * and maps its failures. No user table is read here — a wrong phone and an
 * unknown phone are the same answer, so the endpoint cannot be used to probe
 * which numbers have accounts.
 */
@Injectable()
export class OtpService {
  async send(client: SupabaseClient, phone: string): Promise<{ sent: true }> {
    const { error } = await client.auth.signInWithOtp({ phone });

    if (error !== null) {
      throw this.mapSendError(error as AuthFailure);
    }
    return { sent: true };
  }

  async verify(client: SupabaseClient, phone: string, token: string): Promise<OtpSession> {
    const { data, error } = await client.auth.verifyOtp({
      phone,
      token,
      type: 'sms',
    });

    if (error !== null) {
      throw this.mapVerifyError(error as AuthFailure);
    }

    const session = data.session;
    const user = data.user;

    if (session == null || user == null) {
      throw failure(HttpStatus.UNAUTHORIZED, OTP_INVALID, 'The code is wrong or has expired');
    }

    return {
      accessToken: session.access_token,
      refreshToken: session.refresh_token,
      expiresAt: new Date(session.expires_at! * 1000).toISOString(),
      userId: user.id,
      phone: user.phone ?? phone,
    };
  }

  private mapSendError(error: AuthFailure): HttpException {
    if (error.status === 429) {
      return failure(
        HttpStatus.TOO_MANY_REQUESTS,
        OTP_RATE_LIMITED,
        'Too many codes were requested; try again later',
      );
    }
    // Supabase answers an invalid phone number with 422, and other rejections
    // (SMS provider down, unknown config) with the rest of the 4xx/5xx range.
    // None of them may tell the caller which phones have accounts, so every
    // non-rate-limit failure is the same opaque 502.
    return failure(
      HttpStatus.BAD_GATEWAY,
      OTP_SEND_FAILED,
      'The verification code could not be sent',
    );
  }

  private mapVerifyError(error: AuthFailure): HttpException {
    if (error.status === 429) {
      return failure(
        HttpStatus.TOO_MANY_REQUESTS,
        OTP_RATE_LIMITED,
        'Too many attempts; try again later',
      );
    }
    return failure(HttpStatus.UNAUTHORIZED, OTP_INVALID, 'The code is wrong or has expired');
  }
}
