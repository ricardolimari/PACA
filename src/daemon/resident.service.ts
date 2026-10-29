import { Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import {
  AUDIT_RETENTION_DEFAULT_DAYS,
  AUDIT_RETENTION_SETTING_KEY,
  AuditLogService,
  ScheduleRepository,
  SettingsRepository,
  UTIL_SAMPLES_RETENTION_DAYS,
  UtilSamplesRepository,
} from '../persistence';
import { ScService } from '../protheus/sc.service';
import { PatchService } from '../protheus/patch.service';
import { RpoDeployService } from '../protheus/rpo-deploy.service';
import { DictionaryService } from '../protheus/dictionary.service';
import { UpddistrPipelineService } from '../protheus/upddistr-pipeline.service';
import { UtilsService } from '../protheus/utils.service';
import { BinariesService } from '../protheus/binaries.service';
import type { BinaryPageRole } from '../protheus/binaries.service';
import { OperationLogService } from '../logging/operation-log.service';

@Injectable()
export class ResidentService implements OnApplicationShutdown {
  private readonly logger = new Logger(ResidentService.name);
  private timer: NodeJS.Timeout | undefined;
  private auditPurgeTimer: NodeJS.Timeout | undefined;
  private sampleTimer: NodeJS.Timeout | undefined;
  private samplePruneTimer: NodeJS.Timeout | undefined;
  private readonly tickMs = 30_000;
  private readonly auditPurgeMs = 24 * 60 * 60 * 1000;
  /** Amostras de latência/memória a cada 60s (timer próprio, fora do tick). */
  private readonly sampleMs = 60_000;
  /** Retenção das amostras: prune a cada 1h (apaga > 7 dias). */
  private readonly samplePruneMs = 60 * 60 * 1000;

  constructor(
    private readonly schedules: ScheduleRepository,
    private readonly audit: AuditLogService,
    private readonly settings: SettingsRepository,
    private readonly sc: ScService,
    private readonly patch: PatchService,
    private readonly rpo: RpoDeployService,
    private readonly dictionary: DictionaryService,
    private readonly upddistr: UpddistrPipelineService,
    private readonly oplog: OperationLogService,
    private readonly utils: UtilsService,
    private readonly binaries: BinariesService,
    private readonly utilSamples: UtilSamplesRepository,
  ) {}

  start(): void {
    this.logger.log('Serviço residente iniciado.');
    this.oplog.info(
      'daemon',
      'residente iniciado (tick 30s, purge auditoria 24h)',
    );
    void this.tick();
    this.timer = setInterval(() => {
      void this.tick();
    }, this.tickMs);
    // Purge da auditoria: no boot + a cada 24h (retenção configurável,
    // default 90 dias; mín. 1 dia — nunca apaga tudo).
    this.purgeAudit();
    this.auditPurgeTimer = setInterval(() => {
      this.purgeAudit();
    }, this.auditPurgeMs);
    // Amostras dos utilitários (memória): no boot + a cada 60s, em
    // timer próprio para não pesar o tick de agendamentos. Falhas são
    // engolidas com warn — amostragem nunca derruba o daemon.
    void this.sampleUtils();
    this.sampleTimer = setInterval(() => {
      void this.sampleUtils();
    }, this.sampleMs);
    this.pruneUtilSamples();
    this.samplePruneTimer = setInterval(() => {
      this.pruneUtilSamples();
    }, this.samplePruneMs);
  }

  /** Amostra silenciosa de memória (nunca lança). */
  async sampleUtils(): Promise<void> {
    try {
      await this.utils.sampleMemory();
    } catch (error) {
      this.logger.warn(`Falha na amostragem de utilitários: ${String(error)}`);
    }
  }

  /** Apaga amostras de utilitários mais antigas que a retenção (7 dias). */
  pruneUtilSamples(): void {
    try {
      const removed = this.utilSamples.pruneOlderThanDays(
        UTIL_SAMPLES_RETENTION_DAYS,
      );
      if (removed > 0) {
        this.logger.log(
          `Purge das amostras de utilitários: ${removed} registro(s) removido(s) (retidos ${UTIL_SAMPLES_RETENTION_DAYS} dia(s)).`,
        );
      }
    } catch (error) {
      this.logger.warn(
        `Falha no purge das amostras de utilitários: ${String(error)}`,
      );
    }
  }

  /** Apaga da auditoria o que for mais antigo que a retenção configurada. */
  purgeAudit(): void {
    try {
      const raw = this.settings.get(AUDIT_RETENTION_SETTING_KEY);
      const days =
        raw === null || raw.trim() === '' ? AUDIT_RETENTION_DEFAULT_DAYS : raw;
      const removed = this.audit.purgeOlderThanDays(days);
      this.logger.log(
        `Purge da auditoria: ${removed} registro(s) removido(s) (retidos ${raw === null || raw.trim() === '' ? AUDIT_RETENTION_DEFAULT_DAYS : raw} dia(s)).`,
      );
      this.oplog.info(
        'audit',
        `purge auditoria: ${removed} registro(s) removido(s)`,
      );
    } catch (error) {
      this.logger.warn(`Falha no purge da auditoria: ${String(error)}`);
      this.oplog.warn('audit', `purge auditoria falhou: ${String(error)}`);
    }
  }

  private async tick(): Promise<void> {
    try {
      const now = new Date().toISOString();
      const due = this.schedules.pendingDue(now);

      for (const schedule of due) {
        const id = Number(schedule.id);
        const serviceName = String(schedule.environment_id);
        const action = String(schedule.action);
        // Autoria: mostra quem CRIOU o agendamento (cai em
        // 'resident-service' só nos antigos sem created_by).
        const scheduleActor =
          typeof schedule.created_by === 'string' && schedule.created_by.trim()
            ? schedule.created_by.trim()
            : 'resident-service';

        // Trava concorrente global: se qualquer deploy/rpo/dicionário em
        // andamento, adia agendamento
        if (this.rpo.isAnyBusy() || this.dictionary.isAnyBusy()) {
          const busy = [
            ...this.rpo.getBusyEnvironments(),
            ...this.dictionary.getBusyEnvironments(),
          ];
          const newTime = new Date(Date.now() + 5 * 60 * 1000).toISOString();
          this.schedules.postpone(id, newTime);
          this.logger.warn(
            `Agendamento #${id} adiado: operação em andamento para "${busy.join(', ')}". Reagendado para ${newTime}.`,
          );
          this.oplog.warn(
            'schedule',
            `agendamento #${id} (${action} em "${serviceName}") adiado: operação em andamento para "${busy.join(', ')}", reagendado para ${newTime}`,
          );
          this.audit.record({
            actor: scheduleActor,
            action: 'Execução de agendamento',
            target: serviceName,
            result: 'failure',
            detail: {
              scheduleId: id,
              action,
              reason: `Já existe uma operação em andamento (${busy.join(', ')}). Agendamento adiado para ${newTime}.`,
              postponed: true,
              busyEnvironments: busy,
            },
          });
          continue;
        }

        this.schedules.markRunning(id);
        this.logger.log(
          `Executando agendamento #${id}: ${action} em "${serviceName}".`,
        );
        this.oplog.info(
          'schedule',
          `executando agendamento #${id}: ${action} em "${serviceName}"`,
        );

        try {
          let outcome: { ok: boolean; detail: Record<string, unknown> };

          if (action === 'rpoDeploy') {
            let payload: {
              environmentId?: string;
              patchPath?: string;
              patchPaths?: string[];
              dictPaths?: string[];
              description?: string;
              restart?: boolean;
              applyOldProgram?: boolean;
              restartScope?: 'all' | 'separates';
              upddistr?: {
                jobService?: string;
                companies?: string[];
                environment?: string;
                target?: {
                  systemLoadDir?: string;
                  systemDir?: string;
                  appserverDir?: string;
                  startPathDir?: string;
                  jobIniPath?: string;
                  jobService?: string;
                  jobLogPath?: string;
                };
              };
            } = {};
            try {
              const raw =
                typeof schedule.payload === 'string' ? schedule.payload : '{}';
              payload = JSON.parse(raw) as {
                environmentId?: string;
                patchPath?: string;
                patchPaths?: string[];
                dictPaths?: string[];
                description?: string;
                restart?: boolean;
                applyOldProgram?: boolean;
                restartScope?: 'all' | 'separates';
                upddistr?: {
                  jobService?: string;
                  companies?: string[];
                  environment?: string;
                  target?: {
                    systemLoadDir?: string;
                    systemDir?: string;
                    appserverDir?: string;
                    startPathDir?: string;
                    jobIniPath?: string;
                    jobService?: string;
                    jobLogPath?: string;
                  };
                };
              };
            } catch {
              /* payload inválido: aplica com vazio, o serviço reporta erro */
            }
            const patchPaths: string[] =
              Array.isArray(payload.patchPaths) && payload.patchPaths.length > 0
                ? payload.patchPaths
                : payload.patchPath
                  ? [payload.patchPath]
                  : [];
            const dictPaths: string[] = Array.isArray(payload.dictPaths)
              ? payload.dictPaths.filter(
                  (p) => typeof p === 'string' && p.trim() !== '',
                )
              : [];
            const result = await this.rpo.deploy(
              payload.environmentId ?? serviceName,
              patchPaths,
              'resident-service',
              // Agendado é automático: sem tela para perguntar, então clona o
              // compila se divergente (comportamento histórico). Restart honra
              // a escolha do operador no agendamento (default true = histórico).
              // Dicionário (systemload) copiado igual ao deploy manual — os
              // paths são os selecionados no momento do agendamento.
              {
                restart: payload.restart !== false,
                confirmCloneCompila: true,
                dictPaths,
                restartScope: payload.restartScope,
                // Opção escolhida no agendamento (undefined = configuração salva).
                applyOldProgram:
                  typeof payload.applyOldProgram === 'boolean'
                    ? payload.applyOldProgram
                    : undefined,
                description:
                  typeof payload.description === 'string'
                    ? payload.description.slice(0, 500)
                    : '',
              },
            );
            outcome = {
              ok: result.ok,
              detail: {
                folder: result.folder,
                stamp: result.stamp,
                rolledBack: result.rolledBack ?? false,
                error: result.error,
              },
            };
            // Fase UPDDISTR encadeada: só após deploy OK, na mesma execução
            // (ordem garantida, sem segundo agendamento que possa correr fora
            // de ordem). Falha do deploy pula a fase; falha da fase derruba
            // o agendamento com o motivo no detail.
            if (result.ok && payload.upddistr) {
              try {
                const phase = await this.upddistr.runAfterDeploy(
                  payload.environmentId ?? serviceName,
                  dictPaths,
                  {
                    jobService: payload.upddistr.jobService,
                    companies: Array.isArray(payload.upddistr.companies)
                      ? payload.upddistr.companies.map(String)
                      : undefined,
                    environment: payload.upddistr.environment,
                    target: payload.upddistr.target,
                  },
                  'resident-service',
                );
                outcome.detail.upddistr = {
                  ok: phase.ok,
                  jobService: phase.jobService,
                  backupDir: phase.backupDir,
                  stamp: phase.runStamp ?? null,
                  markers: phase.runMarkers ?? [],
                  error: phase.error,
                };
                if (!phase.ok) {
                  outcome.ok = false;
                  outcome.detail.error = phase.error;
                }
              } catch (error) {
                outcome.ok = false;
                outcome.detail.upddistr = {
                  ok: false,
                  error: String(error),
                };
                outcome.detail.error = String(error);
              }
            }
          } else if (action === 'patch') {
            let payload: { patchPath?: string; targetPath?: string } = {};
            try {
              const raw =
                typeof schedule.payload === 'string' ? schedule.payload : '{}';
              payload = JSON.parse(raw) as {
                patchPath?: string;
                targetPath?: string;
              };
            } catch {
              /* payload inválido: aplica com vazio, o serviço reporta erro */
            }
            const result = await this.patch.apply(
              payload.patchPath ?? '',
              payload.targetPath ?? '',
            );
            outcome = {
              ok: result.ok,
              detail: {
                backupPath: result.backupPath,
                copied: result.copied?.length ?? 0,
                replaced: result.replaced?.length ?? 0,
                failed: result.failed,
              },
            };
          } else if (action === 'binary') {
            // Atualização de binários agendada (página Binários): o payload
            // traz o papel (appserver/dbaccess/lib) e o ZIP já enviado.
            let payload: { role?: string; zipPath?: string } = {};
            try {
              const raw =
                typeof schedule.payload === 'string' ? schedule.payload : '{}';
              payload = JSON.parse(raw) as { role?: string; zipPath?: string };
            } catch {
              /* payload inválido: aplica com vazio, o serviço reporta erro */
            }
            const result = await this.binaries.update(
              (payload.role as BinaryPageRole) ?? 'appserver',
              payload.zipPath ?? '',
              scheduleActor,
            );
            outcome = {
              ok: result.ok,
              detail: {
                role: result.role,
                zipName: result.zipName,
                targets: result.results.map((r) => ({
                  id: r.id,
                  ok: r.ok,
                  error: r.error,
                })),
                error: result.error,
              },
            };
          } else if (action === 'dictionaryRun') {
            let payload: {
              environmentId?: string;
              companies?: string[];
              jobService?: string;
            } = {};
            try {
              const raw =
                typeof schedule.payload === 'string' ? schedule.payload : '{}';
              payload = JSON.parse(raw) as {
                environmentId?: string;
                companies?: string[];
                jobService?: string;
              };
            } catch {
              /* payload inválido: aplica com vazio, o serviço reporta erro */
            }
            // O UPDDISTR agendado roda sobre o ambiente já preparado (a etapa
            // "Preparar" copia os arquivos para o StartPath e gera o backup
            // que o run exige como pré-cheque). Sem preparação prévia o run
            // falha com mensagem orientando a preparar primeiro.
            const result = await this.dictionary.run(
              payload.environmentId ?? serviceName,
              {
                companies: Array.isArray(payload.companies)
                  ? payload.companies.map(String)
                  : undefined,
                jobService: payload.jobService?.trim() || undefined,
                actor: 'resident-service',
              },
            );
            outcome = {
              ok: result.ok,
              detail: {
                markers: result.markers ?? [],
                stamp: result.stamp ?? null,
                error: result.error,
              },
            };
          } else {
            const result =
              action === 'start'
                ? await this.sc.start(serviceName)
                : action === 'stop'
                  ? await this.sc.stop(serviceName)
                  : await this.sc.restart(serviceName);
            outcome = {
              ok: result.found && result.state !== 'UNKNOWN',
              detail: {
                state: result.state,
                found: result.found,
                ...(result.already ? { already: true } : {}),
              },
            };
          }

          this.schedules.finish(
            id,
            outcome.ok ? 'done' : 'failed',
            outcome.detail,
          );
          this.oplog.log(
            outcome.ok ? 'INFO' : 'WARN',
            'schedule',
            `agendamento #${id} (${action} em "${serviceName}") concluído: ${outcome.ok ? 'ok' : 'falha'}`,
            outcome.detail,
          );
          this.audit.record({
            actor: scheduleActor,
            action: 'Execução de agendamento',
            target: serviceName,
            result: outcome.ok ? 'success' : 'failure',
            detail: { scheduleId: id, action, ...outcome.detail },
          });
        } catch (error) {
          this.schedules.finish(id, 'failed', {
            error: String(error),
          });
          this.oplog.error(
            'schedule',
            `agendamento #${id} (${action} em "${serviceName}") falhou com exceção`,
            {
              error: String(error),
              stack: error instanceof Error ? error.stack : undefined,
            },
          );
          this.audit.record({
            actor: scheduleActor,
            action: 'Execução de agendamento',
            target: serviceName,
            result: 'failure',
            detail: { scheduleId: id, action, reason: String(error) },
          });
        }
      }
    } catch (error) {
      this.logger.error(`Erro no ciclo do serviço residente: ${String(error)}`);
      this.oplog.error('daemon', 'erro no ciclo do residente', {
        error: String(error),
        stack: error instanceof Error ? error.stack : undefined,
      });
    }
  }

  onApplicationShutdown(): void {
    if (this.timer) {
      clearInterval(this.timer);
    }
    if (this.auditPurgeTimer) {
      clearInterval(this.auditPurgeTimer);
    }
    if (this.sampleTimer) {
      clearInterval(this.sampleTimer);
    }
    if (this.samplePruneTimer) {
      clearInterval(this.samplePruneTimer);
    }
    this.logger.log('Serviço residente parado.');
    this.oplog.info('daemon', 'residente parado');
  }
}
