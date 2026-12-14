import { HttpException } from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';

import { INTERNAL_ERROR_CODE } from '../errors/database-error.js';
import {
  FinanceShapeError,
  toFinanceEscrowPage,
  toFinanceLedger,
  toFinanceSummary,
  type FinanceEscrowPage,
  type FinanceLedger,
  type FinanceStatusFilter,
  type FinanceSummary,
} from './finance.contract.js';
import { toFinanceException } from './finance.errors.js';

/**
 * Reads for the finance surface.
 *
 * Every call goes through the SECURITY INVOKER functions of Migration #26 with
 * the caller's own token, so RLS and the role gate decide the rows. There is no
 * service-role client here on purpose: a finance screen that reads with elevated
 * rights would answer every role with every row.
 */

export interface FinanceEscrowQuery {
  status: FinanceStatusFilter;
  limit: number;
  cursor: string | null;
}

function shapeFailure(error: unknown): never {
  if (error instanceof FinanceShapeError) {
    throw new HttpException(
      {
        statusCode: 500,
        code: INTERNAL_ERROR_CODE,
        message: 'the finance read returned an unexpected shape',
      },
      500,
    );
  }

  throw toFinanceException(error);
}

async function callRpc(
  client: SupabaseClient,
  name: 'tld_finance_summary' | 'tld_finance_escrow_page' | 'tld_finance_ledger',
  args: Record<string, unknown>,
): Promise<unknown> {
  const { data, error } = await client.rpc(name, args);

  if (error) {
    throw toFinanceException(error);
  }

  return data;
}

export async function readFinanceSummary(client: SupabaseClient): Promise<FinanceSummary> {
  const data = await callRpc(client, 'tld_finance_summary', {});

  try {
    return toFinanceSummary(data);
  } catch (error) {
    return shapeFailure(error);
  }
}

export async function readFinanceEscrows(
  client: SupabaseClient,
  query: FinanceEscrowQuery,
): Promise<FinanceEscrowPage> {
  const data = await callRpc(client, 'tld_finance_escrow_page', {
    p_status: query.status === 'all' ? null : query.status,
    p_limit: query.limit,
    p_cursor: query.cursor,
  });

  try {
    return toFinanceEscrowPage(data);
  } catch (error) {
    return shapeFailure(error);
  }
}

export async function readFinanceLedger(
  client: SupabaseClient,
  escrowId: string,
): Promise<FinanceLedger> {
  const data = await callRpc(client, 'tld_finance_ledger', { p_escrow_id: escrowId });

  try {
    return toFinanceLedger(data);
  } catch (error) {
    return shapeFailure(error);
  }
}
