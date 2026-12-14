import { Module } from '@nestjs/common';

import { SupabaseAuthGuard } from '../auth/supabase-auth.guard.js';
import { SupabaseClientFactory } from '../supabase/supabase-client.factory.js';
import { FinanceController } from './finance.controller.js';

/**
 * The finance read surface.
 *
 * The module carries its own guard and client factory, like PaymentsModule, so
 * it does not depend on what AppModule happens to provide and a test can build
 * the graph with no environment at all.
 */
@Module({
  controllers: [FinanceController],
  providers: [
    {
      provide: SupabaseClientFactory,
      useFactory: () => new SupabaseClientFactory(process.env),
    },
    SupabaseAuthGuard,
  ],
})
export class FinanceModule {}
