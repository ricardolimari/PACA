import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { PersistenceModule } from '../persistence/persistence.module';
import { UsersRepository } from './users.repository';
import { AuthService } from './auth.service';
import { AuthController } from './auth.controller';
import { AuthGuard } from './auth.guard';
import { RolePermissionsService } from './role-permissions.service';
import { ActivityGuard } from './activity.guard';
import { ProtheusModule } from '../protheus/protheus.module';
import { AgentModule } from '../agent/agent.module';

@Module({
  imports: [PersistenceModule, ProtheusModule, AgentModule],
  controllers: [AuthController],
  providers: [
    UsersRepository,
    AuthService,
    RolePermissionsService,
    { provide: APP_GUARD, useClass: AuthGuard },
    // Depois do AuthGuard (mesma ordem de declaração): barra ação que depende dos serviços durante deploy etc.
    { provide: APP_GUARD, useClass: ActivityGuard },
  ],
  exports: [UsersRepository, AuthService, RolePermissionsService],
})
export class AuthModule {}
