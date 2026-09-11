import { Module } from '@nestjs/common';
import { ProtheusDiscoveryService } from './discovery.service';
import { ScService } from './sc.service';
import { PatchService } from './patch.service';
import { NativePickerService } from './native-picker.service';
import { RpoDeployService } from './rpo-deploy.service';
import { DictionaryService } from './dictionary.service';
import { NotifyService } from './notify.service';
import { MetricsService } from './metrics.service';
import { IniEditService } from './ini-edit.service';
import { PersistenceModule } from '../persistence/persistence.module';

@Module({
  imports: [PersistenceModule],
  providers: [
    ScService,
    ProtheusDiscoveryService,
    PatchService,
    NativePickerService,
    RpoDeployService,
    DictionaryService,
    NotifyService,
    MetricsService,
    IniEditService,
  ],
  exports: [
    ScService,
    ProtheusDiscoveryService,
    PatchService,
    NativePickerService,
    RpoDeployService,
    DictionaryService,
    NotifyService,
    MetricsService,
    IniEditService,
  ],
})
export class ProtheusModule {}
