import { Body, Controller, Get, Module, Param, Patch, UseGuards } from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';

import { AuthenticatedSupabaseClient, CurrentUser } from '../auth/current-user.decorator.js';
import { SupabaseAuthGuard } from '../auth/supabase-auth.guard.js';
import { SupabaseClientFactory } from '../supabase/supabase-client.factory.js';
import type { AuthenticatedUser } from '../auth/authenticated-user.js';
import {
  StaffService,
  assertDecision,
  assertReason,
  assertTargetType,
  assertUuid,
  type FleetQueueRow,
  type FleetTargetType,
  type KycQueueRow,
  type ReviewEventRow,
} from './staff.service.js';

const KYC_DECISIONS: readonly string[] = ['approved', 'rejected'];
const FLEET_DECISIONS: readonly string[] = ['approved', 'needs_changes'];

interface DecisionBody {
  decision?: unknown;
  reason?: unknown;
}

/**
 * Staff review surface. Every route runs as the caller under RLS, and the
 * service refuses a caller whose own row is not an active super_admin or
 * ops_admin before any review query is sent.
 */
@Controller('staff')
@UseGuards(SupabaseAuthGuard)
export class StaffController {
  constructor(private readonly staff: StaffService) {}

  @Get('kyc')
  async kycQueue(
    @CurrentUser() user: AuthenticatedUser,
    @AuthenticatedSupabaseClient() client: SupabaseClient,
  ): Promise<{ items: KycQueueRow[] }> {
    await this.staff.assertReviewer(client, user.userId);
    return { items: await this.staff.listKyc(client) };
  }

  @Get('kyc/:id')
  async kycOne(
    @CurrentUser() user: AuthenticatedUser,
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Param('id') id: string,
  ): Promise<KycQueueRow> {
    await this.staff.assertReviewer(client, user.userId);
    return this.staff.getKyc(client, assertUuid(id, 'KYC_RECORD_NOT_FOUND'));
  }

  @Patch('kyc/:id')
  async kycReview(
    @CurrentUser() user: AuthenticatedUser,
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Param('id') id: string,
    @Body() body: DecisionBody,
  ): Promise<KycQueueRow> {
    await this.staff.assertReviewer(client, user.userId);
    const recordId = assertUuid(id, 'KYC_RECORD_NOT_FOUND');
    const decision = assertDecision(body.decision, KYC_DECISIONS, 'KYC_DECISION_INVALID');
    const reason = assertReason(body.reason);
    return this.staff.reviewKyc(client, recordId, decision, reason);
  }

  @Get('fleet')
  async fleetQueue(
    @CurrentUser() user: AuthenticatedUser,
    @AuthenticatedSupabaseClient() client: SupabaseClient,
  ): Promise<{ vehicles: FleetQueueRow[]; trailers: FleetQueueRow[] }> {
    await this.staff.assertReviewer(client, user.userId);
    const [vehicles, trailers] = await Promise.all([
      this.staff.listFleet(client, 'vehicle'),
      this.staff.listFleet(client, 'trailer'),
    ]);
    return { vehicles, trailers };
  }

  @Get('fleet/:type/:id')
  async fleetOne(
    @CurrentUser() user: AuthenticatedUser,
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Param('type') type: string,
    @Param('id') id: string,
  ): Promise<FleetQueueRow> {
    await this.staff.assertReviewer(client, user.userId);
    const target = assertTargetType(type);
    return this.staff.getFleet(client, target, assertUuid(id, 'FLEET_TARGET_NOT_FOUND'));
  }

  @Patch('fleet/:type/:id')
  async fleetReview(
    @CurrentUser() user: AuthenticatedUser,
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Param('type') type: string,
    @Param('id') id: string,
    @Body() body: DecisionBody,
  ): Promise<Record<string, unknown>> {
    await this.staff.assertReviewer(client, user.userId);
    const target: FleetTargetType = assertTargetType(type);
    const targetId = assertUuid(id, 'FLEET_TARGET_NOT_FOUND');
    const decision = assertDecision(body.decision, FLEET_DECISIONS, 'FLEET_DECISION_INVALID');
    const reason = assertReason(body.reason);
    return this.staff.reviewFleet(client, target, targetId, decision, reason);
  }

  @Get('reviews')
  async trail(
    @CurrentUser() user: AuthenticatedUser,
    @AuthenticatedSupabaseClient() client: SupabaseClient,
  ): Promise<{ items: ReviewEventRow[] }> {
    await this.staff.assertReviewer(client, user.userId);
    return { items: await this.staff.listTrail(client) };
  }
}

/**
 * The module carries its own guard and client factory, like the payments module,
 * so it never depends on what AppModule happens to provide.
 */
@Module({
  controllers: [StaffController],
  providers: [
    StaffService,
    {
      provide: SupabaseClientFactory,
      useFactory: () => new SupabaseClientFactory(process.env),
    },
    SupabaseAuthGuard,
  ],
})
export class StaffModule {}
