import { Module } from '@nestjs/common';

import { SupabaseAuthGuard } from '../auth/supabase-auth.guard.js';
import { SupabaseClientFactory } from '../supabase/supabase-client.factory.js';
import { DisputesController } from './disputes.controller.js';
import { DisputesService } from './disputes.service.js';

/** Registered in AppModule; the guard and the client factory travel with the routes. */
@Module({
  controllers: [DisputesController],
  providers: [
    DisputesService,
    {
      provide: SupabaseClientFactory,
      useFactory: () => new SupabaseClientFactory(process.env),
    },
    SupabaseAuthGuard,
  ],
})
export class DisputesModule {}
