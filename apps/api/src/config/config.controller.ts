import { Body, Controller, Get, Post, Query, UseGuards } from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';

import { AuthenticatedSupabaseClient } from '../auth/current-user.decorator.js';
import { SupabaseAuthGuard } from '../auth/supabase-auth.guard.js';
import { ConfigService } from './config.service.js';
import type { HistoryPage, RatesBody } from './config.contract.js';
import {
  assertBps,
  assertExpectedUpdatedAt,
  assertKnownFields,
  assertLimit,
  assertReason,
} from './config.validation.js';

/**
 * Platform config surface. There is no role guard here on purpose: the
 * SECURITY DEFINER functions of Migration #24 read the caller's own role row
 * and are the only authority. A JavaScript check in this file would be a
 * convenience at best and a second, weaker source of truth at worst.
 */
@Controller('staff/config')
@UseGuards(SupabaseAuthGuard)
export class ConfigController {
  constructor(private readonly config: ConfigService) {}

  @Get()
  async current(@AuthenticatedSupabaseClient() client: SupabaseClient): Promise<RatesBody> {
    return this.config.getRates(client);
  }

  @Get('history')
  async history(
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Query('limit') limit: unknown,
    @Query('cursor') cursor: unknown,
  ): Promise<HistoryPage> {
    const parsedLimit = assertLimit(limit);
    if (cursor !== undefined && typeof cursor !== 'string') {
      throw new Error('unreachable: cursor validation rejects a non-string');
    }
    return this.config.listHistory(client, parsedLimit, cursor);
  }

  @Post()
  async change(
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Body() body: unknown,
  ): Promise<RatesBody> {
    const value = assertKnownFields(body);
    const expectedUpdatedAt = assertExpectedUpdatedAt(value.expectedUpdatedAt);
    const platformFeeBps = assertBps(value.platformFeeBps, 'platformFeeBps');
    const taxBps = assertBps(value.taxBps, 'taxBps');
    const weightDiscrepancyThresholdBps = assertBps(
      value.weightDiscrepancyThresholdBps,
      'weightDiscrepancyThresholdBps',
    );
    const reason = assertReason(value.reason);
    return this.config.setRates(client, {
      expectedUpdatedAt,
      platformFeeBps,
      taxBps,
      weightDiscrepancyThresholdBps,
      reason,
    });
  }
}
