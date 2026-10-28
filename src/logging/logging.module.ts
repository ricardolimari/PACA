import { Global, Module } from '@nestjs/common';
import { APP_FILTER, APP_INTERCEPTOR } from '@nestjs/core';
import { BootLogService } from './boot-log.service';
import { IncidentExceptionFilter } from './incident.filter';
import { OperationLogInterceptor } from './operation-log.interceptor';
import { OperationLogService } from './operation-log.service';

/**
 * Log operacional dev-only (em disco, invisível na interface web).
 * Global para que `AuditLogService` (espelho da auditoria) e o daemon
 * residente injetem `OperationLogService` sem importar este módulo em
 * todo lugar. Não expõe nenhum endpoint HTTP.
 */
@Global()
@Module({
  providers: [
    OperationLogService,
    BootLogService,
    { provide: APP_INTERCEPTOR, useClass: OperationLogInterceptor },
    { provide: APP_FILTER, useClass: IncidentExceptionFilter },
  ],
  exports: [OperationLogService],
})
export class LoggingModule {}
