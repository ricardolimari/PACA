import { Module } from '@nestjs/common';
import { ProtheusDiscoveryService } from './discovery.service';
import { ScService } from './sc.service';
import { PatchService } from './patch.service';
import { BinaryUpdateService } from './binary-update.service';
import { NativePickerService } from './native-picker.service';
import { RpoDeployService } from './rpo-deploy.service';
import { DictionaryService } from './dictionary.service';
import { NotifyService } from './notify.service';
import { MetricsService } from './metrics.service';
import { IniEditService } from './ini-edit.service';
import { GitService } from './git.service';
import { EnvironmentCreateService } from './environment-create.service';
import { MaintenanceService } from './maintenance.service';
import { UpddistrPipelineService } from './upddistr-pipeline.service';
import { UtilsService } from './utils.service';
import { SvcLogsService } from './svc-logs.service';
import { DbCloneService } from './db-clone.service';
import { PgCloneService } from './pg-clone.service';
import { OracleCloneService } from './oracle-clone.service';
import { BinariesService } from './binaries.service';
import { ObjectInspectorService } from './object-inspector.service';
import { PersistenceModule } from '../persistence/persistence.module';

@Module({
  imports: [PersistenceModule],
  providers: [
    ScService,
    ProtheusDiscoveryService,
    PatchService,
    BinaryUpdateService,
    BinariesService,
    NativePickerService,
    RpoDeployService,
    DictionaryService,
    NotifyService,
    MetricsService,
    IniEditService,
    GitService,
    EnvironmentCreateService,
    MaintenanceService,
    UpddistrPipelineService,
    UtilsService,
    SvcLogsService,
    DbCloneService,
    PgCloneService,
    OracleCloneService,
    ObjectInspectorService,
  ],
  exports: [
    ScService,
    ProtheusDiscoveryService,
    PatchService,
    BinaryUpdateService,
    NativePickerService,
    RpoDeployService,
    DictionaryService,
    NotifyService,
    MetricsService,
    IniEditService,
    GitService,
    EnvironmentCreateService,
    MaintenanceService,
    UpddistrPipelineService,
    UtilsService,
    SvcLogsService,
    DbCloneService,
    PgCloneService,
    OracleCloneService,
    BinariesService,
    ObjectInspectorService,
  ],
})
export class ProtheusModule {}
