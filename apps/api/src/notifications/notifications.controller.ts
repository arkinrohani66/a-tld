import { Controller, Get, NotFoundException, Param, Patch, Query, UseGuards } from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';

import { AuthenticatedSupabaseClient } from '../auth/current-user.decorator.js';
import { SupabaseAuthGuard } from '../auth/supabase-auth.guard.js';
import { NotificationsService, NotificationView } from './notifications.service.js';
import { assertLimit, assertReadId } from './notifications.validation.js';

/**
 * The caller's own notification feed. The guard proves the token; the RLS
 * policy of Migration #30 (`notifications_own_select`) is the only authority
 * on which rows come back — a driver reading another user's feed gets an empty
 * page from the policy, not a filtered list from this code.
 */
@Controller('me/notifications')
@UseGuards(SupabaseAuthGuard)
export class NotificationsController {
  constructor(private readonly notifications: NotificationsService) {}

  @Get()
  async list(
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Query('limit') limit: unknown,
  ): Promise<{ items: NotificationView[] }> {
    return this.notifications.list(client, assertLimit(limit));
  }

  @Get(':id')
  async detail(
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Param('id') id: string,
  ): Promise<NotificationView> {
    const view = await this.notifications.detail(client, assertReadId(id));
    if (!view) {
      throw new NotFoundException('notification is not in your feed');
    }
    return view;
  }

  @Patch(':id/read')
  async markRead(
    @AuthenticatedSupabaseClient() client: SupabaseClient,
    @Param('id') id: string,
  ): Promise<NotificationView> {
    const view = await this.notifications.markRead(client, assertReadId(id));
    if (!view) {
      throw new NotFoundException('notification is not in your feed');
    }
    return view;
  }
}
