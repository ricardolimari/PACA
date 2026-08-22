import { Module } from '@nestjs/common';
import { DatabaseService } from './database.service';
import { AuditLogService } from './audit-log.service';
import { ScheduleRepository } from './schedule.repository';
import { SettingsRepository } from './settings.repository';

@Module({
  providers: [
    DatabaseService,
    AuditLogService,
    ScheduleRepository,
    SettingsRepository,
  ],
  exports: [
    DatabaseService,
    AuditLogService,
    ScheduleRepository,
    SettingsRepository,
  ],
})
export class PersistenceModule {}
