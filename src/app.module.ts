import { Module } from '@nestjs/common';
import { DaemonModule } from './daemon/daemon.module';
import { WebModule } from './web/web.module';
import { AuthModule } from './auth/auth.module';
import { LoggingModule } from './logging/logging.module';
import { RootFallbackController } from './root-fallback.controller';
import { AgentModule } from './agent/agent.module';

@Module({
  imports: [LoggingModule, AuthModule, AgentModule, DaemonModule, WebModule],
  controllers: [RootFallbackController],
})
export class AppModule {}
