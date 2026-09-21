import { Module } from '@nestjs/common';
import { DaemonModule } from './daemon/daemon.module';
import { WebModule } from './web/web.module';
import { AuthModule } from './auth/auth.module';
import { LoggingModule } from './logging/logging.module';

@Module({
  imports: [LoggingModule, AuthModule, DaemonModule, WebModule],
})
export class AppModule {}
