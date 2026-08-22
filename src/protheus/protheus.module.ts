import { Module } from '@nestjs/common';
import { ProtheusDiscoveryService } from './discovery.service';
import { ScService } from './sc.service';
import { PatchService } from './patch.service';
import { NativePickerService } from './native-picker.service';
import { RpoDeployService } from './rpo-deploy.service';
import { NotifyService } from './notify.service';
import { PersistenceModule } from '../persistence/persistence.module';

@Module({
  imports: [PersistenceModule],
  providers: [
    ScService,
    ProtheusDiscoveryService,
    PatchService,
    NativePickerService,
    RpoDeployService,
    NotifyService,
  ],
  exports: [
    ScService,
    ProtheusDiscoveryService,
    PatchService,
    NativePickerService,
    RpoDeployService,
    NotifyService,
  ],
})
export class ProtheusModule {}
