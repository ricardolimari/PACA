import {
  Body,
  Controller,
  Get,
  Logger,
  Post,
  Query,
  BadRequestException,
  UploadedFiles,
  UseInterceptors,
  Req,
} from '@nestjs/common';
import { runWithEnv } from '../persistence/env-context';
import { isEnvKey } from '../persistence/env-settings';
import type { Request } from 'express';
import { actorFromRequest } from '../auth/current-user';
import { FileFieldsInterceptor } from '@nestjs/platform-express';
import { diskStorage, memoryStorage } from 'multer';
import { v4 as uuidv4 } from 'uuid';
import { INCLUDE_MAX_BYTES } from '../protheus/include-upload';
import { stuckDecisions } from '../protheus/stuck-decisions';
import {
  disallowedUploadNames,
  namesWithSpaces,
  suggestNameWithoutSpaces,
} from '../protheus/source-names';
import { dirname, join } from 'path';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { pacaConfig } from '../config/paca.config';
import { uploadSpaceError } from './upload-space';
import AdmZip from 'adm-zip';
import {
  dictionaryCountryGroup,
  isDictionaryFileName,
} from '../protheus/dictionary-files';

type MulterFile = Express.Multer.File;
import {
  RpoDeployService,
  REMOVABLE_SOURCE_NAME_RE,
  normalizeVersionsBase,
  type RpoConfig,
} from '../protheus/rpo-deploy.service';
import { RpoLibraryService } from '../protheus/rpo-library.service';

const MAX_REMOVE_SOURCES = 200;

interface DeployBody {
  environmentId?: string;
  patchPath?: string;
  patchPaths?: string[];
  dictPaths?: string[];
  description?: string;
  restart?: boolean;
  restartRequested?: boolean;
  restartScope?: 'all' | 'separates';
  tdsUser?: string;
  tdsPsw?: string;
  saveCredentials?: boolean;
  confirmCloneCompila?: boolean;
  confirmDivergentOverwrite?: boolean;
  applyOldProgram?: boolean;
}

/** Configuração segura para respostas HTTP: sem `tdsPsw`, com `hasTdsPsw`. */
export type SafeRpoConfig = Omit<RpoConfig, 'tdsPsw'> & {
  hasTdsPsw: boolean;
};

export function toSafeRpoConfig(
  config: RpoConfig | null,
): SafeRpoConfig | null {
  if (!config) return null;
  const { tdsPsw, ...rest } = config;
  return { ...rest, hasTdsPsw: Boolean(tdsPsw) };
}

/**
 * Senha recebida só vale quando não-vazia (write-only): campo vazio ou
 * `\"***\"` nunca apagam a senha salva.
 */
function resolveTdsPsw(incoming: unknown, current: string | undefined): string {
  if (
    typeof incoming === 'string' &&
    incoming.trim() !== '' &&
    incoming !== '***'
  ) {
    return incoming;
  }
  return current ?? '';
}

@Controller('api/rpo')
export class RpoController {
  private readonly logger = new Logger(RpoController.name);

  constructor(
    private readonly rpo: RpoDeployService,
    private readonly library: RpoLibraryService,
  ) {}

  /** Gerenciar Ambientes: cópias de RPO (pastas) ao lado do RPO atual. */
  @Get('library')
  libraryList(@Query('environmentId') environmentId?: string) {
    if (!environmentId) {
      throw new BadRequestException('Informe "environmentId".');
    }
    return this.library.list(environmentId);
  }

  @Post('library/clone')
  libraryClone(
    @Body() body: { environmentId?: string; name?: string; newName?: string },
    @Req() req?: Request,
  ) {
    const { environmentId, name, newName } = body;
    if (!environmentId || !name || !newName) {
      throw new BadRequestException(
        'Informe "environmentId", "name" e "newName".',
      );
    }
    return this.library.clone(
      environmentId,
      name,
      newName,
      actorFromRequest(req ?? {}),
    );
  }

  @Post('library/rename')
  libraryRename(
    @Body() body: { environmentId?: string; name?: string; newName?: string },
    @Req() req?: Request,
  ) {
    const { environmentId, name, newName } = body;
    if (!environmentId || !name || !newName) {
      throw new BadRequestException(
        'Informe "environmentId", "name" e "newName".',
      );
    }
    return this.library.rename(
      environmentId,
      name,
      newName,
      actorFromRequest(req ?? {}),
    );
  }

  @Post('library/remove')
  libraryRemove(
    @Body() body: { environmentId?: string; name?: string },
    @Req() req?: Request,
  ) {
    const { environmentId, name } = body;
    if (!environmentId || !name) {
      throw new BadRequestException('Informe "environmentId" e "name".');
    }
    return this.library.remove(
      environmentId,
      name,
      actorFromRequest(req ?? {}),
    );
  }

  @Get('config')
  config(@Query('environmentId') environmentId?: string) {
    if (!environmentId) {
      throw new BadRequestException('Informe \"environmentId\".');
    }
    const config = this.rpo.getConfig(environmentId);
    return {
      ok: true,
      environmentId,
      configured: Boolean(config),
      config: toSafeRpoConfig(config),
    };
  }

