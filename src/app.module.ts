import { Module } from '@nestjs/common';
import { DaemonModule } from './daemon/daemon.module';
import { WebModule } from './web/web.module';
import { AuthModule } from './auth/auth.module';
import { LoggingModule } from './logging/logging.module';
import { RootFallbackController } from './root-fallback.controller';

@Module({
  imports: [LoggingModule, AuthModule, DaemonModule, WebModule],
  controllers: [RootFallbackController],
})
export class AppModule {}
