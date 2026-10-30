import { Module } from '@nestjs/common';
import { EnvironmentsController } from './environments.controller';
import { SchedulesController } from './schedules.controller';
import { AuditController } from './audit.controller';
import { HealthController } from './health.controller';
import { SettingsController } from './settings.controller';
import { SystemController } from './system.controller';
import { PatchController } from './patch.controller';
import { BinariesController } from './binaries.controller';
import { BrowseController } from './browse.controller';
import { FsController } from './fs.controller';
import { RpoController } from './rpo.controller';
import { ObjectsController } from './objects.controller';
import { CompareController } from './compare.controller';
import { CompileController } from './compile.controller';
import { GitController } from './git.controller';
import { DictionaryController } from './dictionary.controller';
import { MetricsController } from './metrics.controller';
import { IniController } from './ini.controller';
import { MaintenanceController } from './maintenance.controller';
import { UtilsController } from './utils.controller';
import { SvcLogsController } from './svc-logs.controller';
import { DbcloneController } from './dbclone.controller';
import { PgcloneController } from './pgclone.controller';
import { OraclecloneController } from './oracleclone.controller';
import { SupportController } from './support.controller';
import { SupportBundleService } from './support-bundle.service';
import { ProtheusModule } from '../protheus/protheus.module';
import { PersistenceModule } from '../persistence/persistence.module';

@Module({
  imports: [ProtheusModule, PersistenceModule],
  controllers: [
    EnvironmentsController,
    SchedulesController,
    AuditController,
    HealthController,
    SettingsController,
    SystemController,
    PatchController,
    BinariesController,
    BrowseController,
    FsController,
    RpoController,
    ObjectsController,
    CompareController,
    CompileController,
    GitController,
    DictionaryController,
    MetricsController,
    IniController,
    MaintenanceController,
    UtilsController,
    SvcLogsController,
    DbcloneController,
    PgcloneController,
    OraclecloneController,
    SupportController,
  ],
  providers: [SupportBundleService],
})
export class WebModule {}
