import { Module } from '@nestjs/common';
import { DaemonModule } from './daemon/daemon.module';
import { WebModule } from './web/web.module';

@Module({
  imports: [DaemonModule, WebModule],
})
export class AppModule {}
