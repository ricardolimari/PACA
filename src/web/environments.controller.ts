import {
  Controller,
  Get,
  Post,
  Body,
  Query,
  Param,
  BadRequestException,
  Logger,
} from '@nestjs/common';
import { access, readdir } from 'node:fs/promises';
import { constants } from 'node:fs';
import { ProtheusDiscoveryService } from '../protheus/discovery.service';
import type { SpecialKind } from '../protheus/discovery.service';
import { ProtheusEnvironment } from '../protheus/protheus-environment';
import { ScService } from '../protheus/sc.service';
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
  ) {}

  @Get('scan')
  async scan(@Query('path') path?: string) {
    return this.doScan(path, 'environments.scan');
  }

  @Get('refresh')
  async refresh(@Query('path') path?: string) {
    return this.doScan(path, 'environments.refresh');
  }

  private async doScan(path: string | undefined, action: string) {
    if (!path) {
      throw new BadRequestException(
        'Informe o parÃ¢metro "path" com a pasta bin do Protheus.',
      );
    }

    this.logger.log(`Recebida varredura de: "${path}" (${action})`);

    const diagnostics: Record<string, unknown> = { path };
    let environments: ProtheusEnvironment[] = [];

    // 1) Verifica se o caminho existe
    try {
      await access(path, constants.F_OK);
    } catch {
      const msg = `O caminho "${path}" nÃ£o existe ou nÃ£o Ã© acessÃ­vel por este serviÃ§o.`;
      this.logger.warn(msg);
      this.audit.record({
        actor: 'web-ui',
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

    // 2) Verifica se Ã© um diretÃ³rio e conta .ini em todos os nÃ­veis
    try {
      const entries = await readdir(path);
      diagnostics.entries = entries.length;
      diagnostics.iniFiles = await this.discovery.countIniFiles(path);
    } catch (error) {
      const msg = `NÃ£o foi possÃ­vel listar "${path}": ${String(error)}`;
      this.logger.warn(msg);
      this.audit.record({
        actor: 'web-ui',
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
      actor: 'web-ui',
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
  ) {
    const kind = kindParam as SpecialKind;
    if (!kind || !(kind in SETTING_FOR_KIND)) {
      throw new BadRequestException(
        'Informe "kind" vÃ¡lido: dbaccess, license ou tss.',
      );
    }
    if (!path) {
      throw new BadRequestException('Informe o parÃ¢metro "path".');
    }

    this.logger.log(`Descobrindo ${SPECIAL_LABEL[kind]} em "${path}".`);
    const env = await this.discovery.discoverSpecial(kind, path);
    this.settings.set(SETTING_FOR_KIND[kind], path);
    this.audit.record({
      actor: 'web-ui',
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

  @Post('rpo')
  setRpo(@Body() body: { path?: string }) {
    const path = body.path?.trim() ?? '';
    if (!path) {
      throw new BadRequestException('Informe "path".');
    }
    this.settings.set('rpoPath', path);
    this.audit.record({
      actor: 'web-ui',
      action: 'environments.rpo',
      target: path,
      result: 'success',
      detail: {},
    });
    return { ok: true, path };
  }

  @Post(':serviceName/start')
  async startService(@Param('serviceName') serviceName: string) {
    return this.runServiceAction(serviceName, 'start');
  }

  @Post(':serviceName/stop')
  async stopService(@Param('serviceName') serviceName: string) {
    return this.runServiceAction(serviceName, 'stop');
  }

  @Post(':serviceName/restart')
  async restartService(@Param('serviceName') serviceName: string) {
    return this.runServiceAction(serviceName, 'restart');
  }

  private async runServiceAction(
    serviceName: string,
    action: 'start' | 'stop' | 'restart',
  ) {
    this.logger.log(`AÃ§Ã£o "${action}" no serviÃ§o "${serviceName}".`);
    try {
      const result =
        action === 'start'
          ? await this.sc.start(serviceName)
          : action === 'stop'
            ? await this.sc.stop(serviceName)
            : await this.sc.restart(serviceName);

      const ok = result.found && result.state !== 'UNKNOWN';
      this.audit.record({
        actor: 'web-ui',
        action: `environments.${action}`,
        target: serviceName,
        result: ok ? 'success' : 'failure',
        detail: { state: result.state, found: result.found },
      });
      return {
        ok,
        serviceName,
        action,
        state: result.state,
        found: result.found,
        error: ok
          ? undefined
          : 'ServiÃ§o nÃ£o encontrado ou estado nÃ£o identificado.',
      };
    } catch (error) {
      const msg = `Falha ao executar "${action}" em "${serviceName}": ${String(error)}`;
      this.logger.warn(msg);
      this.audit.record({
        actor: 'web-ui',
        action: `environments.${action}`,
        target: serviceName,
        result: 'failure',
        detail: { reason: msg },
      });
      return { ok: false, serviceName, action, error: msg };
    }
  }

  @Post('scan')
  async scanBody(@Body('path') path: string) {
    if (!path) {
      throw new BadRequestException(
        'Informe o campo "path" com a pasta bin do Protheus.',
      );
    }
    return this.scan(path);
  }
}
