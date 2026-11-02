import { Injectable, Logger } from '@nestjs/common';
import { dirname, join } from 'node:path';
import { readdir, rm, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { DictionaryService, type DictionaryTarget } from './dictionary.service';
import { MaintenanceService } from './maintenance.service';
import { RpoDeployService } from './rpo-deploy.service';
import { AuditLogService, SettingsRepository } from '../persistence';
import { pacaConfig } from '../config/paca.config';

/**
 * Fase UPDDISTR encadeada ao deploy de RPO (patch com dicionário).
 *
 * Ordem garantida num único fluxo, imediato ou agendado:
 * 1. Ativa modo exclusivo no job resolvido (se já ativo, só segue).
 * 2. Prepare automático (backup versionado em dataDir/backups/dictionary).
 * 3. Run (restart do job + tail do log até marcador ou timeout).
 * 4. Libera o exclusivo se fomos nós que ativamos (sempre, mesmo em falha).
 *
 * O backup NUNCA mora dentro do systemload — fica em
 * `dataDir/backups/dictionary/dict_<env>_<stamp>`, com retenção dos
 * últimos 10 por ambiente. O target é auto-descoberto (RootPath do
 * principal + .ini do job) e serve só como default confirmável na UI.
 */
export interface UpddistrPhaseInput {
  /** Serviço Windows do job (default: maintenance.exclusiveService). */
  jobService?: string;
  /** Empresas (vazio = todas). */
  companies?: string[];
  /** Nome do ambiente Protheus para ENVIRONMENT (default: environmentId). */
  environment?: string;
  /** Overrides manuais das pastas (o resto é auto-descoberto). */
  target?: DictionaryTarget;
  /** Timeout do run (default do DictionaryService: 30min). */
  timeoutMs?: number;
}

export interface UpddistrPhaseResult {
  ok: boolean;
  error?: string;
  jobService?: string;
  backupDir?: string;
  exclusiveActivatedByUs?: boolean;
  exclusiveReleased?: boolean;
  exclusiveAlreadyActive?: boolean;
  prepareLog?: string;
  runStamp?: string | null;
  runMarkers?: string[];
}

const EXCLUSIVE_SETTING_KEY = 'maintenance.exclusiveService';
const DICT_BACKUP_KEEP = 10;

function sanitizeId(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 60) || 'default';
}

@Injectable()
export class UpddistrPipelineService {
  private readonly logger = new Logger(UpddistrPipelineService.name);

  constructor(
    private readonly dictionary: DictionaryService,
    private readonly maintenance: MaintenanceService,
    private readonly rpo: RpoDeployService,
    private readonly settings: SettingsRepository,
    private readonly audit: AuditLogService,
  ) {}

  /**
   * Resolve o serviço do job: override da chamada, senão o exclusivo
   * configurado em Configurações. Erro amigável quando não há nenhum.
   */
  resolveJobService(override?: string): string {
    const fromOverride = (override ?? '').trim();
    if (fromOverride) return fromOverride;
    const saved = (this.settings.get(EXCLUSIVE_SETTING_KEY) ?? '').trim();
    if (saved) return saved;
    throw new Error(
      'Nenhum serviço do job definido. Defina o appserver exclusivo em Configurações ou informe o serviço do job na hora de confirmar.',
    );
  }

  /** Default do job para preencher a UI (sem lançar quando ausente). */
  defaultJobService(): string {
    try {
      return this.resolveJobService();
    } catch {
      return '';
    }
  }