  @Post('config')
  saveConfig(
    @Req() req?: Request,
    @Body() body: { environmentId?: string; config?: Partial<RpoConfig> } = {},
  ) {
    const environmentId = body.environmentId?.trim();
    if (!environmentId) {
      throw new BadRequestException('Informe \"environmentId\".');
    }
    const current = this.rpo.getConfig(environmentId);
    // Salvar com o AppServer de compilação em branco apagaria a configuração que já funcionava (aconteceu
    // quando a tela mandava os campos vazios depois de uma varredura que falhou): recusa em vez de gravar.
    const blanked = (
      ['compilaService', 'compilaEnvironment', 'compilaIni'] as const
    ).filter((key) => {
      const incoming = body.config?.[key];
      return (
        typeof incoming === 'string' && !incoming.trim() && !!current?.[key]
      );
    });
    if (blanked.length > 0) {
      throw new BadRequestException(
        'A configuração do AppServer de compilação não pode ficar vazia (' +
          blanked.join(', ') +
          '). Nada foi salvo; selecione o compila de novo e salve.',
      );
    }
    const rawEnv = body.config?.compilaEnvironment;
    const merged: RpoConfig = {
      compilaService:
        body.config?.compilaService?.trim() ?? current?.compilaService ?? '',
      compilaIni: body.config?.compilaIni?.trim() ?? current?.compilaIni ?? '',
      compilaEnvironment:
        typeof rawEnv === 'string'
          ? rawEnv.trim() || undefined
          : (current?.compilaEnvironment ?? undefined),
      compilaServer:
        body.config?.compilaServer?.trim() ??
        current?.compilaServer ??
        'localhost',
      prodServices: Array.isArray(body.config?.prodServices)
        ? body.config.prodServices.map(String)
        : (current?.prodServices ?? []),
      prodInis: Array.isArray(body.config?.prodInis)
        ? body.config.prodInis.map(String)
        : (current?.prodInis ?? []),
      iniServices:
        body.config?.iniServices && typeof body.config.iniServices === 'object'
          ? body.config.iniServices
          : (current?.iniServices ?? {}),
      advplsPath: body.config?.advplsPath?.trim() ?? current?.advplsPath ?? '',
      advplsArgs: body.config?.advplsArgs?.trim() ?? current?.advplsArgs ?? '',
      validateAction:
        body.config?.validateAction?.trim() ??
        current?.validateAction ??
        'compile',
      applyAction:
        body.config?.applyAction?.trim() ?? current?.applyAction ?? 'compile',
      tdsUser: body.config?.tdsUser?.trim() ?? current?.tdsUser ?? '',
      tdsPsw: resolveTdsPsw(body.config?.tdsPsw, current?.tdsPsw),
      includesDir:
        body.config?.includesDir?.trim() ?? current?.includesDir ?? '',
      applyOldProgram:
        typeof body.config?.applyOldProgram === 'boolean'
          ? body.config.applyOldProgram
          : (current?.applyOldProgram ?? false),
      primaryProdIni:
        typeof body.config?.primaryProdIni === 'string'
          ? body.config.primaryProdIni.trim() || undefined
          : (current?.primaryProdIni ?? undefined),
      primaryProdInis: Array.isArray(body.config?.primaryProdInis)
        ? body.config.primaryProdInis.map(String)
        : (current?.primaryProdInis ?? undefined),
      versionsBaseFolder:
        typeof body.config?.versionsBaseFolder === 'string'
          ? normalizeVersionsBase(body.config.versionsBaseFolder)
          : (current?.versionsBaseFolder ?? undefined),
    };
    this.rpo.saveConfig(environmentId, merged, actorFromRequest(req ?? {}));
    return { ok: true, environmentId, config: toSafeRpoConfig(merged) };
  }

  /** Sugestão de "Pasta base das versões" a partir do SourcePath atual do Principal. */
  @Get('versions-base')
  async versionsBase(@Query('environmentId') environmentId?: string) {
    if (!environmentId?.trim()) {
      throw new BadRequestException('Informe "environmentId".');
    }
    return {
      ok: true,
      environmentId,
      ...(await this.rpo.suggestVersionsBase(environmentId.trim())),
    };
  }

  @Get('detect')
  async detect() {
    return { ok: true, candidates: await this.rpo.detectAdvpls() };
  }

  @Get('impact')
  async impact(@Query('environmentId') environmentId?: string) {
    if (!environmentId) {
      throw new BadRequestException('Informe \"environmentId\".');
    }
    return {
      ok: true,
      environmentId,
      impact: await this.rpo.impact(environmentId),
    };
  }

  @Get('check')
  async check(@Query('environmentId') environmentId?: string) {
    if (!environmentId) {
      throw new BadRequestException('Informe \"environmentId\".');
    }
    return {
      ok: true,
      environmentId,
      check: await this.rpo.check(environmentId),
    };
  }

  @Get('discover')
  async discover(@Query('environmentId') environmentId?: string) {
    if (!environmentId) {
      throw new BadRequestException('Informe \"environmentId\".');
    }
    return {
      ok: true,
      environmentId,
      discovery: await this.rpo.discover(environmentId),
    };
  }

