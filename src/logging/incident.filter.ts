import {
  Catch,
  HttpException,
  Injectable,
  type ArgumentsHost,
  type ExceptionFilter,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import {
  describeExecError,
  newIncidentId,
  shouldTagIncident,
  tagMessageWithIncident,
} from './incident';
import { OperationLogService } from './operation-log.service';

export type RequestWithIncident = Request & { incidentId?: string };

interface HttpLikeError {
  status?: unknown;
  statusCode?: unknown;
  message?: unknown;
}

/** Erros do middleware Express (body-parser etc.) trazem status 4xx/5xx próprio. */
function httpLikeStatus(exception: unknown): number | undefined {
  const e = exception as HttpLikeError | null;
  const status = e?.status ?? e?.statusCode;
  return typeof status === 'number' && status >= 400 && status <= 599
    ? status
    : undefined;
}

/**
 * Filtro global: mantém o formato de erro padrão do NestJS e acrescenta o ID
 * do incidente à `message` (todas as telas já exibem `data.message`, então o
 * operador passa a ver `... [ID ERR-XXXXXX]` sem mudar o frontend) e ao campo
 * `incidentId`. O ID é o mesmo da linha ERROR no `paca.log` (gerado pelo
 * interceptor quando a requisição passou por ele; senão, gerado e logado aqui).
 */
@Catch()
@Injectable()
export class IncidentExceptionFilter implements ExceptionFilter {
  constructor(private readonly oplog: OperationLogService) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const req = ctx.getRequest<RequestWithIncident>();
    if (res.headersSent) return;

    let status = 500;
    let body: Record<string, unknown>;
    if (exception instanceof HttpException) {
      status = exception.getStatus();
      const response = exception.getResponse();
      body =
        typeof response === 'string'
          ? { statusCode: status, message: response }
          : { ...(response as Record<string, unknown>) };
    } else {
      const likeStatus = httpLikeStatus(exception);
      if (likeStatus !== undefined) {
        status = likeStatus;
        const raw = (exception as HttpLikeError).message;
        body = {
          statusCode: status,
          message: typeof raw === 'string' && raw ? raw : 'Erro',
        };
      } else {
        body = {
          statusCode: 500,
          message: 'Erro interno do PACA.',
        };
      }
    }

    if (shouldTagIncident(status)) {
      let id = req.incidentId;
      if (!id) {
        id = newIncidentId();
        req.incidentId = id;
        const err = exception instanceof Error ? exception : undefined;
        this.oplog.error(
          'api',
          `incident=${id} ${(req.method ?? 'GET').toUpperCase()} ${
            (req.url ?? '/').split('?')[0]
          } ${status} :: ${err?.name ?? 'Error'}: ${
            err?.message ?? String(exception)
          }`,
          { stack: err?.stack, exec: describeExecError(exception) },
        );
      }
      body.message = tagMessageWithIncident(body.message, id);
      body.incidentId = id;
    }

    res.status(status).json(body);
  }
}
