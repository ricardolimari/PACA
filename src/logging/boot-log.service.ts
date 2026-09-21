import { Injectable, OnApplicationShutdown } from '@nestjs/common';
import { OnModuleInit } from '@nestjs/common';
import { pacaConfig } from '../config/paca.config';
import { OperationLogService } from './operation-log.service';

/**
 * Bordas de boot/shutdown no log operacional (origem `system`).
 * O daemon residente loga as suas próprias bordas (`resident.service.ts`).
 */
@Injectable()
export class BootLogService implements OnModuleInit, OnApplicationShutdown {
  constructor(private readonly oplog: OperationLogService) {}

  onModuleInit(): void {
    this.oplog.info(
      'system',
      `PACA boot porta=${pacaConfig.port} dataDir=${pacaConfig.dataDir} log=${this.oplog.logPath}`,
    );
  }

  onApplicationShutdown(signal?: string): void {
    this.oplog.info(
      'system',
      `PACA shutdown${signal ? ` signal=${signal}` : ''}`,
    );
  }
}
