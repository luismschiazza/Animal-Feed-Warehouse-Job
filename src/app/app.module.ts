import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { ThrottlerGuard, ThrottlerModule, seconds } from '@nestjs/throttler';
import { GenerateJwtSecretCommand } from '@/commands/generate-jwt-secret.command';
import { SeedCommand } from '@/commands/seed.command';
import { SeedModule } from '@/commands/seed/seed.module';
import { AuthorizationModule } from '@/common/authorization/authorization.module';
import { ValidateObjectIdPipe } from '@/common/pipes/validate-object-id.pipe';
import { shouldSkipThrottle } from '@/common/throttling/throttler.config';
import { validateEnvironment } from '@/config/environment.validation';
import { AttendanceModule } from '@/features/attendance/attendance.module';
import { AuthModule } from '@/features/auth/auth.module';
import { DisciplinesModule } from '@/features/disciplines/disciplines.module';
import { GradesModule } from '@/features/grades/grades.module';
import { MeetingsModule } from '@/features/meeting/meeting.module';
import { ProductsModule } from '@/features/products/products.module';
import { StockLocationsModule } from '@/features/stock-locations/stock-locations.module';
import { StockReceiptsModule } from '@/features/stock-receipts/stock-receipts.module';
import { StockTraceModule } from '@/features/stock-trace/stock-trace.module';
import { UsersModule } from '@/features/users/users.module';
import { DatabaseModule } from '@/insfrastructure/database/database.module';
import { AppController } from './controllers/app.controller';
import { HealthController } from './operations/health.controller';
import { OperationsService } from './operations/operations.service';
import { AppService } from './services/app.service';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      validate: validateEnvironment,
    }),
    EventEmitterModule.forRoot(),
    ThrottlerModule.forRoot([
      {
        ttl: seconds(60),
        limit: 5,
        skipIf: shouldSkipThrottle,
      },
    ]),

    DatabaseModule,
    AuthModule,
    AuthorizationModule,
    DisciplinesModule,
    AttendanceModule,
    MeetingsModule,
    UsersModule,
    ProductsModule,
    StockLocationsModule,
    StockReceiptsModule,
    StockTraceModule,
    GradesModule,
    SeedModule,
  ],
  controllers: [AppController, HealthController],
  providers: [
    AppService,
    OperationsService,
    GenerateJwtSecretCommand,
    SeedCommand,
    ValidateObjectIdPipe,
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
  ],
})
export class AppModule {}