  @Get('separate')
  async separate(
    @Query('environmentId') environmentId?: string,
    @Query('stamp') stamp?: string,
  ) {
    if (!environmentId) {
      throw new BadRequestException('Informe \"environmentId\".');
    }
    return {
      ok: true,
      environmentId,
      separate: await this.rpo.separateRpos(
        environmentId,
        stamp?.trim() || undefined,
      ),
    };
  }

  @Get('clone-preview')
  async clonePreview(@Query('environmentId') environmentId?: string) {
    if (!environmentId) {
      throw new BadRequestException('Informe \"environmentId\".');
    }
    return {
      ok: true,
      environmentId,
      preview: await this.rpo.getClonePreview(environmentId),
    };
  }

  @Get('deploy/status')
  deployStatus(@Query('environmentId') environmentId?: string) {
    if (!environmentId) {
      return {
        ok: true,
        busy: this.rpo.isAnyBusy(),
        anyBusy: this.rpo.isAnyBusy(),
        busyEnvironments: this.rpo.getBusyEnvironments(),
        busyKinds: this.rpo.getBusyKinds(),
        busyActors: this.rpo.getBusyActors(),
        pendingStuck: stuckDecisions.list(),
      };
    }
    const s = this.rpo.getDeployStatus(environmentId);
    return {
      ok: true,
      environmentId,
      ...s,
      pendingStuck: stuckDecisions.list(),
    };
  }

  @Get('deploy/last-result')
  deployLastResult(@Query('environmentId') environmentId?: string) {
    if (!environmentId) {
      throw new BadRequestException('Informe \"environmentId\".');
    }
    const last = this.rpo.getLastDeployResult(environmentId);
    if (!last) {
      return { ok: true, environmentId, last: null };
    }
    return { ok: true, environmentId, last };
  }

  @Get('rollback/last-result')
  rollbackLastResult(@Query('environmentId') environmentId?: string) {
    if (!environmentId) {
      throw new BadRequestException('Informe \"environmentId\".');
    }
    const last = this.rpo.getLastRollbackResult(environmentId);
    if (!last) {
      return { ok: true, environmentId, last: null };
    }
    return { ok: true, environmentId, last };
  }

  @Get('restart/last-result')
  restartLastResult(@Query('environmentId') environmentId?: string) {
    if (!environmentId) {
      throw new BadRequestException('Informe \"environmentId\".');
    }
    const last = this.rpo.getLastRestartResult(environmentId);
    if (!last) {
      return { ok: true, environmentId, last: null };
    }
    return { ok: true, environmentId, last };
  }

  @Post('deploy')
  async deploy(@Body() body: DeployBody, @Req() req?: Request) {
    // `removeSources` só vale em /api/rpo/remove (admin): aqui é sempre ignorado.
    return this.runDeploy(body, [], false, req);
  }

  /**
   * Desfragmentar o RPO na página Patchs / Fontes: `defragRPO` no compila e
   * promoção pelo fluxo do deploy (pasta nova, histórico, rollback, reinício).
   * Operador ou admin, como o deploy.
   */
  @Post('defrag')
  async defrag(@Body() body: DeployBody, @Req() req?: Request) {
    return this.runDeploy(body, [], true, req);
  }

  /**
   * Remover fonte(s) do RPO ("Excluir arquivo/recurso do RPO" do VS Code).
   * Mesmo fluxo do deploy (clone do compila, pasta versionada, histórico,
   * rollback, confirmações); só o passo de aplicar vira `deleteProg`. Só admin
   * (matriz de permissões em `auth/roles.ts`).
   */
  @Post('remove')
  async remove(
    @Body() body: DeployBody & { sources?: string[] },
    @Req() req?: Request,
  ) {
    const sources = Array.isArray(body.sources)
      ? [
          ...new Set(
            body.sources.map((n) => (typeof n === 'string' ? n.trim() : '')),
          ),
        ].filter(Boolean)
      : [];
    if (sources.length === 0) {
      throw new BadRequestException(
        'Informe "sources" (fontes a remover do RPO).',
      );
    }
    if (sources.length > MAX_REMOVE_SOURCES) {
      throw new BadRequestException(
        `Remova no máximo ${MAX_REMOVE_SOURCES} fontes por vez.`,
      );
    }
    const invalid = sources.find((n) => !REMOVABLE_SOURCE_NAME_RE.test(n));
    if (invalid) {
      throw new BadRequestException(`Nome de fonte inválido: "${invalid}".`);
    }
    return this.runDeploy(body, sources, false, req);
  }

