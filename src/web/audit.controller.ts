import {
  BadRequestException,
  Controller,
  Get,
  Query,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import {
  AUDIT_EXPORT_MAX_LIMIT,
  AuditLogService,
  auditRowsToCsv,
  clampAuditLimit,
  clampAuditOffset,
} from '../persistence/audit-log.service';

/**
 * Auditoria com filtros + paginação + exportação CSV.
 *
 * - GET /api/audit?action=&actor=&result=&since=&until=&q=&limit=&offset=
 *   → sem nenhum query param mantém o formato legado (array direto);
 *   com params retorna `{ rows, total, limit, offset }` (limit default 100,
 *   máx. 1000).
 * - GET /api/audit/export?format=csv + mesmos filtros → CSV (`;`,
 *   com cabeçalho, download, máx. 5000 linhas).
 *
 * Registros com actor interno 'web-ui' (ações automatizadas do próprio
 * sistema, sem usuário real por trás) NÃO aparecem nesta API — nem na
 * lista, nem no export: são para suporte/diagnóstico apenas, e o zip de
 * diagnóstico lê o serviço diretamente, sem este filtro.
 *
 * Permissão pelo mapa central (src/auth/roles.ts): GET basta autenticação
 * (viewer consulta e exporta — é leitura).
 */
/** Actor interno escondido da UI de auditoria (fica só no diagnóstico). */
export const AUDIT_HIDDEN_ACTOR = 'web-ui';

@Controller('api/audit')
export class AuditController {
  constructor(private readonly audit: AuditLogService) {}

  @Get()
  list(
    @Query('action') action?: string,
    @Query('actor') actor?: string,
    @Query('result') result?: string,
    @Query('since') since?: string,
    @Query('until') until?: string,
    @Query('q') q?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    const hasParams =
      action !== undefined ||
      actor !== undefined ||
      result !== undefined ||
      since !== undefined ||
      until !== undefined ||
      q !== undefined ||
      limit !== undefined ||
      offset !== undefined;
    // Compat: chamada sem params continua devolvendo o array direto.
    if (!hasParams) {
      return this.audit.listFiltered({
        limit: 100,
        excludeActor: AUDIT_HIDDEN_ACTOR,
      }).rows;
    }
    validateAuditBounds(since, until);
    return this.audit.listFiltered({
      action,
      actor,
      result,
      since,
      until,
      q,
      limit: clampAuditLimit(limit),
      offset: clampAuditOffset(offset),
      excludeActor: AUDIT_HIDDEN_ACTOR,
    });
  }

  @Get('export')
  exportCsv(
    @Query('format') format: string | undefined,
    @Query('action') action?: string,
    @Query('actor') actor?: string,
    @Query('result') result?: string,
    @Query('since') since?: string,
    @Query('until') until?: string,
    @Query('q') q?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Res() res?: Response,
  ) {
    if (format !== 'csv') {
      throw new BadRequestException('Formato inválido. Use "?format=csv".');
    }
    validateAuditBounds(since, until);
    const page = this.audit.listFiltered({
      action,
      actor,
      result,
      since,
      until,
      q,
      limit: clampAuditLimit(
        limit,
        AUDIT_EXPORT_MAX_LIMIT,
        AUDIT_EXPORT_MAX_LIMIT,
      ),
      offset: clampAuditOffset(offset),
      excludeActor: AUDIT_HIDDEN_ACTOR,
    });
    const csv = auditRowsToCsv(page.rows);
    res?.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res?.setHeader(
      'Content-Disposition',
      'attachment; filename="auditoria.csv"',
    );
    res?.send(csv);
  }
}

function validateAuditBounds(since?: string, until?: string): void {
  for (const [name, value] of [
    ['since', since],
    ['until', until],
  ] as const) {
    if (
      value !== undefined &&
      value.trim() !== '' &&
      Number.isNaN(Date.parse(value.trim()))
    ) {
      throw new BadRequestException(`Data inválida em "${name}".`);
    }
  }
}
