import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { EnvironmentsController } from './environments.controller';
import { SchedulesController } from './schedules.controller';
import { AuditController } from './audit.controller';
import { HealthController } from './health.controller';
import { SettingsController } from './settings.controller';
import { SystemController } from './system.controller';
import { FsController } from './fs.controller';
import { RpoController } from './rpo.controller';
import { ObjectsController } from './objects.controller';
import { CompileController } from './compile.controller';
import { GitController } from './git.controller';
import { DictionaryController } from './dictionary.controller';
import { MetricsController } from './metrics.controller';
import { IniController } from './ini.controller';
import { MaintenanceController } from './maintenance.controller';
import { UtilsController } from './utils.controller';
import { SvcLogsController } from './svc-logs.controller';
import { ActivityController } from './activity.controller';
import { DbcloneController } from './dbclone.controller';
import { PgcloneController } from './pgclone.controller';
import { OraclecloneController } from './oracleclone.controller';
import { SupportController } from './support.controller';
import { OverviewController } from './overview.controller';
import { SupportBundleService } from './support-bundle.service';
import { ProtheusModule } from '../protheus/protheus.module';
import { PersistenceModule } from '../persistence/persistence.module';

@Module({
  imports: [ProtheusModule, PersistenceModule, AuthModule],
  controllers: [
    EnvironmentsController,
    SchedulesController,
    AuditController,
    HealthController,
    SettingsController,
    SystemController,
    FsController,
    RpoController,
    ObjectsController,
    CompileController,
    GitController,
    DictionaryController,
    MetricsController,
    IniController,
    MaintenanceController,
    UtilsController,
    SvcLogsController,
    ActivityController,
    DbcloneController,
    PgcloneController,
    OraclecloneController,
    SupportController,
    OverviewController,
  ],
  providers: [SupportBundleService],
})
export class WebModule {}