  private async runDeploy(
    body: DeployBody,
    removeSources: string[],
    defragRpo: boolean,
    req?: Request,
  ) {
    const removeMode = removeSources.length > 0 || defragRpo;
    const environmentId = body.environmentId?.trim();
    // Support both patchPath (single string) and patchPaths (array) for backward compatibility
    const patchPaths: string[] =
      Array.isArray(body.patchPaths) && body.patchPaths.length > 0
        ? body.patchPaths
        : body.patchPath?.trim()
          ? [body.patchPath.trim()]
          : [];
    const dictPaths: string[] =
      !removeMode && Array.isArray(body.dictPaths)
        ? body.dictPaths.filter((p) => typeof p === 'string' && p.trim() !== '')
        : [];
    if (!environmentId) {
      throw new BadRequestException('Informe "environmentId".');
    }
    if (patchPaths.length === 0 && dictPaths.length > 0) {
      throw new BadRequestException(
        'Dicionário não é aplicado sozinho — selecione ao menos um patch/fonte, ou use a página Dicionário de dados para apenas posicionar o pacote.',
      );
    }
    if (patchPaths.length === 0 && !removeMode) {
      throw new BadRequestException(
        'Informe "patchPath" ou "patchPaths" (arquivo(s) de patch/fonte).',
      );
    }
    const description =
      typeof body.description === 'string' ? body.description.trim() : '';
    if (!description) {
      throw new BadRequestException(
        'Informe a "description" do deploy (obrigatória — aparece no histórico).',
      );
    }
    // Trava concorrente global: se qualquer deploy em andamento, bloqueia
    if (this.rpo.isAnyBusy()) {
      const busy = this.rpo.getBusyEnvironments();
      this.logger.warn(
        `Deploy bloqueado: já existe deploy em andamento para \"${busy.join(', ')}\", solicitado para \"${environmentId}\".`,
      );
      return {
        ok: false,
        error:
          'Já existe uma aplicação em andamento. Aguarde ela terminar (incluindo o reinício dos appservers) antes de aplicar outra.',
        busyEnvironments: busy,
      };
    }
    // Checagem síncrona de clonagem divergente: se precisa confirmação e não foi confirmada, retorna requireConfirmation imediatamente
    if (!body.confirmCloneCompila) {
      try {
        const preview = (await this.rpo.getClonePreview(environmentId)) as {
          needsConfirmation: boolean;
          productionHash?: string;
          compilaHash?: string;
        };
        if (preview.needsConfirmation) {
          this.logger.log(
            `Deploy de \"${environmentId}\" requer confirmação de cloneCompila (compila divergente).`,
          );
          return {
            ok: false,
            error:
              'O RPO do compila está diferente do principal. Deseja atualizar o compila antes de aplicar?',
            requireConfirmation: {
              type: 'cloneCompila',
              productionHash: preview.productionHash,
              compilaHash: preview.compilaHash,
            },
          };
        }
      } catch {
        /* preview unavailable — ignora */
      }
    }
    // Checagem síncrona de divergência entre RPOs de produção: se os RPOs
    // ativos nos caminhos configurados divergem e não houve confirmação,
    // pede confirmação ANTES de iniciar (o deploy vai sobrescrever os
    // caminhos divergentes com o RPO do principal, deixando todos iguais).
    // O deploy interno mantém o abort sem confirmação como rede de segurança
    // (agendado/API sem flag).
    if (!body.confirmDivergentOverwrite) {
      try {
        const disc = await this.rpo.discover(environmentId);
        if (disc.divergent) {
          const detail =
            disc.items.find((i) => i.level === 'block')?.message ?? '';
          this.logger.log(
            'Deploy de "' +
              environmentId +
              '" requer confirmação de sobrescrita (RPOs divergentes).',
          );
          return {
            ok: false,
            error:
              'Os RPOs de produção ativos nos caminhos configurados estão DIVERGENTES entre si. Deseja sobrescrever com o RPO do principal e deixá-los iguais?',
            requireConfirmation: {
              type: 'divergentRpo' as const,
              folders: disc.distinct.map((d) => d.folder),
              detail,
              ...(disc.divergence
                ? {
                    principals: disc.divergence.principals,
                    targets: disc.divergence.targets,
                  }
                : {}),
            },
          };
        }
      } catch {
        /* preview unavailable — ignora; o deploy interno re-checa e aborta */
      }
    }
    this.logger.log(
      `Deploy de RPO solicitado: \"${environmentId}\" patch(s) \"${patchPaths.join(', ')}\" restart=${body.restart !== false} saveCredentials=${Boolean(body.saveCredentials)} confirmCloneCompila=${Boolean(body.confirmCloneCompila)} confirmDivergentOverwrite=${Boolean(body.confirmDivergentOverwrite)}.`,
    );
    // Tenta executar com timeout curto para capturar falhas rápidas (pré-condições,
    // autenticação rápida, etc.) e devolvê-las diretamente na resposta HTTP
    // (requisito: todo motivo de falha deve aparecer na tela, não só no console,
    // e estar no `error` da resposta). Se não concluir em 8s, considera que o
    // deploy entrou em fase longa (clone, advpls, restart) e retorna started:true
    // para o frontend acompanhar via polling de log/last-result.
    const deployPromise = this.rpo.deploy(
      environmentId,
      patchPaths,
      actorFromRequest(req ?? {}),
      {
        restart: body.restart,
        restartRequested: body.restartRequested,
        restartScope: body.restartScope,
        tdsUser: body.tdsUser,
        tdsPsw: body.tdsPsw,
        saveCredentials: body.saveCredentials,
        confirmCloneCompila: body.confirmCloneCompila,
        confirmDivergentOverwrite: body.confirmDivergentOverwrite,
        applyOldProgram:
          typeof body.applyOldProgram === 'boolean'
            ? body.applyOldProgram
            : undefined,
        dictPaths,
        removeSources,
        defragRpo,
        description: description.slice(0, 500),
      },
    );
    // Evita unhandledRejection quando o timeout vence antes do deploy terminar
    deployPromise.catch((e) =>
      this.logger.error(`Deploy background falhou: ${String(e)}`),
    );
    const timeoutMs = 8000;
    const timeoutPromise = new Promise<{ timeout: true }>((resolve) =>
      setTimeout(() => resolve({ timeout: true }), timeoutMs),
    );
    const raced = await Promise.race([deployPromise, timeoutPromise]);
    if (raced && typeof raced === 'object' && 'timeout' in raced) {
      // Deploy ainda em andamento após timeout → modo background.
      return {
        ok: true,
        started: true,
        environmentId,
        message: 'Deploy iniciado. Acompanhe o progresso pelo log (polling).',
      };
    }
    // Deploy terminou rapidamente (sucesso, falha de pré-condição, auth, etc.)
    const result = raced;
    // Se pediu confirmação de clone, devolve requireConfirmation (frontend trata)
    if (result && result.requireConfirmation) {
      return {
        ok: false,
        error: result.error,
        requireConfirmation: result.requireConfirmation,
        check: result.check,
        stamp: (result as unknown as { stamp?: string }).stamp,
      };
    }
    if (result && !result.ok) {
      return {
        ok: false,
        error: result.error || 'Falha no deploy',
        check: result.check,
        rolledBack: result.rolledBack,
        log: result.log,
        stamp: (result as unknown as { stamp?: string }).stamp,
      };
    }
    // Sucesso rápido (ex.: hot patch pequeno) — devolve ok direto para feedback imediato
    if (result && result.ok) {
      return {
        ok: true,
        environmentId,
        folder: result.folder,
        stamp: result.stamp,
        restartPending: result.restartPending,
        log: result.log,
        check: result.check,
        ...(result.dictCopyError
          ? { dictCopyError: result.dictCopyError }
          : {}),
        message: 'Deploy concluído.',
      };
    }
    // Fallback: deveria ter sido timeout, mas se chegou aqui retorna started
    return {
      ok: true,
      started: true,
      environmentId,
      message: 'Deploy iniciado. Acompanhe o progresso pelo log (polling).',
    };
  }

