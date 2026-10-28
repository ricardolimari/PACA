import {
  HttpException,
  Injectable,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { Observable, tap } from 'rxjs';
import type { RequestWithUser } from '../auth/current-user';
import {
  describeExecError,
  newIncidentId,
  shouldTagIncident,
} from './incident';
import type { RequestWithIncident } from './incident.filter';
import { OperationLogService, redactLogValue } from './operation-log.service';

function actorOf(req: Request): string {
  const username = (req as RequestWithUser).user?.username?.trim();
  return username ? username : '-';
}

function shortJson(value: unknown, maxChars: number): string | undefined {
  if (value === null || value === undefined) return undefined;
  try {
    const redacted = redactLogValue(value);
    const text =
      typeof redacted === 'string' ? redacted : JSON.stringify(redacted);
    if (!text || text === '{}' || text === '[]' || text === '""') {
      return undefined;
    }
    const flat = text.replace(/\r?\n/g, ' | ');
    return flat.length > maxChars
      ? `${flat.slice(0, maxChars)}…(truncado)`
      : flat;
  } catch {
    return '[unserializable]';
  }
}

function requestBodyOf(req: Request): unknown {
  const contentType = String(req.headers['content-type'] ?? '');
  // Upload (patch/fonte) pode ser binário e grande: nunca serializa o corpo.
  if (contentType.includes('multipart')) return '<multipart>';
  return (req as Request & { body?: unknown }).body;
}

function statusOf(error: unknown): number {
  if (error instanceof HttpException) return error.getStatus();
  const status = (error as { status?: unknown })?.status;
  return typeof status === 'number' ? status : 500;
}

function errorNameOf(error: unknown): string {
  if (error instanceof Error && error.name) return error.name;
  return 'Error';
}

/**
 * Loga cada requisição à API (leve, uma linha): método, path, status,
 * duração, ator, query/body redigidos. Erros lançados pelos controllers
 * ganham uma linha ERROR extra com stack redigida — sem filtro global de
 * exceções, então o formato de erro padrão do NestJS segue intacto.
 * Estáticos (`index.html`, `/logo.png`) não passam por aqui (só controllers).
 */
@Injectable()
export class OperationLogInterceptor implements NestInterceptor {
  constructor(private readonly oplog: OperationLogService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = context.switchToHttp().getRequest<Request>();
    const res = context.switchToHttp().getResponse<Response>();
    const startedAt = Date.now();
    const method = (req.method ?? 'GET').toUpperCase();
    const path = req.url ? req.url.split('?')[0] : '/';
    const query = shortJson(req.query, 1000);
    const body = shortJson(requestBodyOf(req), 2000);

    return next.handle().pipe(
      tap({
        next: () => {
          const ms = Date.now() - startedAt;
          const status = res.statusCode ?? 200;
          const level =
            status >= 500 ? 'ERROR' : status >= 400 ? 'WARN' : 'INFO';
          const detail = [
            `${method} ${path}`,
            String(status),
            `${(ms / 1000).toFixed(3)}s`,
            `actor=${actorOf(req)}`,
            query ? `query=${query}` : '',
            body ? `body=${body}` : '',
          ]
            .filter(Boolean)
            .join(' ');
          this.oplog.log(level, 'api', detail);
        },
        error: (error: unknown) => {
          const ms = Date.now() - startedAt;
          const status = statusOf(error);
          const message =
            error instanceof Error ? error.message : String(error);
          const stack =
            error instanceof Error && error.stack ? error.stack : String(error);
          // Mesmo ID devolvido ao operador pelo IncidentExceptionFilter.
          let incident: string | undefined;
          if (shouldTagIncident(status)) {
            incident = newIncidentId();
            (req as RequestWithIncident).incidentId = incident;
          }
          const detail = [
            incident ? `incident=${incident}` : '',
            `${method} ${path}`,
            String(status),
            `${(ms / 1000).toFixed(3)}s`,
            `actor=${actorOf(req)}`,
            query ? `query=${query}` : '',
            body ? `body=${body}` : '',
            `:: ${errorNameOf(error)}: ${message}`,
          ]
            .filter(Boolean)
            .join(' ');
          // Stack vai como `extra` (redigida + truncada pelo serviço).
          this.oplog.error('api', detail, {
            stack,
            exec: describeExecError(error),
          });
        },
      }),
    );
  }
}
