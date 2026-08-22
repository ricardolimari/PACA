import { Module, OnModuleInit } from '@nestjs/common';
import { ResidentService } from './resident.service';
import { PersistenceModule } from '../persistence/persistence.module';
import { ProtheusModule } from '../protheus/protheus.module';

@Module({
  imports: [PersistenceModule, ProtheusModule],
  providers: [ResidentService],
  exports: [ResidentService],
})
export class DaemonModule implements OnModuleInit {
  constructor(private readonly resident: ResidentService) {}

  onModuleInit(): void {
    this.resident.start();
  }
}