  /**
   * Prévia do destino dos arquivos de dicionário (systemload) do appserver
   * principal de produção: expõe `resolveDictTarget` para a confirmação do
   * deploy/agendamento. Erro de resolução volta amigável (ok:false), nunca 500.
   */
  @Post('dict-preview')
  async dictPreview(@Body() body: { environmentId?: string }) {
    const environmentId = body.environmentId?.trim();
    if (!environmentId) {
      throw new BadRequestException('Informe "environmentId".');
    }
    try {
      const target = await this.rpo.resolveDictTarget(environmentId);
      return { ok: true, environmentId, ...target };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      this.logger.warn(
        `dict-preview de "${environmentId}" não resolveu o principal: ${message}`,
      );
      return { ok: false, environmentId, error: message };
    }
  }

  @Post('restart')
  async restart(
    @Body() body: { environmentId?: string; stamp?: string },
    @Req() req?: Request,
  ) {
    const environmentId = body.environmentId?.trim();
    const stamp = body.stamp?.trim();
    if (!environmentId || !stamp) {
      throw new BadRequestException('Informe \"environmentId\" e \"stamp\".');
    }
    if (this.rpo.isAnyBusy()) {
      return {
        ok: false,
        error:
          'Já existe uma aplicação em andamento. Aguarde ela terminar (incluindo o reinício dos appservers) antes de aplicar outra.',
        busyEnvironments: this.rpo.getBusyEnvironments(),
      };
    }
    this.logger.log(
      `Reinício solicitado (deploy aplicado sem reinício): \"${environmentId}\" para \"${stamp}\".`,
    );
    return this.rpo.restartNow(
      environmentId,
      stamp,
      actorFromRequest(req ?? {}),
    );
  }

  @Post('rollback')
  async rollback(
    @Body() body: { environmentId?: string; stamp?: string },
    @Req() req?: Request,
  ) {
    const environmentId = body.environmentId?.trim();
    const stamp = body.stamp?.trim();
    if (!environmentId || !stamp) {
      throw new BadRequestException('Informe \"environmentId\" e \"stamp\".');
    }
    if (this.rpo.isAnyBusy()) {
      return {
        ok: false,
        error:
          'Já existe uma aplicação em andamento. Aguarde ela terminar (incluindo o reinício dos appservers) antes de aplicar outra.',
        busyEnvironments: this.rpo.getBusyEnvironments(),
      };
    }
    this.logger.log(
      `Rollback de RPO solicitado: \"${environmentId}\" para \"${stamp}\".`,
    );
    return this.rpo.rollback(environmentId, stamp, actorFromRequest(req ?? {}));
  }

