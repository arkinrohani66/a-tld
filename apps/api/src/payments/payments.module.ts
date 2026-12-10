import { Module } from '@nestjs/common';

import { SupabaseAuthGuard } from '../auth/supabase-auth.guard.js';
import { SupabaseClientFactory } from '../supabase/supabase-client.factory.js';
import { PaymentsController } from './payments.controller.js';
import { PspClientFactory } from './psp-client.factory.js';

/**
 * The payment surface: one public webhook and one authenticated escrow read.
 *
 * The module carries its own guard and client factory so it does not depend on
 * what AppModule happens to provide. The factory is built lazily for the same
 * reason as the root one: the API validates its Supabase settings at startup,
 * not while a module is being constructed, so a test can build the graph with no
 * environment at all.
 */
@Module({
  controllers: [PaymentsController],
  providers: [
    PspClientFactory,
    {
      provide: SupabaseClientFactory,
      useFactory: () => new SupabaseClientFactory(process.env),
    },
    SupabaseAuthGuard,
  ],
})
export class PaymentsModule {}
