import { Body, Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';

import { AuthenticatedSupabaseClient } from '../auth/current-user.decorator.js';
import { SupabaseAuthGuard } from '../auth/supabase-auth.guard.js';
import type {
  ChallengeResponse,
  DisputeDetail,
  DisputeLedger,
  DisputePage,
  DisputeRuling,
  RulingResponse,
} from './disputes.contract.js';
import { DisputesService } from './disputes.service.js';
import {
  assertChallengeBody,
  assertCursor,
  assertLimit,
  assertRulingBody,
  assertStatusFilter,
  invalid,
} from './disputes.validation.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Staff dispute surface. There is no role guard here on purpose: the
 * SECURITY DEFINER functions of Migration #25 read the caller's own role row
 * and are the only authority. A JavaScript check would be a convenience at
 * best and a second, weaker source of truth at worst.
 */
@Controller('staff/disputes')
@UseGuards(SupabaseAuthGuard)
export class DisputesController {
  constructor(private readonly disputes: DisputesService) {}

  @Get()
  async list(
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Query('status') status: unknown,
    @Query('limit') limit: unknown,
    @Query('cursor') cursor: unknown,
  ): Promise<DisputePage> {
    return this.disputes.list(client, {
      status: assertStatusFilter(status),
      limit: assertLimit(limit),
      cursor: assertCursor(cursor),
    });
  }

  @Get(':tripId')
  async detail(
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Param('tripId') tripId: string,
  ): Promise<DisputeDetail> {
    return this.disputes.detail(client, assertTripId(tripId));
  }

  @Get(':tripId/ledger')
  async ledger(
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Param('tripId') tripId: string,
  ): Promise<DisputeLedger> {
    return this.disputes.ledger(client, assertTripId(tripId));
  }

  @Get(':tripId/rulings')
  async rulings(
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Param('tripId') tripId: string,
  ): Promise<DisputeRuling[]> {
    return this.disputes.rulings(client, assertTripId(tripId));
  }

  @Post(':tripId/mfa-challenge')
  async challenge(
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Param('tripId') tripId: string,
    @Body() body: unknown,
  ): Promise<ChallengeResponse> {
    return this.disputes.issueChallenge(client, assertTripId(tripId), assertChallengeBody(body));
  }

  @Post(':tripId/ruling')
  async rule(
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Param('tripId') tripId: string,
    @Body() body: unknown,
  ): Promise<RulingResponse> {
    return this.disputes.rule(client, assertTripId(tripId), assertRulingBody(body));
  }
}

function assertTripId(value: string): string {
  if (typeof value !== 'string' || !UUID.test(value)) {
    throw invalid('DISPUTE_TRIP_ID_INVALID', 'tripId must be a uuid');
  }
  return value;
}
