import { BadRequestException } from '@nestjs/common';

import { FINANCE_STATUS_FILTERS, type FinanceStatusFilter } from './finance.contract.js';

/**
 * Query parsing for the finance routes.
 *
 * Every refusal is a 400 with a stable code before the database is touched: a
 * status typo or a truncated cursor is the caller's mistake, and it must not
 * arrive as a 422 from a CHECK or a 500 from a cast inside a read function.
 */

export const DEFAULT_FINANCE_LIMIT = 25;
export const MAX_FINANCE_LIMIT = 100;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const CURSOR_PATTERN = /^\d{4}-\d{2}-\d{2}T[^|]+\|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function invalid(message: string): BadRequestException {
  return new BadRequestException({
    statusCode: 400,
    code: 'FINANCE_QUERY_INVALID',
    message,
  });
}

export function parseStatusFilter(value: unknown): FinanceStatusFilter {
  if (value === undefined || value === null || value === '') {
    return 'all';
  }

  if (typeof value !== 'string') {
    throw invalid('status must be a single value');
  }

  if (!(FINANCE_STATUS_FILTERS as readonly string[]).includes(value)) {
    throw invalid(`status must be one of ${FINANCE_STATUS_FILTERS.join(', ')}`);
  }

  return value as FinanceStatusFilter;
}

export function parseLimit(value: unknown): number {
  if (value === undefined || value === null || value === '') {
    return DEFAULT_FINANCE_LIMIT;
  }

  if (typeof value !== 'string' || !/^\d{1,3}$/u.test(value)) {
    throw invalid('limit must be a whole number');
  }

  const parsed = Number(value);

  if (parsed < 1 || parsed > MAX_FINANCE_LIMIT) {
    throw invalid(`limit must be between 1 and ${String(MAX_FINANCE_LIMIT)}`);
  }

  return parsed;
}

export function parseCursor(value: unknown): string | null {
  if (value === undefined || value === null || value === '') {
    return null;
  }

  if (typeof value !== 'string' || !CURSOR_PATTERN.test(value)) {
    throw invalid('cursor is not a cursor this route issued');
  }

  return value;
}

export function parseEscrowId(value: unknown): string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw invalid('escrow id must be a uuid');
  }

  return value.toLowerCase();
}
