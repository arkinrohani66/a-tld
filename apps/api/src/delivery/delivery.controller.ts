import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  AuthenticatedSupabaseClient,
  CurrentUser,
} from '../auth/current-user.decorator.js';
import { SupabaseAuthGuard } from '../auth/supabase-auth.guard.js';
import type { AuthenticatedUser } from '../auth/authenticated-user.js';
import type {
  ConfirmationResponse,
  DeliveryStatusResponse,
  RulingResponse,
  SignatureChallengeResponse,
} from './delivery.contract.js';
import {
  completeTrip,
  createConfirmation,
  createRuling,
  getDeliveryStatus,
  issueDeliveryChallenge,
  signDelivery,
} from './delivery.service.js';
import {
  parseCompleteBody,
  parseCreateConfirmation,
  parseCreateRuling,
  parseCreateSignature,
  parseTripId,
} from './delivery.validation.js';

/**
 * Delivery routes, mounted under `/api` beside the trip routes.
 *
 *   POST /api/trips/:id/delivery-confirmation  — record the receipt confirmation
 *   POST /api/trips/:id/complete               — run the backend completion path
 *   POST /api/trips/:id/arbitration            — record an arbitration ruling
 *   GET  /api/trips/:id/delivery               — read the resulting delivery state
 *
 * Every route runs as the caller. The controller parses, calls the service and
 * nothing else; the database decides whether each call is allowed.
 */
@Controller('trips')
export class DeliveryController {
  @Post(':id/delivery-confirmation')
  @UseGuards(SupabaseAuthGuard)
  async createConfirmation(
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') idParam: string,
    @Body() body: unknown,
  ): Promise<ConfirmationResponse> {
    const tripId = parseTripId(idParam);
    const payload = parseCreateConfirmation(body);

    return createConfirmation(client, tripId, user.userId, payload);
  }

  @Post(':id/complete')
  @HttpCode(200)
  @UseGuards(SupabaseAuthGuard)
  async complete(
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Param('id') idParam: string,
    @Body() body: unknown,
  ): Promise<DeliveryStatusResponse> {
    const tripId = parseTripId(idParam);
    parseCompleteBody(body);

    return completeTrip(client, tripId);
  }

  @Post(':id/arbitration')
  @UseGuards(SupabaseAuthGuard)
  async createRuling(
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') idParam: string,
    @Body() body: unknown,
  ): Promise<RulingResponse> {
    const tripId = parseTripId(idParam);
    const payload = parseCreateRuling(body);

    return createRuling(client, tripId, user.userId, payload);
  }

  @Get(':id/delivery')
  @UseGuards(SupabaseAuthGuard)
  async getDelivery(
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Param('id') idParam: string,
  ): Promise<DeliveryStatusResponse> {
    return getDeliveryStatus(client, parseTripId(idParam));
  }

  /**
   * The digital signature, step one: issue a one-time challenge bound to the
   * current delivery content. Only a party of the trip may ask for it.
   */
  @Post(':id/signature-challenge')
  @UseGuards(SupabaseAuthGuard)
  async issueSignatureChallenge(
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Param('id') idParam: string,
  ): Promise<SignatureChallengeResponse> {
    return issueDeliveryChallenge(client, parseTripId(idParam));
  }

  /**
   * The digital signature, step two: sign the challenge with a fresh OTP
   * (the verify endpoint recorded the proof). The database re-derives the
   * content hash, consumes the challenge and writes the append-only
   * confirmation; a changed delivery is refused instead of signed.
   */
  @Post(':id/signature')
  @UseGuards(SupabaseAuthGuard)
  async sign(
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Param('id') idParam: string,
    @Body() body: unknown,
  ): Promise<ConfirmationResponse> {
    const tripId = parseTripId(idParam);
    const payload = parseCreateSignature(body);

    return signDelivery(client, tripId, payload);
  }
}
