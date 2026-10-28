import { Controller, Get, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { actorFromRequest } from '../auth/current-user';
import { AuditLogService } from '../persistence/audit-log.service';
import { SupportBundleService } from './support-bundle.service';

/**
 * Suporte remoto sem acesso ao servidor do cliente.
 *
 * - GET /api/support/bundle → `.zip` com logs, auditoria, ambiente e `.ini`
 *   (segredos redigidos). Só admin (`config.manage`, ver `roles.ts`): o
 *   pacote revela nomes de servidor, caminhos e a estrutura dos `.ini`.
 */
@Controller('api/support')
export class SupportController {
  constructor(
    private readonly bundle: SupportBundleService,
    private readonly audit: AuditLogService,
  ) {}

  @Get('bundle')
  async download(@Req() req: Request, @Res() res: Response): Promise<void> {
    const actor = actorFromRequest(req);
    const { filename, buffer } = await this.bundle.build(actor);
    this.audit.record({
      actor,
      action: 'support.bundle',
      target: filename,
      result: 'success',
      detail: { bytes: buffer.length },
    });
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Length', String(buffer.length));
    res.send(buffer);
  }
}
