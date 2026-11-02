import {
  CanActivate,
  ConflictException,
  ExecutionContext,
  Injectable,
} from '@nestjs/common';
import type { Request } from 'express';
import { ActivityService, describeBusy } from '../protheus/activity.service';

function normalizePath(raw: string): string {
  return raw.split('?')[0].replace(/\/+$/, '') || '/';
}

/**
 * Ações que dependem dos serviços no ar (ou que os reiniciam/param) e por isso não podem rodar por cima de
 * um deploy, rollback, reinício, dicionário ou outra ação de serviço em andamento. Fora da lista (leituras,
 * Inspetor de Objetos, resposta ao alerta de serviço travado) nada é barrado.
 */
export function needsIdle(
  method: string,
  rawPath: string,
  body?: { dryRun?: unknown; restart?: unknown } | null,
): boolean {
  if (method.toUpperCase() !== 'POST') return false;
  const path = normalizePath(rawPath);
  if (path === '/api/services/bulk') return true;
  if (/^\/api\/services\/[^/]+\/(start|stop|restart|force-kill)$/.test(path)) {
    return true;
  }
  if (path === '/api/maintenance/exclusive') return true;
  if (/^\/api\/rpo\/(deploy|remove|defrag|rollback|restart)$/.test(path)) {
    return true;
  }
  if (path === '/api/compile/defrag') return true;
  if (path === '/api/dictionary/run') return true;
  // Limpeza de logs só mexe no serviço quando pede o reinício (parar, apagar, religar)
  if (path === '/api/svc-logs/cleanup') {
    return body?.dryRun !== true && body?.restart === true;
  }
  return false;
}

/** Guarda global (depois do AuthGuard): 409 com a tarefa em andamento quando a ação não pode rodar agora. */
@Injectable()
export class ActivityGuard implements CanActivate {
  constructor(private readonly activity: ActivityService) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context
      .switchToHttp()
      .getRequest<
        Request & { body?: { dryRun?: unknown; restart?: unknown } }
      >();
    const rawPath =
      (req as Request & { path?: string }).path ??
      (req.url ? req.url.split('?')[0] : '/');
    if (!needsIdle(req.method ?? 'GET', rawPath, req.body)) return true;
    const tasks = this.activity.current();
    if (tasks.length === 0) return true;
    throw new ConflictException({
      statusCode: 409,
      code: 'TASK_IN_PROGRESS',
      message: describeBusy(tasks),
      task: tasks[0],
      tasks,
    });
  }
}
