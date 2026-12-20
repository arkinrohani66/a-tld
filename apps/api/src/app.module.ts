import 'reflect-metadata';

import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_FILTER } from '@nestjs/core';

import { ContractsController } from './contracts.controller.js';
import { DeliveryController } from './delivery/delivery.controller.js';
import { DatabaseExceptionFilter } from './errors/database-exception.filter.js';
import { HealthController } from './health.controller.js';
import { LoadsController } from './loads/loads.controller.js';
import { MeController } from './me/me.controller.js';
import { OffersController } from './offers/offers.controller.js';
import { PaymentsModule } from './payments/payments.module.js';
import { PlatformConfigModule } from './config/config.module.js';
import { DisputesModule } from './disputes/disputes.module.js';
import { FinanceModule } from './finance/finance.module.js';
import { NotificationsModule } from './notifications/notifications.module.js';

import { RegistrationService } from './registration/registration.service.js';
import { StaffModule } from './staff/staff.controller.js';
import { TripsController } from './trips/trips.controller.js';
import { SupabaseAuthGuard } from './auth/supabase-auth.guard.js';
import { OutboxWorker } from './outbox/outbox.worker.js';
import { ServiceRoleClientFactory } from './supabase/service-role.factory.js';
import { OtpController } from './auth/otp.controller.js';
import { OtpService } from './auth/otp.service.js';
import { OtpProofService } from './auth/otp-proof.service.js';
import { SelfHostedOtpService } from './auth/selfhosted-otp.service.js';
import { OtpHookController } from './auth/otp-hook.controller.js';
import { SmsGateway } from './auth/sms.gateway.js';
import { SupabaseClientFactory } from './supabase/supabase-client.factory.js';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      cache: true,
    }),
    PaymentsModule,
    StaffModule,
    PlatformConfigModule,
    DisputesModule,
    FinanceModule,
    NotificationsModule,
  ],
  controllers: [
    HealthController,
    ContractsController,
    MeController,
    OtpController,
    OtpHookController,
    LoadsController,
    OffersController,
    TripsController,
    DeliveryController,
  ],
  providers: [
    {
      // Read lazily: the API validates its Supabase settings at startup, not
      // while a module is being constructed, so tests can build the module with
      // no environment at all.
      provide: SupabaseClientFactory,
      useFactory: () => new SupabaseClientFactory(process.env),
    },
    SupabaseAuthGuard,
    OtpService,
    OtpProofService,
    {
      // Always provided; it is in charge only when AUTH_MODE=selfhosted, in
      // which case the internal OTP flow replaces Supabase Auth's phone OTP.
      provide: SelfHostedOtpService,
      useFactory: (sms: SmsGateway) => new SelfHostedOtpService(sms, process.env),
      inject: [SmsGateway],
    },
    {
      provide: SmsGateway,
      useFactory: () => new SmsGateway(process.env),
    },
    {
      provide: ServiceRoleClientFactory,
      useFactory: () => new ServiceRoleClientFactory(process.env),
    },
    OutboxWorker,
    {
      // Only the storage side (signed upload URLs, re-hashing) uses the
      // backend client; the row-level reads stay on the caller's client.
      provide: RegistrationService,
      useFactory: (clients: ServiceRoleClientFactory) => new RegistrationService(clients),
      inject: [ServiceRoleClientFactory],
    },
    {
      provide: APP_FILTER,
      useClass: DatabaseExceptionFilter,
    },
  ],
})
export class AppModule {}
