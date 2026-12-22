import { Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { SignJWT } from 'jose';
import { Pool } from 'pg';
import { randomBytes, randomUUID } from 'node:crypto';

import { SmsGateway } from './sms.gateway.js';
import {
  OTP_MAX_ATTEMPTS,
  OTP_TTL_SECONDS,
  generateOtpCode,
  hashOtp,
  normalizePhone,
  otpMatches,
} from './otp.rules.js';

/**
 * The self-hosted replacement for Supabase Auth's phone OTP.
 *
 * It owns the whole loop: generate a six-digit code, store only its salted
 * hash (auth.otp_challenges), send it through the SMS gateway, check it with a
 * bounded attempt count, and issue the JWT the rest of the API verifies. The
 * phone number becomes a row of auth.users on first successful login.
 *
 * The database connection is a direct Postgres pool (DATABASE_URL): this is
 * the one service that writes the auth schema, which no API client can reach.
 */
export interface OtpEnv {
  readonly DATABASE_URL?: string | undefined;
  readonly SUPABASE_JWT_SECRET?: string | undefined;
  readonly OTP_TEST_CODE?: string | undefined;
  readonly AUTH_MODE?: string | undefined;
}

export interface OtpSession {
  accessToken: string;
  refreshToken: string;
  expiresAt: string;
  userId: string;
  phone: string;
}

@Injectable()
export class SelfHostedOtpService {
  private readonly logger = new Logger(SelfHostedOtpService.name);
  private pool: Pool | null = null;

  constructor(
    private readonly sms: SmsGateway,
    private readonly env: OtpEnv,
  ) {}

  /**
   * Whether this service is in charge: only when the deployment explicitly
   * chose AUTH_MODE=selfhosted. Otherwise Supabase Auth keeps the OTP flow.
   */
  get enabled(): boolean {
    return (this.env as { AUTH_MODE?: string }).AUTH_MODE === 'selfhosted';
  }

  private get db(): Pool {
    if (this.pool === null) {
      const connectionString = (this.env.DATABASE_URL ?? '').trim();
      if (connectionString === '') {
        throw new UnauthorizedException({
          code: 'OTP_UNAVAILABLE',
          message: 'the OTP service is not configured',
        });
      }
      this.pool = new Pool({ connectionString, max: 4 });
    }

    return this.pool;
  }

  private get secret(): Uint8Array {
    const value = (this.env.SUPABASE_JWT_SECRET ?? '').trim();
    if (value.length < 32) {
      throw new UnauthorizedException({
        code: 'OTP_UNAVAILABLE',
        message: 'the OTP service is not configured',
      });
    }

    return new TextEncoder().encode(value);
  }

  /** Sends a code. A new request always replaces the previous challenge. */
  async send(phoneInput: unknown): Promise<{ sent: true }> {
    const phone = normalizePhone(phoneInput);
    if (phone === null) {
      throw new UnauthorizedException({ code: 'OTP_PHONE_INVALID', message: 'the phone is not valid' });
    }

    const id = randomUUID();
    const code = this.env.OTP_TEST_CODE ?? generateOtpCode((size) => randomBytes(size));

    await this.db.query(
      `INSERT INTO auth.otp_challenges (id, phone, code_sha256, attempts, expires_at)
       VALUES ($1, $2, $3, 0, now() + make_interval(secs => $4))
       ON CONFLICT (phone) DO UPDATE
         SET id = excluded.id, code_sha256 = excluded.code_sha256, attempts = 0,
             expires_at = excluded.expires_at, created_at = now()`,
      [id, phone, hashOtp(id, code), OTP_TTL_SECONDS],
    );

    const outcome = await this.sms.sendOtp(phone, code);
    if (!outcome.sent) {
      this.logger.warn(`the OTP could not be sent to a number ending ${phone.slice(-4)}`);
      throw new UnauthorizedException({ code: 'OTP_SEND_FAILED', message: 'the code could not be sent' });
    }

    return { sent: true };
  }

  /**
   * Checks a code and answers a signed session.
   *
   * Every failure is the same opaque 401 (`OTP_INVALID`): a wrong code, an
   * expired one, an unknown phone and too many attempts must not be told
   * apart, or the endpoint becomes a probe for which numbers have accounts.
   */
  async verify(phoneInput: unknown, codeInput: unknown): Promise<OtpSession> {
    const phone = normalizePhone(phoneInput);
    const code = typeof codeInput === 'string' ? codeInput.trim() : '';

    const invalid = new UnauthorizedException({
      code: 'OTP_INVALID',
      message: 'The code is wrong or has expired',
    });

    if (phone === null || !/^[0-9]{6}$/u.test(code)) {
      throw invalid;
    }

    const client = await this.db.connect();
    try {
      const row = await client.query<{ id: string; code_sha256: string; attempts: number; expired: boolean }>(
        `SELECT id, code_sha256, attempts, expires_at <= now() AS expired
           FROM auth.otp_challenges WHERE phone = $1 FOR UPDATE`,
        [phone],
      );
      const challenge = row.rows[0];
      if (challenge === undefined || challenge.expired || challenge.attempts >= OTP_MAX_ATTEMPTS) {
        throw invalid;
      }

      if (!otpMatches(challenge.id, code, challenge.code_sha256)) {
        await client.query(`UPDATE auth.otp_challenges SET attempts = attempts + 1 WHERE id = $1`, [
          challenge.id,
        ]);
        throw invalid;
      }

      await client.query(`DELETE FROM auth.otp_challenges WHERE id = $1`, [challenge.id]);
      const user = await client.query<{ id: string }>(
        `INSERT INTO auth.users (phone) VALUES ($1)
         ON CONFLICT (phone) DO UPDATE SET phone = excluded.phone
         RETURNING id`,
        [phone],
      );
      const userId = user.rows[0]?.id;
      if (userId === undefined) {
        throw invalid;
      }

      const now = Math.floor(Date.now() / 1000);
      const expiresAt = now + 3600;
      const accessToken = await new SignJWT({ role: 'authenticated', phone })
        .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
        .setSubject(userId)
        .setAudience('authenticated')
        .setIssuedAt(now)
        .setExpirationTime(expiresAt)
        .sign(this.secret);

      return {
        accessToken,
        refreshToken: 'selfhosted',
        expiresAt: new Date(expiresAt * 1000).toISOString(),
        userId,
        phone,
      };
    } finally {
      client.release();
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.pool?.end();
    this.pool = null;
  }
}
