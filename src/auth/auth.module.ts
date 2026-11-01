import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { PersistenceModule } from '../persistence/persistence.module';
import { UsersRepository } from './users.repository';
import { AuthService } from './auth.service';
import { AuthController } from './auth.controller';
import { AuthGuard } from './auth.guard';
import { RolePermissionsService } from './role-permissions.service';

@Module({
  imports: [PersistenceModule],
  controllers: [AuthController],
  providers: [
    UsersRepository,
    AuthService,
    RolePermissionsService,
    { provide: APP_GUARD, useClass: AuthGuard },
  ],
  exports: [UsersRepository, AuthService, RolePermissionsService],
})
export class AuthModule {}
