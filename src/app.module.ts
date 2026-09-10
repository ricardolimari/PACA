import { Module } from '@nestjs/common';
import { DaemonModule } from './daemon/daemon.module';
import { WebModule } from './web/web.module';
import { AuthModule } from './auth/auth.module';

@Module({
  imports: [AuthModule, DaemonModule, WebModule],
})
export class AppModule {}
