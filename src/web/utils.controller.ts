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

  /** Histórico de latência TCP dos últimos N minutos (viewer). */
  @Get('latency/history')
  latencyHistory(@Query('minutes') minutes?: string) {
    return this.utils.getLatencyHistory(this.parseMinutes(minutes));
  }

  /** Histórico de memória dos serviços dos últimos N minutos (viewer). */
  @Get('memory/history')
  memoryHistory(@Query('minutes') minutes?: string) {
    return this.utils.getMemoryHistory(this.parseMinutes(minutes));
  }

  /** Dispara uma amostra imediata de latência + memória (operator). */
  @Post('sample-now')
  async sampleNow() {
    return this.utils.sampleNow();
  }

  /** Período do histórico: default 60 min, limitado a [1, 1440]. */
  private parseMinutes(raw?: string): number {
    if (raw === undefined || raw === '') return 60;
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) {
      throw new BadRequestException(
        'Informe "minutes" como um número positivo (ex.: 60).',
      );
    }
    return Math.min(24 * 60, Math.floor(n));
  }

  /** Estado dos toggles de diagnóstico .ini por appserver (leitura). */
  @Get('ini-toggles')
  async iniToggles() {
    return this.utils.getIniToggles();
  }

  /** Modo diagnóstico IXBLOG=NORUN numa seção de ambiente (operator). */
  @Post('ini-toggles/ixblog')
  async setIxblog(
    @Body() body: { serviceName?: string; environmentName?: string; enable?: boolean },
    @Req() req?: Request,
  ) {
    const serviceName = this.requiredString(body?.serviceName, 'serviceName');
    const environmentName = this.requiredString(
      body?.environmentName,
      'environmentName',
    );
    const enable = this.requiredBoolean(body?.enable);
    return this.utils.setIxblog(
      serviceName,
      environmentName,
      enable,
      actorFromRequest(req ?? {}),
    );
  }

  /** Monitor de memória DebugThreadUsedMemory na [General] (operator). */
  @Post('ini-toggles/debug-memory')
  async setDebugMemory(
    @Body() body: { serviceName?: string; enable?: boolean },
    @Req() req?: Request,
  ) {
    const serviceName = this.requiredString(body?.serviceName, 'serviceName');
    const enable = this.requiredBoolean(body?.enable);
    return this.utils.setDebugThreadUsedMemory(
      serviceName,
      enable,
      actorFromRequest(req ?? {}),
    );
  }

  /** Seção [NetTest] / SCPing (operator). */
  @Post('ini-toggles/nettest')
  async setNetTest(
    @Body() body: { serviceName?: string; enable?: boolean },
    @Req() req?: Request,
  ) {
    const serviceName = this.requiredString(body?.serviceName, 'serviceName');
    const enable = this.requiredBoolean(body?.enable);
    return this.utils.setNetTest(
      serviceName,
      enable,
      actorFromRequest(req ?? {}),
    );
  }

  /** Valida string obrigatória do corpo (400 PT-BR). */
  private requiredString(value: unknown, field: string): string {
    if (typeof value !== 'string' || !value.trim()) {
      throw new BadRequestException(`Informe "${field}" com um valor válido.`);
    }
    return value.trim();
  }

  /** Valida boolean obrigatório do corpo (400 PT-BR). */
  private requiredBoolean(value: unknown): boolean {
    if (typeof value !== 'boolean') {
      throw new BadRequestException('Informe "enable" como true ou false.');
    }
    return value;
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
