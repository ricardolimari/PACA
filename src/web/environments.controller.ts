import {
  Controller,
  Get,
  Post,
  Body,
  Query,
  Headers,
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
import { ScService, describeScFailure } from '../protheus/sc.service';
import { stuckDecisions } from '../protheus/stuck-decisions';
import { ActivityService } from '../protheus/activity.service';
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

@Controller('api/services')
export class EnvironmentsController {
  private readonly logger = new Logger(EnvironmentsController.name);
  // Bulk em curso + último resultado — alimenta GET bulk/status|last-result
  // para retomada após F5 (a matriz por serviço se perderia com o reload).
  private bulkBusy: { action: string; total: number; done: number } | null =
    null;
  private lastBulkResult: {
    action: string;
    ok: boolean;
    results: Array<{
      service: string;
      ok: boolean;
      state: string;
      found: boolean;
      reason?: string;
    }>;
    at: string;
  } | null = null;

  constructor(
    private readonly discovery: ProtheusDiscoveryService,
    private readonly sc: ScService,
    private readonly audit: AuditLogService,
    private readonly settings: SettingsRepository,
    private readonly envCreate: EnvironmentCreateService,
    private readonly activity?: ActivityService,
  ) {}

  private track<T>(
    label: string,
    fn: () => Promise<T>,
    env?: string,
  ): Promise<T> {
    return this.activity
      ? this.activity.track('service', label, fn, env)
      : fn();
  }

  @Get('scan')
  async scan(
    @Query('path') path?: string,
    @Headers('x-paca-env') envHeader?: string,
  ) {
    return this.doScan(path, 'services.scan', envHeader);
  }

  @Get('refresh')
  async refresh(
    @Query('path') path?: string,
    @Headers('x-paca-env') envHeader?: string,
  ) {
    return this.doScan(path, 'services.refresh', envHeader);
  }

  private async doScan(
    path: string | undefined,
    action: string,
    envHeader?: string,
  ) {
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
      return {
        environments: [],
        ok: false,
        error: msg,
        diagnostics,
      };
    }

    // 2) Verifica se é um diretório e conta .ini em todos os níveis
    let iniFiles: string[] = [];
    try {
      const entries = await readdir(path);
      diagnostics.entries = entries.length;
      iniFiles = await this.discovery.listIniFiles(path);
      diagnostics.iniFiles = iniFiles.length;
    } catch (error) {
      const msg = `Não foi possível listar "${path}": ${String(error)}`;
      this.logger.warn(msg);
      return {
        environments: [],
        ok: false,
        error: msg,
        diagnostics,
      };
    }

    // 3) Varredura de verdade (reaproveita a lista já varrida — sem segundo
    // walk da árvore inteira, que dobrava o custo de toda varredura)
    environments = await this.discovery.discoverFolder(path, iniFiles);
    this.logger.log(
      `Varredura de "${path}": ${environments.length} ambiente(s).`,
    );

    if (action === 'services.scan') {
      // Pasta bin da etiqueta ativa (Produção também mantém a chave global).
      this.settings.writeEnvField(
        this.settings.envFromHeader(envHeader),
        'binPath',
        path,
      );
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
    @Headers('x-paca-env') envHeader?: string,
  ) {
    const envKey = this.settings.envFromHeader(envHeader);
    const kind = kindParam as SpecialKind;
    if (!kind || !(kind in SETTING_FOR_KIND)) {
      throw new BadRequestException(
        'Informe "kind" válido: dbaccess, license ou tss.',
      );
    }

    // DBAccess e TSS suportam múltiplos paths (master + slaves; mais de
    // um TSS por cliente). Lista sem path = a salva (com fallback legado).
    if (kind === 'dbaccess' || kind === 'tss') {
      const paths = path
        ? [path]
        : kind === 'dbaccess'
          ? this.settings.resolveEnv(envKey, 'dbaPaths')
          : this.settings.resolveEnv(envKey, 'tssPaths');
      if (!paths.length) {
        throw new BadRequestException(
          `Nenhum path de ${kind === 'dbaccess' ? 'DBAccess' : 'TSS'} configurado.`,
        );
      }
      const allEnvs: ProtheusEnvironment[] = [];
      for (const p of paths) {
        this.logger.log(`Descobrindo ${SPECIAL_LABEL[kind]} em "${p}".`);
        const env = await this.discovery.discoverSpecial(kind, p);
        if (env) allEnvs.push(env);
      }
      // Salva o array atualizado (inclui o path passado se novo)
      const uniquePaths = [...new Set([...paths, ...(path ? [path] : [])])];
      // Grava na etiqueta ativa; na Produção mantém também as chaves globais
      // (`lastDbaPath(s)`/`lastTssPath(s)`) que consumidores antigos ainda leem.
      this.settings.writeEnvField(
        envKey,
        kind === 'dbaccess' ? 'dbaPaths' : 'tssPaths',
        uniquePaths,
      );
      return {
        ok: true,
        kind,
        path: uniquePaths.join('; '),
        environments: allEnvs.map((e) => e.toJSON()),
      };
    }

    // license: comportamento original (single path)
    if (!path) {
      throw new BadRequestException('Informe o parâmetro "path".');
    }
    this.logger.log(`Descobrindo ${SPECIAL_LABEL[kind]} em "${path}".`);
    const env = await this.discovery.discoverSpecial(kind, path);
    this.settings.writeEnvField(envKey, 'licensePath', path);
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
      action: 'Definição da pasta RPO',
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

  /**
   * Encerra à força o processo de um serviço que o Windows não conseguiu parar (ficou em "Parando…"). Só o
   * usuário aciona isto, depois de confirmar o alerta; `thenStart` religa o serviço em seguida (caso "Reiniciar").
   */
  @Post(':serviceName/force-kill')
  async forceKillService(
    @Param('serviceName') serviceName: string,
    @Body() body: { thenStart?: boolean } = {},
    @Req() req?: Request,
  ) {
    const actor = actorFromRequest(req ?? {});
    const proc = await this.sc.getServiceProcess(serviceName);
    const pid = proc?.pid ?? 0;
    try {
      const stopped = await this.sc.forceKill(serviceName);
      let state = stopped.state;
      let started = false;
      if (stopped.state === 'STOPPED' && body?.thenStart === true) {
        const up = await this.sc.start(serviceName);
        state = up.state;
        started = up.state === 'RUNNING';
      }
      this.audit.record({
        actor,
        action: 'Encerramento forçado de serviço',
        target: serviceName,
        result: stopped.state === 'STOPPED' ? 'success' : 'failure',
        detail: {
          pid,
          origin: 'usuário',
          reason: 'O Windows não conseguiu parar o serviço.',
          state,
          ...(body?.thenStart === true ? { restarted: started } : {}),
        },
      });
      return {
        ok: stopped.state === 'STOPPED',
        serviceName,
        pid,
        state,
        started,
        error:
          stopped.state === 'STOPPED'
            ? undefined
            : `O processo ${pid} foi encerrado, mas o serviço "${serviceName}" ainda aparece como ${stopped.state}.`,
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.audit.record({
        actor,
        action: 'Encerramento forçado de serviço',
        target: serviceName,
        result: 'failure',
        detail: { pid, origin: 'usuário', reason: msg },
      });
      return { ok: false, serviceName, pid, error: msg };
    }
  }

  /**
   * Resposta do usuário ao alerta de serviço travado DURANTE um deploy/rollback/reinício em andamento
   * (a operação espera a decisão; sem resposta em 5 min ela falha como antes).
   */
  @Post(':serviceName/force-kill-decision')
  forceKillDecision(
    @Param('serviceName') serviceName: string,
    @Body() body: { kill?: boolean } = {},
  ) {
    const decided = stuckDecisions.decide(serviceName, body?.kill === true);
    return { ok: decided, serviceName, killed: decided && body?.kill === true };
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
    const labels = {
      start: 'Inicialização de serviço',
      stop: 'Parada de serviço',
      restart: 'Reinício de serviço',
    };
    this.logger.log(`Ação "${action}" no serviço "${serviceName}".`);
    try {
      const exec = await this.track(
        `${labels[action]} ${serviceName}`,
        () => this.execServiceAction(serviceName, action),
        serviceName,
      );
      this.audit.record({
        actor,
        action: labels[action],
        target: serviceName,
        result: exec.ok ? 'success' : 'failure',
        detail: {
          state: exec.state,
          found: exec.found,
          desired: exec.desired,
          ...(exec.reason ? { reason: exec.reason } : {}),
          ...(exec.stuck ? { stuck: exec.stuck } : {}),
        },
      });
      return {
        ok: exec.ok,
        serviceName,
        action,
        state: exec.state,
        found: exec.found,
        error: exec.ok ? undefined : exec.reason,
        // O Windows não parou o serviço: o painel pergunta ao usuário se encerra o processo à força
        ...(exec.stuck ? { stuck: true, pid: exec.stuck.pid } : {}),
      };
    } catch (error) {
      const msg = describeScFailure(serviceName, action, error);
      this.logger.warn(msg);
      this.audit.record({
        actor,
        action: labels[action],
        target: serviceName,
        result: 'failure',
        detail: { reason: msg },
      });
      return { ok: false, serviceName, action, error: msg };
    }
  }

  /**
   * Executa start/stop/restart num serviço SEM auditar (o chamador decide o
   * registro). Mesma regra de sucesso do individual: estado final desejado.
   */
  private async execServiceAction(
    serviceName: string,
    action: 'start' | 'stop' | 'restart',
  ): Promise<{
    ok: boolean;
    state: string;
    found: boolean;
    desired: string;
    reason?: string;
    stuck?: { pid: number };
  }> {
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
      : result.stuck
        ? `O Windows não conseguiu parar o serviço "${serviceName}": ele continua em "Parando…" há mais de 60 s (processo ${result.stuck.pid || 'desconhecido'}).`
        : result.state === desired
          ? undefined
          : `Ação "${action}" em "${serviceName}" não atingiu o estado desejado (${desired}) em ${timeoutLabel} — estado final: ${result.state}.`;
    return {
      ok,
      state: result.state,
      found: result.found,
      desired,
      reason,
      ...(result.stuck ? { stuck: { pid: result.stuck.pid } } : {}),
    };
  }

  /**
   * Ação em massa (botões "Parar tudo" etc.): executa em todos os serviços
   * em paralelo e grava UM registro de auditoria com o agregado — em vez de
   * uma linha por serviço.
   */
  @Post('bulk')
  async bulkServiceAction(
    @Body() body: { action?: string; serviceNames?: string[] },
    @Req() req?: Request,
  ) {
    const action = body.action;
    const names = Array.isArray(body.serviceNames)
      ? [
          ...new Set(
            body.serviceNames
              .map((s) => String(s ?? '').trim())
              .filter(Boolean),
          ),
        ]
      : [];
    if (
      (action !== 'start' && action !== 'stop' && action !== 'restart') ||
      names.length === 0
    ) {
      throw new BadRequestException(
        'Informe "action" (start|stop|restart) e "serviceNames" (lista não vazia).',
      );
    }
    const labels = {
      start: 'Inicialização de todos os serviços',
      stop: 'Parada de todos os serviços',
      restart: 'Reinício de todos os serviços',
    };
    const actor = actorFromRequest(req ?? {});
    this.logger.log(
      `Ação em massa "${action}" em ${names.length} serviço(s) solicitada por "${actor}".`,
    );
    const job = { action, total: names.length, done: 0 };
    this.bulkBusy = job;
    const settled = await this.track(
      `${labels[action]} (${names.length} serviço(s))`,
      () =>
        Promise.all(
          names.map(async (serviceName) => {
            try {
              const exec = await this.execServiceAction(serviceName, action);
              return {
                service: serviceName,
                ok: exec.ok,
                state: exec.state,
                found: exec.found,
                reason: exec.reason,
                ...(exec.stuck ? { stuck: true, pid: exec.stuck.pid } : {}),
              };
            } catch (error) {
              return {
                service: serviceName,
                ok: false,
                state: 'UNKNOWN',
                found: false,
                reason: describeScFailure(serviceName, action, error),
              };
            } finally {
              job.done += 1;
            }
          }),
        ),
    );
    const failed = settled.filter((r) => !r.ok);
    try {
      this.audit.record({
        actor,
        action: labels[action],
        target: 'todos os serviços',
        result: failed.length ? 'failure' : 'success',
        detail: {
          services: names,
          ok: settled.length - failed.length,
          failed: failed.map((f) => ({
            service: f.service,
            reason: f.reason ?? 'falha desconhecida',
          })),
        },
      });
    } finally {
      if (this.bulkBusy === job) this.bulkBusy = null;
    }
    this.lastBulkResult = {
      action,
      ok: failed.length === 0,
      results: settled,
      at: new Date().toISOString(),
    };
    return { ok: failed.length === 0, action, results: settled };
  }

  @Get('bulk/status')
  bulkStatus() {
    return {
      ok: true,
      busy: this.bulkBusy !== null,
      action: this.bulkBusy?.action ?? null,
      total: this.bulkBusy?.total ?? 0,
      done: this.bulkBusy?.done ?? 0,
    };
  }

  @Get('bulk/last-result')
  bulkLastResult() {
    if (!this.lastBulkResult) {
      return { ok: true, last: null };
    }
    return { ok: true, last: this.lastBulkResult };
  }

  @Post('scan')
  async scanBody(@Body('path') path: string) {
    if (!path) {
      throw new BadRequestException(
        'Informe o campo "path" com a pasta bin do Protheus.',
      );
    }
    return this.doScan(path, 'services.scan');
  }
}
