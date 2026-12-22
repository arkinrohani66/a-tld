import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  AuthenticatedSupabaseClient,
  CurrentUser,
} from '../auth/current-user.decorator.js';
import { SupabaseAuthGuard } from '../auth/supabase-auth.guard.js';
import type { AuthenticatedUser } from '../auth/authenticated-user.js';
import { parsePage } from '../loads/loads.validation.js';
import type {
  DocumentListResponse,
  DocumentResponse,
  TripListResponse,
  TripResponse,
} from './trips.contract.js';
import {
  createDocument,
  departTrip,
  getTrip,
  listDocuments,
  listTrips,
} from './trips.service.js';
import {
  latestLocation,
  reportLocation,
  type LocationResponse,
} from './trip-locations.service.js';
import { parseCreateLocation } from './trip-locations.validation.js';
import {
  listMessages,
  sendMessage,
  type MessagePage,
  type TripMessageResponse,
} from './trip-chat.service.js';
import { parseMessageBody } from './trip-chat.validation.js';
import {
  parseCreateDocument,
  parseDepartBody,
  parseTripId,
  parseTripStatusFilter,
} from './trips.validation.js';
import { buildWaybill } from './waybill.service.js';

/**
 * Trip progress and document metadata, mounted under the `/api` prefix.
 *
 * Every route runs as the caller: the guard builds a token-scoped client, RLS
 * selects the rows, and the database alone decides whether a document may be
 * recorded or a trip may depart. This layer parses the request, calls the
 * service and nothing else.
 */
@Controller('trips')
export class TripsController {
  @Get()
  @UseGuards(SupabaseAuthGuard)
  async listTrips(
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Query() query: Record<string, unknown>,
  ): Promise<TripListResponse> {
    const page = parsePage(query);
    const status = parseTripStatusFilter(query);

    return listTrips(client, page, status);
  }

  @Get(':id')
  @UseGuards(SupabaseAuthGuard)
  async getTrip(
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Param('id') idParam: string,
  ): Promise<TripResponse> {
    return getTrip(client, parseTripId(idParam));
  }

  @Get(':id/documents')
  @UseGuards(SupabaseAuthGuard)
  async listDocuments(
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Param('id') idParam: string,
    @Query() query: Record<string, unknown>,
  ): Promise<DocumentListResponse> {
    const tripId = parseTripId(idParam);
    const page = parsePage(query);

    return listDocuments(client, tripId, page);
  }

  @Post(':id/documents')
  @UseGuards(SupabaseAuthGuard)
  async createDocument(
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') idParam: string,
    @Body() body: unknown,
  ): Promise<DocumentResponse> {
    const tripId = parseTripId(idParam);
    const payload = parseCreateDocument(body);

    return createDocument(client, tripId, payload, user.userId);
  }

  /**
   * The internal waybill as a Persian PDF, assembled from rows the caller may
   * already read. RLS is the access decision; a trip the caller cannot see is a
   * 404 from the same body as every other trip route. The PDF content type is
   * set on the stream itself, not as a route header, so an error response keeps
   * its JSON body.
   */
  @Get(':id/waybill')
  @UseGuards(SupabaseAuthGuard)
  async waybill(
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Param('id') idParam: string,
  ): Promise<StreamableFile> {
    const tripId = parseTripId(idParam);
    const { number, pdf } = await buildWaybill(client, tripId, new Date());

    return new StreamableFile(pdf, {
      type: 'application/pdf',
      disposition: `inline; filename="${number}.pdf"`,
    });
  }

  @Post(':id/depart')  @HttpCode(200)
  @UseGuards(SupabaseAuthGuard)
  async depart(
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Param('id') idParam: string,
    @Body() body: unknown,
  ): Promise<TripResponse> {
    const tripId = parseTripId(idParam);
    parseDepartBody(body);

    return departTrip(client, tripId);
  }

  /**
   * The driver reports one position. The trip must be the caller's and under
   * way; the database guard is the authority.
   */
  @Post(':id/locations')
  @UseGuards(SupabaseAuthGuard)
  async reportLocation(
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') idParam: string,
    @Body() body: unknown,
  ): Promise<LocationResponse> {
    const tripId = parseTripId(idParam);
    const payload = parseCreateLocation(body);

    return reportLocation(client, tripId, user.userId, payload);
  }

  /**
   * The newest position of one trip, for a map poll: the driver, the load's
   * shipper, or staff. `null` when nothing was reported yet.
   */
  @Get(':id/locations/latest')
  @UseGuards(SupabaseAuthGuard)
  async latestLocation(
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Param('id') idParam: string,
  ): Promise<LocationResponse | null> {
    return latestLocation(client, parseTripId(idParam));
  }

  /** One page of the trip chat, oldest first; `after` appends on a poll. */
  @Get(':id/messages')
  @UseGuards(SupabaseAuthGuard)
  async messages(
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Param('id') idParam: string,
    @Query() query: Record<string, unknown>,
  ): Promise<MessagePage> {
    const tripId = parseTripId(idParam);
    const after = typeof query['after'] === 'string' && query['after'] !== '' ? query['after'] : null;
    const limit = Math.min(Math.max(Number(query['limit'] ?? 50) || 50, 1), 100);

    return listMessages(client, tripId, after, limit);
  }

  /** The caller sends one message; only the trip's two parties may. */
  @Post(':id/messages')
  @UseGuards(SupabaseAuthGuard)
  async sendMessage(
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') idParam: string,
    @Body() body: unknown,
  ): Promise<TripMessageResponse> {
    return sendMessage(client, parseTripId(idParam), user.userId, parseMessageBody(body));
  }
}