  /**
   * Promover RPO (como no TCloud): leva o RPO de uma etiqueta (ex.: Produção)
   * para outra etiqueta (inclusive Produção, com confirmação reforçada na tela),
   * sem patch e sem histórico. `kind` escolhe RPO padrão, custom ou ambos.
   * `preview` só devolve o plano (origem, destinos, serviços) para a confirmação.
   */
  @Post('promote')
  async promote(
    @Body()
    body: {
      from?: string;
      to?: string;
      preview?: boolean;
      kind?: string;
      fromEnv?: string;
      toEnvs?: string[];
    },
    @Req() req?: Request,
  ) {
    const from = body.from?.trim().toLowerCase();
    const to = body.to?.trim().toLowerCase();
    if (!isEnvKey(from) || !isEnvKey(to)) {
      throw new BadRequestException(
        'Informe "from" e "to" (prod, hml ou dev).',
      );
    }
    const kind =
      body.kind === 'standard' || body.kind === 'custom' ? body.kind : 'both';
    const choice = {
      fromEnv: body.fromEnv?.trim() || undefined,
      toEnvs: Array.isArray(body.toEnvs)
        ? body.toEnvs.filter((x) => typeof x === 'string' && x.trim())
        : undefined,
    };
    if (body.preview) {
      return this.rpo.planPromote(from, to, kind, choice);
    }
    if (this.rpo.isAnyBusy()) {
      return {
        ok: false,
        error:
          'Já existe uma aplicação em andamento. Aguarde ela terminar antes de promover o RPO.',
        busyEnvironments: this.rpo.getBusyEnvironments(),
      };
    }
    this.logger.log(`Promover RPO solicitado: ${from} → ${to}.`);
    // A auditoria registra a etiqueta de destino (onde o RPO muda).
    return runWithEnv(to, () =>
      this.rpo.promoteRpo(from, to, actorFromRequest(req ?? {}), kind, choice),
    );
  }

  /** Ambientes (seções com SourcePath) de uma etiqueta, sem o compila — origem/destino da promoção. */
  @Get('promote/environments')
  async promoteEnvironments(@Query('tag') tag?: string) {
    const key = tag?.trim().toLowerCase();
    if (!isEnvKey(key)) {
      throw new BadRequestException('Informe "tag" (prod, hml ou dev).');
    }
    return this.rpo.listPromoteEnvironments(key);
  }

  @Get('log')
  async log(@Query('environmentId') environmentId?: string) {
    if (!environmentId) {
      throw new BadRequestException('Informe \"environmentId\".');
    }
    return this.rpo.deployLog(environmentId);
  }

  @Get('history')
  async history(@Query('environmentId') environmentId?: string) {
    if (!environmentId) {
      throw new BadRequestException('Informe \"environmentId\".');
    }
    const entries = await this.rpo.listHistory(environmentId);
    // Determina qual versão está ativa agora comparando SourcePath do Principal
    const normalize = (p: string) =>
      p.replace(/\\+/g, '\\').replace(/\\$/, '').toLowerCase();
    let activeSet = new Set<string>();
    try {
      activeSet = await this.rpo.getPrincipalActiveFolders(environmentId);
    } catch {
      /* best-effort */
    }
    // Fallback: se não há config mas há histórico, considera pasta da versão mais recente como ativa
    // (evita nenhuma marcada em ambientes legados)
    if (activeSet.size === 0 && entries.length) {
      const fallback = entries[0]?.manifest?.rpoFolder;
      if (fallback) activeSet.add(normalize(fallback));
    }
    return {
      ok: true,
      environmentId,
      history: entries.map((e) => {
        const norm = e.manifest.rpoFolder
          ? normalize(e.manifest.rpoFolder)
          : '';
        const isActive = !!norm && activeSet.has(norm);
        // Dessincronia secundária: se houver secundários distintos, indica no payload
        // mas o destaque principal permanece no Principal (critério simples do requisito)
        return {
          stamp: e.stamp,
          createdAt: e.manifest.createdAt,
          actor: e.manifest.actor,
          patchPath: e.manifest.patchPath,
          description: e.manifest.description ?? '',
          restartRequested: e.manifest.restartRequested ?? null,
          restartScope: e.manifest.restartScope ?? null,
          rpoFolder: e.manifest.rpoFolder,
          distinctPaths: e.manifest.distinctPaths?.length ?? 0,
          inis: e.manifest.inis.length,
          restartPending: e.manifest.restartPending ?? false,
          restartedAt: e.manifest.restartedAt,
          buildKillUsers: e.manifest.buildKillUsers,
          connectionsKilled: e.manifest.connectionsKilled,
          validateExit: e.manifest.validateExit,
          applyExit: e.manifest.applyExit,
          isActive,
        };
      }),
    };
  }

