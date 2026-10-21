import { Module } from '@nestjs/common';
import { DatabaseService } from './database.service';
import { AuditLogService } from './audit-log.service';
import { ScheduleRepository } from './schedule.repository';
import { SettingsRepository } from './settings.repository';
import { LibUpdateRepository } from './lib-update.repository';
import { UtilSamplesRepository } from './util-samples.repository';

@Module({
  providers: [
    DatabaseService,
    AuditLogService,
    ScheduleRepository,
    SettingsRepository,
    LibUpdateRepository,
    UtilSamplesRepository,
  ],
  exports: [
    DatabaseService,
    AuditLogService,
    ScheduleRepository,
    SettingsRepository,
    LibUpdateRepository,
    UtilSamplesRepository,
  ],
})
export class PersistenceModule {}