  /**
   * Auto-descobre o target do UPDDISTR:
   * - systemload via RootPath do principal (resolveDictTarget);
   * - system = irmão de systemload;
   * - jobIni via iniServices do RPO config;
   * - appserverDir = dirname do jobIni;
   * - startPath default = systemload (mesmo destino da cópia do deploy);
   * - jobLog default = appserver.log do appserverDir.
   * Overrides manuais vencem em cada campo.
   */
  async resolveTarget(
    environmentId: string,
    jobService: string,
    override?: DictionaryTarget,
  ): Promise<DictionaryTarget> {
    const over = override ?? {};
    let systemLoadPath = '';
    try {
      const resolved = await this.rpo.resolveDictTarget(environmentId);
      systemLoadPath = resolved.systemLoadPath ?? '';
    } catch {
      systemLoadPath = '';
    }
    let jobIniPath = (over.jobIniPath ?? '').trim();
    if (!jobIniPath) {
      try {
        const cfg = this.rpo.getConfig(environmentId);
        const mapped = cfg?.iniServices?.[jobService]?.trim();
        if (mapped) jobIniPath = mapped;
      } catch {
        /* best-effort */
      }
    }
    const appserverDir =
      (over.appserverDir ?? '').trim() ||
      (jobIniPath ? dirname(jobIniPath) : '');
    const systemLoadDir =
      (over.systemLoadDir ?? '').trim() || systemLoadPath || '';
    const systemDir =
      (over.systemDir ?? '').trim() ||
      (systemLoadPath ? join(dirname(systemLoadPath), 'system') : '');
    const startPathDir =
      (over.startPathDir ?? '').trim() || systemLoadPath || '';
    const jobLogPath =
      (over.jobLogPath ?? '').trim() ||
      (appserverDir ? join(appserverDir, 'appserver.log') : '');
    return {
      systemLoadDir: systemLoadDir || undefined,
      systemDir: systemDir || undefined,
      appserverDir: appserverDir || undefined,
      startPathDir: startPathDir || undefined,
      jobIniPath: jobIniPath || undefined,
      jobService,
      jobLogPath: jobLogPath || undefined,
    };
  }

  /** Diretório do upload derivado dos dictPaths (mesmo upload do deploy). */
  resolveUploadDir(dictPaths: string[]): string {
    const first = (dictPaths ?? []).find((p) => p?.trim());
    if (!first) return '';
    return dirname(first.trim());
  }

