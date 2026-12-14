import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';

import { AuthenticatedSupabaseClient } from '../auth/current-user.decorator.js';
import { SupabaseAuthGuard } from '../auth/supabase-auth.guard.js';
import type { FinanceEscrowPage, FinanceLedger, FinanceSummary } from './finance.contract.js';
import { readFinanceEscrows, readFinanceLedger, readFinanceSummary } from './finance.service.js';
import { parseCursor, parseEscrowId, parseLimit, parseStatusFilter } from './finance.validation.js';

/**
 * The finance read surface: a summary, a keyset page of escrows and the ledger
 * of one escrow.
 *
 * As with the dispute surface there is no role guard here. The gate lives in
 * the database (tld_finance_require_reader, Migration #26), which is the one
 * authority on who may read a rial; a JavaScript copy would be a second, weaker
 * source of truth. The decorators below only parse and shape the query.
 */
@Controller('finance')
@UseGuards(SupabaseAuthGuard)
export class FinanceController {
  @Get('summary')
  async summary(@AuthenticatedSupabaseClient() client: SupabaseClient): Promise<FinanceSummary> {
    return readFinanceSummary(client);
  }

  @Get('escrows')
  async escrows(
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Query('status') status: unknown,
    @Query('limit') limit: unknown,
    @Query('cursor') cursor: unknown,
  ): Promise<FinanceEscrowPage> {
    return readFinanceEscrows(client, {
      status: parseStatusFilter(status),
      limit: parseLimit(limit),
      cursor: parseCursor(cursor),
    });
  }

  @Get('escrows/:escrowId/ledger')
  async ledger(
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Param('escrowId') escrowId: string,
  ): Promise<FinanceLedger> {
    return readFinanceLedger(client, parseEscrowId(escrowId));
  }
}
