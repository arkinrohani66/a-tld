import { HttpException } from '@nestjs/common';

/**
 * The exact allowlist between the config RPCs of Migration #24 and the HTTP
 * answer. Keys are the whole database message — never a prefix and never a
 * substring — so an unknown database text can never become a 4xx by accident.
 *
 * `platform config history is append-only` is deliberately absent: it is a
 * database invariant the API never triggers, and it must not become a public
 * code. Through the endpoint it stays the sanitised 500.
 */
export interface ConfigFailure {
  status: number;
  code: string;
  message: string;
}

const entry = (status: number, code: string, message: string): ConfigFailure => ({ status, code, message });

export const CONFIG_MESSAGE_MAP: ReadonlyMap<string, ConfigFailure> = new Map<string, ConfigFailure>([
  ['platform config access requires an authenticated user', entry(403, 'PLATFORM_CONFIG_FORBIDDEN', 'platform config access is not allowed')],
  ['finance role is required to view platform config', entry(403, 'PLATFORM_CONFIG_FORBIDDEN', 'platform config access is not allowed')],
  ['finance role is required to change platform config', entry(403, 'PLATFORM_CONFIG_FORBIDDEN', 'platform config access is not allowed')],
  ['platform config change reason is required', entry(422, 'CONFIG_REASON_REQUIRED', 'a reason is required')],
  ['platform config rate is out of range', entry(422, 'PLATFORM_CONFIG_RATE_INVALID', 'a rate is not a valid basis-point value')],
  ['platform config rate exceeds the safety ceiling', entry(422, 'PLATFORM_CONFIG_RATE_CEILING', 'a rate is above the safety ceiling')],
  ['platform config expected version is required', entry(422, 'PLATFORM_CONFIG_VERSION_REQUIRED', 'the expected version is required')],
  ['platform config change must alter at least one value', entry(422, 'PLATFORM_CONFIG_NO_CHANGE', 'the change alters no value')],
  ['platform config was modified by another change', entry(409, 'PLATFORM_CONFIG_STALE', 'the rates changed since the page was loaded')],
  ['platform config row is missing', entry(503, 'PLATFORM_CONFIG_MISSING', 'the platform configuration is unavailable')],
]);

export function configFailureFor(message: string | undefined): ConfigFailure | null {
  if (message === undefined) {
    return null;
  }
  return CONFIG_MESSAGE_MAP.get(message) ?? null;
}

/** One builder, so a mapped failure and a local validation failure cannot drift apart. */
export function failureException(failure: ConfigFailure): HttpException {
  return new HttpException(
    { statusCode: failure.status, code: failure.code, message: failure.message },
    failure.status,
  );
}

export function toHttpException(message: string | undefined): HttpException {
  const failure = configFailureFor(message);
  const status = failure?.status ?? 500;
  return new HttpException(
    {
      statusCode: status,
      code: failure?.code ?? 'INTERNAL_ERROR',
      message: failure?.message ?? 'Internal server error',
    },
    status,
  );
}

export const CONFIG_FORBIDDEN: ConfigFailure = entry(
  403,
  'PLATFORM_CONFIG_FORBIDDEN',
  'platform config access is not allowed',
);