  /**
   * Executa a fase UPDDISTR completa após um deploy bem-sucedido.
   * Nunca lança: falha vira `{ ok:false, error }`, e o exclusivo ativado
   * por nós é sempre liberado no finally.
   */
  async runAfterDeploy(
    environmentId: string,
    dictPaths: string[],
    input: UpddistrPhaseInput,
    actor = 'web-ui',
  ): Promise<UpddistrPhaseResult> {
    const envId = (environmentId ?? '').trim() || 'dictionary';
    let jobService = '';
    try {
      jobService = this.resolveJobService(input.jobService);
    } catch (error) {
      return { ok: false, error: String(error) };
    }
    const companies = (input.companies ?? []).map(String).filter(Boolean);
    const protheusEnv = (input.environment ?? envId).trim() || envId;

    // 1. Exclusivo: se já ativo, segue sem tocar; senão ativa no job.
    let activatedByUs = false;
    let alreadyActive = false;
    try {
      const status = await this.maintenance.reconcile();
      alreadyActive = Boolean(status.active);
    } catch {
      alreadyActive = false;
    }
    if (!alreadyActive) {
      try {
        await this.maintenance.setExclusive(true, jobService, actor);
        activatedByUs = true;
        this.logger.log(
          `Exclusivo ativado para UPDDISTR (mantido "${jobService}").`,
        );
      } catch (error) {
        return {
          ok: false,
          error: `Não foi possível ativar o modo exclusivo no "${jobService}": ${String(error)}`,
          jobService,
          exclusiveActivatedByUs: false,
          exclusiveAlreadyActive: false,
        };
      }
    }

    try {
      // 2. Prepare automático com target auto-descoberto.
      const target = await this.resolveTarget(envId, jobService, input.target);
      const uploadDir = this.resolveUploadDir(dictPaths);
      if (!uploadDir || !existsSync(uploadDir)) {
        return {
          ok: false,
          error: `Pasta de upload do dicionário não encontrada ("${uploadDir || '(vazia)'}"). Refaça o upload do pacote.`,
          jobService,
          exclusiveActivatedByUs: activatedByUs,
          exclusiveAlreadyActive: alreadyActive,
        };
      }
      const prepared = await this.dictionary.prepare(uploadDir, target, {
        environmentId: envId,
        actor,
      });
      if (!prepared.ok) {
        return {
          ok: false,
          error: prepared.error ?? 'Falha na preparação do UPDDISTR.',
          jobService,
          exclusiveActivatedByUs: activatedByUs,
          exclusiveAlreadyActive: alreadyActive,
          prepareLog: prepared.log,
        };
      }
      this.pruneOldBackups(envId);

      // 3. Run sobre o backup recém-criado (sem depender de memória).
      const runResult = await this.dictionary.run(envId, {
        companies: companies.length > 0 ? companies : undefined,
        jobService,
        environment: protheusEnv,
        target,
        backupDir: prepared.backupDir,
        timeoutMs: input.timeoutMs,
        actor,
      });
      if (!runResult.ok) {
        return {
          ok: false,
          error: runResult.error ?? 'Falha na execução do UPDDISTR.',
          jobService,
          backupDir: prepared.backupDir,
          exclusiveActivatedByUs: activatedByUs,
          exclusiveAlreadyActive: alreadyActive,
          prepareLog: prepared.log,
          runStamp: runResult.stamp ?? null,
          runMarkers: runResult.markers ?? [],
        };
      }
      this.audit.record({
        actor,
        action: 'Execução dicionário',
        target: envId,
        result: 'success',
        detail: {
          via: 'pipeline-apos-deploy',
          jobService,
          companies,
          backupDir: prepared.backupDir,
          stamp: runResult.stamp ?? null,
        },
      });
      return {
        ok: true,
        jobService,
        backupDir: prepared.backupDir,
        exclusiveActivatedByUs: activatedByUs,
        exclusiveAlreadyActive: alreadyActive,
        prepareLog: prepared.log,
        runStamp: runResult.stamp ?? null,
        runMarkers: runResult.markers ?? [],
      };
    } finally {
      // 4. Libera só se fomos nós que ativamos — senão produção amanhece parada.
      if (activatedByUs) {
        try {
          await this.maintenance.setExclusive(false, undefined, actor);
          this.logger.log('Exclusivo liberado após UPDDISTR.');
        } catch (error) {
          this.logger.warn(`Falha ao liberar o exclusivo: ${String(error)}`);
        }
      }
    }
  }

  /**
   * Retenção por quantidade: mantém os últimos 10 backups do ambiente
   * (`dict_<env>_*` novo padrão + `dict_*` legado), apaga o restante.
   * Best-effort: nunca derruba o fluxo.
   */
  pruneOldBackups(environmentId: string): void {
    try {
      const root = join(pacaConfig.dataDir, 'backups', 'dictionary');
      if (!existsSync(root)) return;
      const prefix = `dict_${sanitizeId(environmentId)}_`;
      void readdir(root)
        .then(async (entries) => {
          const dirs: string[] = [];
          for (const entry of entries) {
            if (entry !== 'dict-systemload' && !entry.startsWith('dict_'))
              continue;
            const full = join(root, entry);
            try {
              const info = await stat(full);
              if (info.isDirectory()) dirs.push(entry);
            } catch {
              continue;
            }
          }
          // Prioriza os do ambiente; legado sem env conta no geral.
          const mine = dirs
            .filter((d) => d.startsWith(prefix))
            .sort()
            .reverse();
          const others = dirs
            .filter((d) => !d.startsWith(prefix))
            .sort()
            .reverse();
          const ordered = [...mine, ...others];
          const excess = ordered.slice(DICT_BACKUP_KEEP);
          for (const name of excess) {
            // Nunca apaga além da conta do ambiente quando há legado junto:
            // só remove legado se o ambiente já tem 10 próprios.
            if (!name.startsWith(prefix) && mine.length < DICT_BACKUP_KEEP)
              continue;
            try {
              await rm(join(root, name), { recursive: true, force: true });
              this.logger.log(
                `Backup antigo do dicionário removido: "${name}".`,
              );
            } catch {
              /* best-effort */
            }
          }
        })
        .catch(() => undefined);
    } catch {
      /* best-effort */
    }
  }
}
