import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { actorFromRequest } from '../auth/current-user';
import {
  UtilsService,
  validateDriveLetter,
  validateWindowsPathInput,
} from '../protheus/utils.service';

/**
 * Utilitários de diagnóstico e performance (artigo TOTVS "Lentidão no
 * Protheus 12"). Leitura (checkup/preview) liberada para viewer; ações que
 * mudam o servidor exigem operator (via requiredPermFor: POST /api/*).
 */
@Controller('api/utils')
export class UtilsController {
  constructor(private readonly utils: UtilsService) {}

  /** Checkup de performance completo (12 verificações, leitura). */
  @Get('checkup')
  async checkup() {
    return this.utils.getCheckup();
  }

  /** Prévia seca da limpeza da pasta system (leitura, sem corpo). */
  @Get('cleanup-preview')
  async cleanupPreview(
    @Query('env') envParam?: string,
    @Query('path') pathParam?: string,
  ) {
    return this.previewBy(envParam, pathParam);
  }

  /** Apaga os arquivos temporários da pasta system (ação destrutiva). */
  @Post('system-cleanup')
  async systemCleanup(
    @Body() body: { environmentId?: string; rootPath?: string },
    @Req() req?: Request,
  ) {
    const rootPath = await this.rootPathFromBody(body);
    return this.utils.runSystemCleanup(rootPath, actorFromRequest(req ?? {}));
  }

  /** Aplica o plano de energia Alto Desempenho do servidor. */
  @Post('power-plan')
  async powerPlan(@Req() req?: Request) {
    return this.utils.setPowerPlan(actorFromRequest(req ?? {}));
  }

  /** Adiciona exclusões de caminho no Windows Defender. */
  @Post('defender-exclusions')
  async defenderExclusions(
    @Body() body: { paths?: string[] },
    @Req() req?: Request,
  ) {
    const raw = body?.paths;
    if (!Array.isArray(raw) || raw.length === 0) {
      throw new BadRequestException(
        'Informe "paths" com ao menos um caminho a excluir.',
      );
    }
    const paths = raw.map((p) => validateWindowsPathInput(p, 'caminho'));
    return this.utils.addDefenderExclusions(
      paths,
      actorFromRequest(req ?? {}),
    );
  }

  /** Desabilita a indexação de arquivo de um volume. */
  @Post('disable-indexing')
  async disableIndexing(
    @Body() body: { drive?: string },
    @Req() req?: Request,
  ) {
    const drive = validateDriveLetter(body?.drive);
    return this.utils.disableVolumeIndexing(
      drive,
      actorFromRequest(req ?? {}),
    );
  }

  /** Resolve o RootPath do preview: path direto OU ambiente por nome de serviço. */
  private async previewBy(envParam?: string, pathParam?: string) {
    const direct = (pathParam ?? '').trim();
    const env = (envParam ?? '').trim();
    if (!direct && !env) {
      throw new BadRequestException(
        'Informe "env" (nome do serviço do ambiente) ou "path" (RootPath do ambiente).',
      );
    }
    const rootPath = direct
      ? validateWindowsPathInput(direct, 'path')
      : await this.utils.resolveCleanupRootPath(env, undefined);
    return this.utils.previewSystemCleanup(rootPath);
  }

  /** Resolve o RootPath do corpo { rootPath } ou { environmentId }. */
  private async rootPathFromBody(body: {
    environmentId?: string;
    rootPath?: string;
  }): Promise<string> {
    const direct = (body?.rootPath ?? '').trim();
    const env = (body?.environmentId ?? '').trim();
    if (!direct && !env) {
      throw new BadRequestException(
        'Informe "rootPath" ou "environmentId" do ambiente.',
      );
    }
    if (direct) return validateWindowsPathInput(direct, 'rootPath');
    return this.utils.resolveCleanupRootPath(env, undefined);
  }
}
