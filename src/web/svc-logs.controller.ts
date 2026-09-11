import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Logger,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { createReadStream, statSync } from 'node:fs';
import { basename } from 'node:path';
import { actorFromRequest } from '../auth/current-user';
import { SvcLogsService } from '../protheus/svc-logs.service';

/**
 * Logs de serviço + limpeza (logs e TSK).
 *
 * - GET /api/svc-logs?service= → pasta resolvida via sc qc + lista
 *   (*.LOG, console.log) com tamanho/data.
 * - GET /api/svc-logs/view?service=&file=&lines= → últimas N linhas.
 * - GET /api/svc-logs/download?service=&file= → streaming do arquivo,
 *   confinado à pasta do serviço (400 fora dela).
 * - POST /api/svc-logs/cleanup {service, alvos, dryRun} → com
 *   `dryRun:true` retorna a prévia seca ({arquivos, bytes}) sem apagar;
 *   sem dryRun apaga só os alvos com auditoria (actor).
 *
 * Permissão pelo mapa central (src/auth/roles.ts): GET basta autenticação
 * (viewer consulta), POST exige operador (mutação sob /api).
 */
@Controller('api/svc-logs')
export class SvcLogsController {
  private readonly logger = new Logger(SvcLogsController.name);

  constructor(private readonly svcLogs: SvcLogsService) {}

  @Get()
  async list(@Query('service') service?: string) {
    if (!service?.trim()) {
      throw new BadRequestException('Informe "service".');
    }
    const { folder, files } = await this.svcLogs.list(service.trim());
    return { ok: true, service: service.trim(), folder, files };
  }

  @Get('view')
  async view(
    @Query('service') service?: string,
    @Query('file') file?: string,
    @Query('lines') lines?: string,
  ) {
    if (!service?.trim()) {
      throw new BadRequestException('Informe "service".');
    }
    if (!file?.trim()) {
      throw new BadRequestException('Informe "file".');
    }
    const parsed = lines !== undefined ? Number(lines) : 200;
    const tail = await this.svcLogs.tail(
      service.trim(),
      file.trim(),
      Number.isFinite(parsed) ? parsed : 200,
    );
    return { ok: true, service: service.trim(), ...tail };
  }

  @Get('download')
  async download(
    @Query('service') service?: string,
    @Query('file') file?: string,
    @Res() res?: Response,
  ) {
    if (!service?.trim()) {
      throw new BadRequestException('Informe "service".');
    }
    if (!file?.trim()) {
      throw new BadRequestException('Informe "file".');
    }
    const abs = await this.svcLogs.resolveFile(service.trim(), file.trim());
    const name = basename(abs);
    let size = 0;
    try {
      size = statSync(abs).size;
    } catch {
      size = 0;
    }
    this.logger.log(
      `Download de log: serviço="${service.trim()}" arquivo="${name}" (${size} bytes).`,
    );
    res?.setHeader('Content-Type', 'application/octet-stream');
    res?.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    if (size > 0) {
      res?.setHeader('Content-Length', String(size));
    }
    createReadStream(abs).pipe(res as unknown as NodeJS.WritableStream);
  }

  @Post('cleanup')
  async cleanup(
    @Body() body: { service?: string; alvos?: unknown; dryRun?: boolean },
    @Req() req?: Request,
  ) {
    const service = body.service?.trim();
    if (!service) {
      throw new BadRequestException('Informe "service".');
    }
    const targets = this.svcLogs.validateTargets(body.alvos);
    if (body.dryRun === true) {
      const preview = await this.svcLogs.preview(service, targets);
      return {
        ok: true,
        service,
        targets,
        dryRun: true,
        arquivos: preview.files,
        bytes: preview.bytes,
        count: preview.count,
        folder: preview.folder,
      };
    }
    this.logger.log(
      `Limpeza de logs solicitada: serviço="${service}" alvos="${targets.join(',')}".`,
    );
    const result = await this.svcLogs.cleanup(
      service,
      targets,
      actorFromRequest(req ?? {}),
    );
    return {
      ok: true,
      service,
      targets,
      dryRun: false,
      removed: result.removed,
      count: result.count,
      bytes: result.bytes,
      folder: result.folder,
    };
  }
}
