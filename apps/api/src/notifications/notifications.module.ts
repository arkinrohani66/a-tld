import { Module } from '@nestjs/common';

import { SupabaseAuthGuard } from '../auth/supabase-auth.guard.js';
import { SupabaseClientFactory } from '../supabase/supabase-client.factory.js';
import { NotificationsController } from './notifications.controller.js';
import { NotificationsService } from './notifications.service.js';

/** Registered in AppModule; the guard and the client factory travel with the routes. */
@Module({
  controllers: [NotificationsController],
  providers: [
    NotificationsService,
    {
      provide: SupabaseClientFactory,
      useFactory: () => new SupabaseClientFactory(process.env),
    },
    SupabaseAuthGuard,
  ],
})
export class NotificationsModule {}
