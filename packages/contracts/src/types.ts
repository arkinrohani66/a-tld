import type { Currency } from './enums.js';
import type { TldError } from './errors.js';

/** Monetary amount in integer rials. `amount` is a bigint so it never loses precision. */
export interface Money {
  amount: bigint;
  currency: Currency;
}

/** JSON transport shape: the bigint amount travels as a decimal string. */
export interface MoneyJSON {
  amount: string;
  currency: Currency;
}

export interface ResponseMeta {
  page: number | null;
  pageSize: number | null;
  total: number | null;
  requestId: string;
}

export interface PaginationQuery {
  page: number;
  pageSize: number;
}

export interface ApiResponse<T> {
  success: boolean;
  data: T | null;
  error: TldError | null;
  meta: ResponseMeta | null;
}
