import {
  Body,
  Controller,
  Get,
  Logger,
  Post,
  Query,
  BadRequestException,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { actorFromRequest } from '../auth/current-user';
import { PatchService } from '../protheus/patch.service';
import { BinaryUpdateService } from '../protheus/binary-update.service';
import { isProtectedBinaryFile } from '../protheus/binaries.service';
import { RpoDeployService } from '../protheus/rpo-deploy.service';
import { AuditLogService } from '../persistence';

@Controller('api/patch')
export class PatchController {
  private readonly logger = new Logger(PatchController.name);

  constructor(
    private readonly patch: PatchService,
    private readonly binaries: BinaryUpdateService,
    private readonly audit: AuditLogService,
    private readonly rpo: RpoDeployService,
  ) {}

  @Get('inspect')
  async inspect(
    @Query('patchPath') patchPath?: string,
    @Query('targetPath') targetPath?: string,
  ) {
    if (!patchPath) {
      throw new BadRequestException('Informe "patchPath".');
    }
    return this.patch.inspect(patchPath, targetPath);
  }

  @Get('backups')
  async backups() {
    return this.patch.listBackups();
  }

  @Get('versions')
  async versions(@Query('referenceDir') referenceDir?: string) {
    return this.binaries.getVersions(referenceDir);
  }

  @Get('status')
  status() {
    const s = this.patch.getPatchStatus();
    return { ok: true, ...s };
  }

  @Get('log')
  patchLog() {
    return this.patch.getPatchLog();
  }

  @Get('last-result')
  lastResult(@Query('target') target?: string) {
    if (!target?.trim()) {
      throw new BadRequestException('Informe "target".');
    }
    const last = this.patch.getLastPatchResult(target.trim());
    if (!last) {
      return { ok: true, target: target.trim(), last: null };
    }
    return { ok: true, target: target.trim(), last };
  }

  @Post('apply-role')
  async applyRole(
    @Body() body: { patchDir?: string; targetDir?: string },
    @Req() req?: Request,
  ) {
    const patchDir = body.patchDir?.trim();
    const targetDir = body.targetDir?.trim();
    if (!patchDir || !targetDir) {
      throw new BadRequestException('Informe "patchDir" e "targetDir".');
    }
    if (this.rpo.isAnyBusy()) {
      return {
        ok: false,
        error:
          'Já existe uma aplicação em andamento. Aguarde ela terminar (incluindo o reinício dos appservers) antes de aplicar outra.',
        busyEnvironments: this.rpo.getBusyEnvironments(),
      };
    }

    this.logger.log(`Aplicando referência "${patchDir}" em "${targetDir}".`);
    const result = await this.binaries.applyRole(patchDir, targetDir);

    this.audit.record({
      actor: actorFromRequest(req ?? {}),
      action: 'Atualização de binários',
      target: targetDir,
      result: result.ok ? 'success' : 'failure',
      detail: {
        patchPath: patchDir,
        backupPath: result.backupPath,
        copied: result.copied?.length ?? 0,
        replaced: result.replaced?.length ?? 0,
        failed: result.failed,
      },
    });

    return result;
  }

  @Post('restore')
  async restore(
    @Body() body: { backupPath?: string; targetPath?: string },
    @Req() req?: Request,
  ) {
    const backupPath = body.backupPath?.trim();
    if (!backupPath) {
      throw new BadRequestException('Informe "backupPath".');
    }

    this.logger.log(`Restaurando backup "${backupPath}".`);
    // Proteção do cliente: o rollback de binários NUNCA toca nos .ini de
    // configuração (appserver.ini/dbaccess.ini) nem em certificados
    // (.pem/.crt), mesmo que existam no backup.
    const result = await this.patch.restore(backupPath, body.targetPath, {
      skip: (rel) =>
        isProtectedBinaryFile('appserver', rel) ||
        isProtectedBinaryFile('dbaccess', rel),
    });

    this.audit.record({
      actor: actorFromRequest(req ?? {}),
      action: 'Restauração de backup de binários',
      target: result.targetPath ?? backupPath,
      result: result.ok ? 'success' : 'failure',
      detail: {
        backupPath,
        restored: result.restored?.length ?? 0,
        removed: result.removed?.length ?? 0,
        failed: result.failed,
      },
    });

    return result;
  }

  @Post('apply')
  async apply(
    @Body() body: { patchPath?: string; targetPath?: string },
    @Req() req?: Request,
  ) {
    const patchPath = body.patchPath?.trim();
    const targetPath = body.targetPath?.trim();
    if (!patchPath || !targetPath) {
      throw new BadRequestException('Informe "patchPath" e "targetPath".');
    }
    if (this.rpo.isAnyBusy()) {
      return {
        ok: false,
        error:
          'Já existe uma aplicação em andamento. Aguarde ela terminar (incluindo o reinício dos appservers) antes de aplicar outra.',
        busyEnvironments: this.rpo.getBusyEnvironments(),
      };
    }

    this.logger.log(`Aplicando patch "${patchPath}" em "${targetPath}".`);
    const result = await this.patch.apply(patchPath, targetPath);

    this.audit.record({
      actor: actorFromRequest(req ?? {}),
      action: 'Atualização de binários',
      target: targetPath,
      result: result.ok ? 'success' : 'failure',
      detail: {
        patchPath,
        backupPath: result.backupPath,
        copied: result.copied?.length ?? 0,
        replaced: result.replaced?.length ?? 0,
        failed: result.failed,
      },
    });

    return result;
  }
}
