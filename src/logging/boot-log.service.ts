import { Injectable, OnApplicationShutdown } from '@nestjs/common';
import { OnModuleInit } from '@nestjs/common';
import { pacaConfig } from '../config/paca.config';
import { describeExecError } from './incident';
import { OperationLogService } from './operation-log.service';

/**
 * Bordas de boot/shutdown no log operacional (origem `system`).
 * O daemon residente loga as suas próprias bordas (`resident.service.ts`).
 */
@Injectable()
export class BootLogService implements OnModuleInit, OnApplicationShutdown {
  constructor(private readonly oplog: OperationLogService) {}

  private static handlersInstalled = false;

  onModuleInit(): void {
    this.installProcessHandlers();
    this.oplog.info(
      'system',
      `PACA boot porta=${pacaConfig.port} dataDir=${pacaConfig.dataDir} log=${this.oplog.logPath}`,
    );
  }

  /**
   * Sem isso, uma exceção fora de requisição (daemon, timers, promessa solta)
   * só aparece no stderr do NSSM — ou nem isso. `uncaughtException` mantém o
   * comportamento padrão do Node (encerra com código 1; o NSSM reinicia) mas
   * grava a causa antes; `unhandledRejection` só registra e o serviço segue.
   */
  private installProcessHandlers(): void {
    if (BootLogService.handlersInstalled) return;
    BootLogService.handlersInstalled = true;
    process.on('uncaughtException', (error: Error) => {
      this.oplog.error('system', `uncaughtException :: ${error?.message}`, {
        stack: error?.stack,
        exec: describeExecError(error),
      });
      process.exit(1);
    });
    process.on('unhandledRejection', (reason: unknown) => {
      const err = reason instanceof Error ? reason : undefined;
      this.oplog.error(
        'system',
        `unhandledRejection :: ${err?.message ?? String(reason)}`,
        { stack: err?.stack, exec: describeExecError(reason) },
      );
    });
  }

  onApplicationShutdown(signal?: string): void {
    this.oplog.info(
      'system',
      `PACA shutdown${signal ? ` signal=${signal}` : ''}`,
    );
  }
}
