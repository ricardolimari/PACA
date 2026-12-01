import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { actorFromRequest } from '../auth/current-user';
import {
  UtilsService,
  type DbCreds,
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

  /** Checkup de performance completo (10 verificações, leitura). */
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

  /** Andamento/último resultado da limpeza — retomada após F5. */
  @Get('cleanup-status')
  // eslint-disable-next-line @typescript-eslint/require-await
  async cleanupStatus() {
    const s = this.utils.getCleanupStatus();
    return { ok: true, ...s };
  }

  /** Prévia seca dos TSK de atualização nas pastas bin (leitura). */
  @Get('tsk-preview')
  async tskPreview() {
    return this.utils.previewTskCleanup();
  }

  /** Apaga mpupd.tsk/mpupddistri.tsk das pastas bin (ação destrutiva). */
  @Post('tsk-cleanup')
  async tskCleanup(@Req() req?: Request) {
    return this.utils.runTskCleanup(actorFromRequest(req ?? {}));
  }

  /** Consulta Parâmetros (SX6) — engine e banco da origem de Configurações. */
  @Get('sx6')
  async sx6(@Query('variable') variable?: string) {
    return this.utils.querySx6(variable ?? '');
  }

  /** Aplica o plano de energia Alto Desempenho do servidor. */
  @Post('power-plan')
  @HttpCode(200)
  async powerPlan(@Req() req?: Request) {
    return this.utils.setPowerPlan(actorFromRequest(req ?? {}));
  }

  /** Desabilita a indexação de arquivo de um volume. */
  @Post('disable-indexing')
  @HttpCode(200)
  async disableIndexing(
    @Body() body: { drive?: string },
    @Req() req?: Request,
  ) {
    const drive = validateDriveLetter(body?.drive);
    return this.utils.disableVolumeIndexing(drive, actorFromRequest(req ?? {}));
  }

  /** Histórico de memória dos serviços dos últimos N minutos (viewer). */
  @Get('memory/history')
  memoryHistory(@Query('minutes') minutes?: string) {
    return this.utils.getMemoryHistory(this.parseMinutes(minutes));
  }

  // ------------------------------------------------ banco de dados (Fase 4)

  /**
   * Status do banco do Protheus: SGBD detectado pelo ini + consultas
   * somente-leitura (viewer). user/password opcionais na query — write-only,
   * nunca persistidos (mesmo formato do pgclone para credenciais em GET).
   */
  @Get('db/status')
  async dbStatus(
    @Query('user') user?: string,
    @Query('password') password?: string,
  ) {
    const creds: DbCreds = {};
    if (typeof user === 'string' && user.trim()) creds.user = user.trim();
    if (typeof password === 'string' && password) creds.password = password;
    return this.utils.getDbStatus(creds);
  }

  /**
   * SQL Server: `EXEC sp_updatestats` (+ opcional AUTO_UPDATE_STATISTICS/
   * AUTO_CREATE_STATISTICS ON). user/password opcionais (vazio = Windows auth).
   */
  @Post('db/mssql-stats')
  async mssqlStats(
    @Body()
    body: {
      database?: string;
      user?: string;
      password?: string;
      setAuto?: boolean;
    },
    @Req() req?: Request,
  ) {
    this.dbNameShape(body, 'database');
    return this.utils.runMssqlStats(
      { ...body, setAuto: body?.setAuto === true },
      actorFromRequest(req ?? {}),
    );
  }

  /** SQL Server: REBUILD dos índices acima de 30% (fallback REORGANIZE). */
  @Post('db/mssql-reindex')
  async mssqlReindex(
    @Body() body: { database?: string; user?: string; password?: string },
    @Req() req?: Request,
  ) {
    this.dbNameShape(body, 'database');
    return this.utils.runMssqlReindex(body ?? {}, actorFromRequest(req ?? {}));
  }

  /** Oracle: dbms_stats (gather_dictionary_stats + gather_schema_stats). */
  @Post('db/oracle-analyze')
  async oracleAnalyze(
    @Body()
    body: { schema?: string; user?: string; password?: string; tns?: string },
    @Req() req?: Request,
  ) {
    this.dbNameShape(body, 'schema');
    return this.utils.runOracleAnalyze(body ?? {}, actorFromRequest(req ?? {}));
  }

  /** PostgreSQL: `VACUUM (ANALYZE)` (+ opcional `REINDEX DATABASE`). */
  @Post('db/pg-vacuum')
  async pgVacuum(
    @Body()
    body: {
      database?: string;
      user?: string;
      password?: string;
      reindex?: boolean;
    },
    @Req() req?: Request,
  ) {
    this.dbNameShape(body, 'database');
    return this.utils.runPgVacuum(
      { ...body, reindex: body?.reindex === true },
      actorFromRequest(req ?? {}),
    );
  }

  /**
   * Shape do corpo de ação de banco: o campo de nome (database/schema) é uma
   * string não-vazia. A validação de IDENTIFICADOR (injeção) fica no service —
   * password é write-only e passa sem tocar (obrigatoriedade é do service,
   * que conhece o SGBD).
   */
  private dbNameShape(
    body: Record<string, unknown> | null | undefined,
    field: 'database' | 'schema',
  ): void {
    const value = body?.[field];
    if (typeof value !== 'string' || !value.trim()) {
      throw new BadRequestException(`Informe "${field}" com um valor válido.`);
    }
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

  /** Achados de lentidão nos appserver.ini (leitura, viewer). */
  @Get('ini-perf-findings')
  async iniPerfFindings() {
    return this.utils.getIniPerfFindings();
  }

  /** Situação de `[TDS] AllowApplyPatch` no appserver.ini do compila (leitura). */
  @Get('tds-key')
  async tdsKeyStatus(@Query('serviceName') serviceName?: string) {
    return this.utils.tdsApplyPatchStatus(
      this.requiredString(serviceName, 'serviceName'),
    );
  }

  /** Acrescenta `[TDS] AllowApplyPatch=*` ao appserver.ini do compila. */
  @Post('tds-key')
  async enableTdsKey(
    @Body() body: { serviceName?: string },
    @Req() req?: Request,
  ) {
    return this.utils.enableTdsApplyPatch(
      this.requiredString(body?.serviceName, 'serviceName'),
      actorFromRequest(req ?? {}),
    );
  }

  /** Aplica a correção de um achado de lentidão no .ini (operator). */
  @Post('ini-perf-fix')
  async fixIniPerf(
    @Body()
    body: {
      serviceName?: string;
      section?: string;
      key?: string;
      valueToSet?: string | null;
    },
    @Req() req?: Request,
  ) {
    const serviceName = this.requiredString(body?.serviceName, 'serviceName');
    const section = this.requiredString(body?.section, 'section');
    const key = this.requiredString(body?.key, 'key');
    const valueToSet = this.requiredValueToSet(body?.valueToSet);
    return this.utils.fixIniPerfFinding(
      serviceName,
      section,
      key,
      valueToSet,
      actorFromRequest(req ?? {}),
    );
  }

  /** Valida valueToSet do corpo: texto ou null (remover a chave). */
  private requiredValueToSet(value: unknown): string | null {
    if (value === null || value === undefined) return null;
    if (typeof value !== 'string') {
      throw new BadRequestException(
        'Informe "valueToSet" como texto ou null (remover a chave).',
      );
    }
    return value;
  }

  /** Valida string obrigatória do corpo (400 PT-BR). */
  private requiredString(value: unknown, field: string): string {
    if (typeof value !== 'string' || !value.trim()) {
      throw new BadRequestException(`Informe "${field}" com um valor válido.`);
    }
    return value.trim();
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
