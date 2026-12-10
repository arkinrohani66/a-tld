import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  AuthenticatedSupabaseClient,
} from '../auth/current-user.decorator.js';
import { SupabaseAuthGuard } from '../auth/supabase-auth.guard.js';
import { BadRequestException } from '@nestjs/common';

import type { EscrowResponse, WebhookResponse } from './payments.contract.js';
import { PspClientFactory } from './psp-client.factory.js';
import { getEscrowForTrip, recordPspEvent } from './payments.service.js';
import {
  assertIntegrationsMode,
  parseTripId,
  parseWebhookBody,
  parseWebhookHeaders,
} from './payments.validation.js';

/** Only the part of the request this controller needs: the exact received bytes. */
interface RawRequestBody {
  rawBody?: Buffer | string;
}

/**
 * The payment routes.
 *
 * The webhook has no guard on purpose: the PSP cannot hold a user token, and
 * the signature plus the database's own HMAC check are the authentication. The
 * escrow read is a normal authenticated route whose visibility is RLS.
 */
@Controller()
export class PaymentsController {
  constructor(@Inject(PspClientFactory) private readonly pspClients: PspClientFactory) {}

  /**
   * POST /api/payments/webhook
   *
   * Order is the contract: mode, then body, then headers, then the database.
   * Every step before the database is decidable from the request alone.
   */
  @Post('payments/webhook')
  @HttpCode(200)
  async webhook(
    @Req() request: RawRequestBody,
    @Headers('x-psp-signature') signatureHeader: string | string[] | undefined,
    @Headers('x-psp-timestamp') timestampHeader: string | string[] | undefined,
    @Body() body: unknown,
  ): Promise<WebhookResponse> {
    assertIntegrationsMode(process.env);

    parseWebhookBody(body);
    const headers = parseWebhookHeaders({ signature: signatureHeader, timestamp: timestampHeader });

    const rawBody = request.rawBody;
    const exact = typeof rawBody === 'string' ? rawBody : rawBody?.toString('utf8');

    if (exact === undefined || exact === '') {
      throw new BadRequestException({
        code: 'RAW_BODY_UNAVAILABLE',
        message: 'the raw request body is required for signature verification',
      });
    }

    return recordPspEvent(this.pspClients.createAnonymous(), {
      rawBody: exact,
      signature: headers.signature,
      timestamp: headers.timestamp,
    });
  }

  /** GET /api/escrows/:tripId — one escrow, as its own row-level security sees it. */
  @Get('escrows/:tripId')
  @UseGuards(SupabaseAuthGuard)
  async escrow(
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Param('tripId') tripId: string,
  ): Promise<EscrowResponse> {
    return getEscrowForTrip(client, parseTripId(tripId));
  }
}
