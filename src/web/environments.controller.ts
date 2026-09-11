import {
  Controller,
  Get,
  Post,
  Body,
  Query,
  Param,
  BadRequestException,
  Logger,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { actorFromRequest } from '../auth/current-user';
import { access, readdir } from 'node:fs/promises';
import { constants } from 'node:fs';
import { ProtheusDiscoveryService } from '../protheus/discovery.service';
import type { SpecialKind } from '../protheus/discovery.service';
import { ProtheusEnvironment } from '../protheus/protheus-environment';
import { ScService } from '../protheus/sc.service';
import { EnvironmentCreateService } from '../protheus/environment-create.service';
import { AuditLogService, SettingsRepository } from '../persistence';

const SPECIAL_LABEL: Record<SpecialKind, string> = {
  dbaccess: 'DBAccess',
  license: 'License Server',
  tss: 'TSS',
};

const SETTING_FOR_KIND: Record<SpecialKind, string> = {
  dbaccess: 'lastDbaPath',
  license: 'lastLicensePath',
  tss: 'lastTssPath',
};

@Controller('api/environments')
export class EnvironmentsController {
  private readonly logger = new Logger(EnvironmentsController.name);

  constructor(
    private readonly discovery: ProtheusDiscoveryService,
    private readonly sc: ScService,
    private readonly audit: AuditLogService,
    private readonly settings: SettingsRepository,
    private readonly envCreate: EnvironmentCreateService,
  ) {}

  @Get('scan')
  async scan(@Query('path') path?: string, @Req() req?: Request) {
    return this.doScan(path, 'environments.scan', actorFromRequest(req ?? {}));
  }

  @Get('refresh')
  async refresh(@Query('path') path?: string, @Req() req?: Request) {
    return this.doScan(path, 'environments.refresh', actorFromRequest(req ?? {}));
  }

  private async doScan(path: string | undefined, action: string, actor = 'web-ui') {
    if (!path) {
      throw new BadRequestException(
        'Informe o parâmetro "path" com a pasta bin do Protheus.',
      );
    }

    this.logger.log(`Recebida varredura de: "${path}" (${action})`);

    const diagnostics: Record<string, unknown> = { path };
    let environments: ProtheusEnvironment[] = [];

    // 1) Verifica se o caminho existe
    try {
      await access(path, constants.F_OK);
    } catch {
      const msg = `O caminho "${path}" não existe ou não é acessível por este serviço.`;
      this.logger.warn(msg);
      this.audit.record({
        actor,
        action,
        target: path,
        result: 'failure',
        detail: { reason: msg },
      });
      return {
        environments: [],
        ok: false,
        error: msg,
        diagnostics,
      };
    }

    // 2) Verifica se é um diretório e conta .ini em todos os níveis
    try {
      const entries = await readdir(path);
      diagnostics.entries = entries.length;
      diagnostics.iniFiles = await this.discovery.countIniFiles(path);
    } catch (error) {
      const msg = `Não foi possível listar "${path}": ${String(error)}`;
      this.logger.warn(msg);
      this.audit.record({
        actor,
        action,
        target: path,
        result: 'failure',
        detail: { reason: msg },
      });
      return {
        environments: [],
        ok: false,
        error: msg,
        diagnostics,
      };
    }

    // 3) Varredura de verdade
    environments = await this.discovery.discoverFolder(path);
    this.logger.log(
      `Varredura de "${path}": ${environments.length} ambiente(s).`,
    );

    this.audit.record({
      actor,
      action,
      target: path,
      result: 'success',
      detail: { found: environments.length, ...diagnostics },
    });

    if (action === 'environments.scan') {
      this.settings.set('lastBinPath', path);
    }

    return {
      environments: environments.map((env) => env.toJSON()),
      ok: true,
      path,
      diagnostics,
    };
  }

  @Get('discover')
  async discover(
    @Query('kind') kindParam?: string,
    @Query('path') path?: string,
    @Req() req?: Request,
  ) {
    const kind = kindParam as SpecialKind;
    if (!kind || !(kind in SETTING_FOR_KIND)) {
      throw new BadRequestException(
        'Informe "kind" válido: dbaccess, license ou tss.',
      );
    }
    if (!path) {
      throw new BadRequestException('Informe o parâmetro "path".');
    }

    this.logger.log(`Descobrindo ${SPECIAL_LABEL[kind]} em "${path}".`);
    const env = await this.discovery.discoverSpecial(kind, path);
    this.settings.set(SETTING_FOR_KIND[kind], path);
    this.audit.record({
      actor: actorFromRequest(req ?? {}),
      action: 'environments.discover',
      target: path,
      result: env ? 'success' : 'failure',
      detail: {
        kind,
        found: Boolean(env),
        service: env?.serviceName,
      },
    });
    return {
      ok: true,
      kind,
      path,
      environments: env ? [env.toJSON()] : [],
    };
  }

  @Get('rpo')
  rpo() {
    return { ok: true, path: this.settings.get('rpoPath') ?? '' };
  }

  /**
   * Seções candidatas a base de um novo ambiente: toda seção com
   * SourcePath próprio do `.ini` informado.
   */
  @Get('sections')
  async sections(@Query('iniPath') iniPath?: string) {
    if (!iniPath?.trim()) {
      throw new BadRequestException('Informe o parâmetro "iniPath".');
    }
    const result = await this.envCreate.listSections(iniPath.trim());
    return { ok: true, ...result };
  }

  /**
   * Cria um ambiente duplicando a seção `[baseSection]` do `.ini` como
   * `[newName]` (SourcePath próprio + RpoCustom junto) e reinicia o
   * serviço dono para valer.
   */
  @Post('create')
  async create(
    @Body() body: { iniPath?: string; baseSection?: string; newName?: string },
    @Req() req?: Request,
  ) {
    if (!body.iniPath?.trim() || !body.baseSection?.trim()) {
      throw new BadRequestException(
        'Informe "iniPath", "baseSection" e "newName".',
      );
    }
    return this.envCreate.create(
      {
        iniPath: body.iniPath.trim(),
        baseSection: body.baseSection.trim(),
        newName: body.newName ?? '',
      },
      actorFromRequest(req ?? {}),
    );
  }

  @Post('rpo')
  setRpo(@Body() body: { path?: string }, @Req() req?: Request) {
    const path = body.path?.trim() ?? '';
    if (!path) {
      throw new BadRequestException('Informe "path".');
    }
    this.settings.set('rpoPath', path);
    this.audit.record({
      actor: actorFromRequest(req ?? {}),
      action: 'environments.rpo',
      target: path,
      result: 'success',
      detail: {},
    });
    return { ok: true, path };
  }

  @Post(':serviceName/start')
  async startService(
    @Param('serviceName') serviceName: string,
    @Req() req?: Request,
  ) {
    return this.runServiceAction(
      serviceName,
      'start',
      actorFromRequest(req ?? {}),
    );
  }

  @Post(':serviceName/stop')
  async stopService(
    @Param('serviceName') serviceName: string,
    @Req() req?: Request,
  ) {
    return this.runServiceAction(
      serviceName,
      'stop',
      actorFromRequest(req ?? {}),
    );
  }

  @Post(':serviceName/restart')
  async restartService(
    @Param('serviceName') serviceName: string,
    @Req() req?: Request,
  ) {
    return this.runServiceAction(
      serviceName,
      'restart',
      actorFromRequest(req ?? {}),
    );
  }

  private async runServiceAction(
    serviceName: string,
    action: 'start' | 'stop' | 'restart',
    actor = 'web-ui',
  ) {
    this.logger.log(`Ação "${action}" no serviço "${serviceName}".`);
    try {
      const result =
        action === 'start'
          ? await this.sc.start(serviceName)
          : action === 'stop'
            ? await this.sc.stop(serviceName)
            : await this.sc.restart(serviceName);

      // Sucesso SÓ quando o estado final é o desejado: start/restart exigem
      // RUNNING, stop exige STOPPED. Qualquer outro estado final (ex.: start
      // que termina STOPPED) é falha com motivo explícito — nunca ok.
      const desired = action === 'stop' ? 'STOPPED' : 'RUNNING';
      const timeoutLabel = action === 'restart' ? '90s' : '45s';
      const ok = result.found && result.state === desired;
      const reason = !result.found
        ? `Serviço "${serviceName}" não encontrado.`
        : result.state === desired
          ? undefined
          : `Ação "${action}" em "${serviceName}" não atingiu o estado desejado (${desired}) em ${timeoutLabel} — estado final: ${result.state}.`;
      this.audit.record({
        actor,
        action: `environments.${action}`,
        target: serviceName,
        result: ok ? 'success' : 'failure',
        detail: {
          state: result.state,
          found: result.found,
          desired,
          ...(reason ? { reason } : {}),
        },
      });
      return {
        ok,
        serviceName,
        action,
        state: result.state,
        found: result.found,
        error: ok ? undefined : reason,
      };
    } catch (error) {
      const msg = `Falha ao executar "${action}" em "${serviceName}": ${String(error)}`;
      this.logger.warn(msg);
      this.audit.record({
        actor,
        action: `environments.${action}`,
        target: serviceName,
        result: 'failure',
        detail: { reason: msg },
      });
      return { ok: false, serviceName, action, error: msg };
    }
  }

  @Post('scan')
  async scanBody(@Body('path') path: string, @Req() req?: Request) {
    if (!path) {
      throw new BadRequestException(
        'Informe o campo "path" com a pasta bin do Protheus.',
      );
    }
    return this.doScan(path, 'environments.scan', actorFromRequest(req ?? {}));
  }
}
