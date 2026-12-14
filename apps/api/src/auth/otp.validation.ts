import { HttpException, HttpStatus } from '@nestjs/common';

/** E.164: a leading plus and 8 to 15 digits, no spaces or separators. */
const PHONE = /^\+[1-9]\d{7,14}$/;
/** Supabase issues six-digit SMS codes. */
const CODE = /^\d{6}$/;

function invalid(code: string, message: string): HttpException {
  return new HttpException({ statusCode: HttpStatus.UNPROCESSABLE_ENTITY, code, message }, 422);
}

export function assertPhone(raw: unknown): string {
  if (typeof raw !== 'string' || !PHONE.test(raw.trim())) {
    throw invalid(
      'OTP_PHONE_INVALID',
      'phone must be in E.164 format, for example +989121234567',
    );
  }
  return raw.trim();
}

export function assertOtpCode(raw: unknown): string {
  if (typeof raw !== 'string' || !CODE.test(raw.trim())) {
    throw invalid('OTP_CODE_MALFORMED', 'token must be the 6-digit code from the SMS');
  }
  return raw.trim();
}
