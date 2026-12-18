import { Global, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AuthSessionsModule } from '@/features/auth/auth-sessions.module';
import { OrganizationsModule } from '@/features/organizations/organizations.module';
import { ProductModelModule } from '@/features/products/models/product-model.module';
import { UserModelModule } from '@/features/users/models/user-model.module';
import { PolicyEngine } from './policy-engine.service';
import { ScopedResourcesService } from './scoped-resources.service';

@Global()
@Module({
  imports: [
    ConfigModule,
    AuthSessionsModule,
    OrganizationsModule,
    UserModelModule,
    ProductModelModule,
  ],
  providers: [ScopedResourcesService, PolicyEngine],
  exports: [ScopedResourcesService],
})
export class ScopedResourcesModule {}