  /**
   * Envia o(s) include(s) que faltaram na compilação direto para a pasta de
   * Includes configurada no servidor. Multipart: campo `files` (arquivos),
   * `environmentId` e `expected` (JSON com os nomes pedidos pelo compilador).
   */
  @Post('includes/upload')
  @UseInterceptors(
    FileFieldsInterceptor([{ name: 'files', maxCount: 20 }], {
      storage: memoryStorage(),
      limits: { fileSize: INCLUDE_MAX_BYTES, files: 20 },
    }),
  )
  uploadIncludes(
    @UploadedFiles() uploaded: { files?: MulterFile[] },
    @Body() body: { environmentId?: string; expected?: string },
    @Req() req?: Request,
  ) {
    const environmentId = body?.environmentId?.trim();
    if (!environmentId) {
      throw new BadRequestException('Informe "environmentId".');
    }
    let expected: string[] = [];
    try {
      const parsed: unknown = JSON.parse(body?.expected ?? '[]');
      if (Array.isArray(parsed)) {
        expected = parsed.filter((n): n is string => typeof n === 'string');
      }
    } catch {
      throw new BadRequestException('Lista de includes esperados inválida.');
    }
    const files = (uploaded?.files ?? []).map((f) => ({
      name: f.originalname,
      buffer: f.buffer,
    }));
    if (files.length === 0) {
      throw new BadRequestException('Nenhum arquivo enviado.');
    }
    try {
      const result = this.rpo.uploadIncludes(
        environmentId,
        expected,
        files,
        actorFromRequest(req ?? {}),
      );
      if (result.saved.length === 0) {
        return {
          ok: false,
          message: `Nenhum include foi gravado: ${result.rejected
            .map((r) => `${r.file} — ${r.reason}`)
            .join('; ')}`,
          includesDir: result.includesDir,
          saved: [],
          rejected: result.rejected,
        };
      }
      return { ok: true, ...result };
    } catch (error) {
      throw new BadRequestException(
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  @Post('upload')
  @UseInterceptors(
    FileFieldsInterceptor([{ name: 'files', maxCount: 50 }], {
      storage: diskStorage({
        destination: (req: any, file, cb) => {
          // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
          if (!req.uploadUuid) req.uploadUuid = uuidv4();
          const spaceError = uploadSpaceError(req);
          if (spaceError) {
            cb(spaceError, '');
            return;
          }
          // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument
          const uploadDir = join(pacaConfig.workDir, 'uploads', req.uploadUuid);
          try {
            if (!existsSync(uploadDir))
              mkdirSync(uploadDir, { recursive: true });
          } catch {}
          cb(null, uploadDir);
        },
        filename: (req, file, cb) => {
          cb(null, file.originalname);
        },
      }),
    }),
  )
  // eslint-disable-next-line @typescript-eslint/require-await
  async upload(@UploadedFiles() files: { files?: MulterFile[] }) {
    try {
      let uploadedFiles: MulterFile[] = [];
      if (files && files.files) {
        if (Array.isArray(files.files)) {
          uploadedFiles = files.files;
        } else {
          throw new BadRequestException('Formato de arquivo inválido.');
        }
      }
      if (uploadedFiles.length === 0) {
        throw new BadRequestException('Nenhum arquivo enviado.');
      }
      // Fonte/patch com espaço no nome é bloqueado (o painel já barra ao escolher; aqui é a defesa para
      // quem chama a API direto). Descarta o que o multer já gravou nesta requisição.
      const reject = (error: string) => {
        const dirs = new Set(
          uploadedFiles.map((f) => (f.path ? dirname(f.path) : '')),
        );
        for (const d of dirs) {
          if (d) {
            try {
              rmSync(d, { recursive: true, force: true });
            } catch {
              /* limpeza best-effort */
            }
          }
        }
        return {
          ok: false as const,
          files: [] as never[],
          paths: [] as string[],
          dictFiles: [] as never[],
          error,
        };
      };
      const withSpaces = namesWithSpaces(
        uploadedFiles.map((f) => f.originalname),
      );
      if (withSpaces.length > 0) {
        return reject(
          `Fonte/patch com espaço no nome não é permitido: ${withSpaces.join(', ')}. ` +
            `Renomeie o arquivo sem espaços (ex.: ${suggestNameWithoutSpaces(withSpaces[0])}) e envie de novo.`,
        );
      }
      // Só patch, fonte, ZIP de pacote e dicionário; e nada de arquivo vazio.
      const badType = disallowedUploadNames(
        uploadedFiles.map((f) => f.originalname),
      );
      if (badType.length > 0) {
        return reject(
          `Tipo de arquivo não aceito: ${badType.join(', ')}. Envie patch (.ptm .upd .pak), fonte (.prw .prx .tlpp .ch .apo) ou ZIP.`,
        );
      }
      const empty = uploadedFiles
        .filter((f) => f.size === 0)
        .map((f) => f.originalname);
      if (empty.length > 0) {
        return reject(
          `Arquivo vazio: ${empty.join(', ')}. Confira o arquivo e envie de novo.`,
        );
      }
      const result: {
        entryName: string;
        size: number;
        type: string;
        zipName?: string;
        fromZip: boolean;
        path?: string;
      }[] = [];
      const paths: string[] = [];
      // Dicionário de dados (sx*.txt/*.unq) do pacote acumulado: NÃO é
      // patch nem fonte — vai para o grupo próprio do checklist e é
      // copiado para o systemload do principal durante o deploy.
      const dictFiles: Array<{
        entryName: string;
        size: number;
        type: string;
        zipName?: string;
        fromZip: boolean;
        path?: string;
        country: string;
      }> = [];

      for (const file of uploadedFiles) {
        const lower = file.originalname.toLowerCase();
        if (lower.endsWith('.zip')) {
          try {
            const zip = new AdmZip(readFileSync(file.path));
            const entries = zip.getEntries();
            let extracted = 0;
            let dictExtracted = 0;
            for (const entry of entries) {
              // Dicionário é avaliado ANTES do filtro de
              // extensão: todo o conteúdo de sdf/<país>/ do
              // pacote acumulado é dicionário — nada dessa
              // pasta pode cair em files/paths como
              // patch/fonte por extensão colateral.
              if (isDictionaryFileName(entry.entryName)) {
                // Dicionário preserva a subpasta
                // (bra/sxsbra.txt, sdf/bra/sdfbra.txt):
                // maintainEntryPath=true para não achatar
                // e não colidir entre países.
                const dictTarget = join(file.destination, '_dicionario');
                const extractPath = join(dictTarget, entry.entryName);
                zip.extractEntryTo(entry.entryName, dictTarget, true, true);
                const size = entry.header.size;
                const type = entry.entryName.substring(
                  entry.entryName.lastIndexOf('.'),
                );
                dictFiles.push({
                  entryName: entry.entryName,
                  size: size,
                  type: type,
                  zipName: file.originalname,
                  fromZip: true,
                  path: extractPath,
                  country: dictionaryCountryGroup(entry.entryName),
                });
                dictExtracted++;
              } else {
                const ext = entry.entryName.toLowerCase();
                if (
                  ext.endsWith('.ptm') ||
                  ext.endsWith('.upd') ||
                  ext.endsWith('.pak') ||
                  ext.endsWith('.prw')
                ) {
                  // Extract entry to temporary location
                  const extractPath = join(file.destination, entry.entryName);
                  zip.extractEntryTo(
                    entry.entryName,
                    file.destination,
                    false,
                    true,
                  );

                  // Get entry size (uncompressed)
                  const size = entry.header.size;
                  // Get file extension (including dot)
                  const type = entry.entryName.substring(
                    entry.entryName.lastIndexOf('.'),
                  );

                  result.push({
                    entryName: entry.entryName,
                    size: size,
                    type: type,
                    zipName: file.originalname,
                    fromZip: true,
                    path: extractPath,
                  });
                  paths.push(extractPath);
                  extracted++;
                }
              }
            }
            if (extracted === 0 && dictExtracted === 0) {
              throw new BadRequestException(
                'ZIP não contém arquivos de patch/fonte (.ptm, .upd, .pak, .prw) nem de dicionário (sx*.txt, *.unq).',
              );
            }
          } catch (e) {
            if (e instanceof BadRequestException) throw e;
            throw new BadRequestException(
              'Falha ao descompactar ZIP: ' + (e.message || e),
            );
          }
        } else {
          // For non-ZIP files, the file is already saved by multer
          if (typeof file.originalname !== 'string' || !file.originalname) {
            throw new BadRequestException('Nome de arquivo inválido.');
          }
          if (typeof file.destination !== 'string' || !file.destination) {
            throw new BadRequestException('Destino de arquivo inválido.');
          }
          const type = file.originalname.substring(
            file.originalname.lastIndexOf('.'),
          );
          const destPath = join(file.destination, file.originalname);

          if (isDictionaryFileName(file.originalname)) {
            // Arquivo solto de dicionário: vira dicionário no
            // checklist, nunca patch/fonte.
            dictFiles.push({
              entryName: file.originalname,
              size: file.size,
              type: type,
              fromZip: false,
              path: destPath,
              country: dictionaryCountryGroup(file.originalname),
            });
            continue;
          }
          result.push({
            entryName: file.originalname,
            size: file.size,
            type: type,
            fromZip: false,
            path: destPath,
          });
          paths.push(destPath);
        }
      }

      return {
        ok: true,
        files: result,
        paths: paths,
        dictFiles: dictFiles,
      };
    } catch (e) {
      if (e instanceof BadRequestException) throw e;
      // Log para debug (aparece no console do serviço)
      this.logger.error('Erro inesperado no upload: ' + (e?.message || e));
      throw new BadRequestException('Falha no upload: ' + (e?.message || e));
    }
  }

  @Post('dry-run')
  async dryRun(
    @Body()
    body: {
      environmentId?: string;
      patchPath?: string;
      patchPaths?: string[];
    },
  ) {
    const environmentId = body.environmentId?.trim();
    if (!environmentId) {
      throw new BadRequestException('Informe \"environmentId\".');
    }
    const patchPaths: string[] =
      Array.isArray(body.patchPaths) && body.patchPaths.length > 0
        ? body.patchPaths
        : body.patchPath?.trim()
          ? [body.patchPath.trim()]
          : [];
    this.logger.log(
      `Dry-run solicitado: \"${environmentId}\" patch(s) \"${patchPaths.join(', ')}\".`,
    );
    const result = await this.rpo.dryRun(environmentId, patchPaths);
    return { ok: true, environmentId, dryRun: result };
  }

  @Post('upload/cleanup')
  // eslint-disable-next-line @typescript-eslint/require-await
  async cleanupUpload(
    @Body() body: { patchPath?: string; patchPaths?: string[] },
  ) {
    const patchPaths: string[] =
      Array.isArray(body.patchPaths) && body.patchPaths.length > 0
        ? body.patchPaths
        : body.patchPath?.trim()
          ? [body.patchPath.trim()]
          : [];
    if (patchPaths.length === 0) {
      throw new BadRequestException('Informe \"patchPath\" ou \"patchPaths\".');
    }
    this.logger.log(
      `Limpeza explícita de upload solicitada: \"${patchPaths.join(', ')}\".`,
    );
    this.rpo.cleanupPendingUpload(patchPaths);
    return { ok: true };
  }
}
