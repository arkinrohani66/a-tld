import { Module } from '@nestjs/common';

import { SupabaseAuthGuard } from '../auth/supabase-auth.guard.js';
import { SupabaseClientFactory } from '../supabase/supabase-client.factory.js';
import { ConfigController } from './config.controller.js';
import { ConfigService } from './config.service.js';

/** Registered in AppModule; the guard and the client factory travel with the routes. */
@Module({
  controllers: [ConfigController],
  providers: [
    ConfigService,
    {
      provide: SupabaseClientFactory,
      useFactory: () => new SupabaseClientFactory(process.env),
    },
    SupabaseAuthGuard,
  ],
})
export class PlatformConfigModule {}
