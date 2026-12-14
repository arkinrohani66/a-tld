import { HttpException } from '@nestjs/common';

import { mapDatabaseError } from '../errors/database-error.js';

/**
 * The three SQLSTATEs the finance reads own, and the shared map for everything
 * else.
 *
 * The gate raises 42501 with a message that starts with `finance `; the shared
 * map would call that an authorization failure and answer 403 FORBIDDEN, which
 * is close but loses the reason. A 22023 is a query the caller built wrong.
 * Everything else — a dropped grant, a missing RLS policy — falls through to
 * mapDatabaseError, so a finance bug is never disguised as a 400.
 */

export const FINANCE_FORBIDDEN_CODE = 'FINANCE_FORBIDDEN';
export const FINANCE_QUERY_INVALID_CODE = 'FINANCE_QUERY_INVALID';
export const FINANCE_ESCROW_NOT_FOUND_CODE = 'FINANCE_ESCROW_NOT_FOUND';

const GATE_PREFIX = 'finance ';

export function toFinanceException(error: unknown): HttpException {
  const candidate = error as { code?: unknown; message?: unknown };
  const code = typeof candidate.code === 'string' ? candidate.code : '';
  const message =
    typeof candidate.message === 'string' ? candidate.message.split('\n')[0] ?? '' : '';

  if (code === '42501' && message.startsWith(GATE_PREFIX)) {
    return new HttpException(
      {
        statusCode: 403,
        code: FINANCE_FORBIDDEN_CODE,
        message: 'the finance surface is readable by an active super admin or finance admin only',
      },
      403,
    );
  }

  if (code === '22023') {
    return new HttpException(
      {
        statusCode: 400,
        code: FINANCE_QUERY_INVALID_CODE,
        message: 'the finance query is invalid',
      },
      400,
    );
  }

  if (code === 'P0002') {
    return new HttpException(
      {
        statusCode: 404,
        code: FINANCE_ESCROW_NOT_FOUND_CODE,
        message: 'the escrow does not exist or is not visible to you',
      },
      404,
    );
  }

  const mapped = mapDatabaseError(error);

  return new HttpException(
    { statusCode: mapped.statusCode, code: mapped.code, message: mapped.message },
    mapped.statusCode,
  );
}
