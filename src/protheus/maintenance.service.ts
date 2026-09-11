import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { ProtheusDiscoveryService } from './discovery.service';
import { ScService } from './sc.service';
import { AuditLogService, SettingsRepository } from '../persistence';

export interface ExclusiveSnapshotEntry {
  service: string;
  state: string;
  wasRunning: boolean;
}

export interface ExclusiveSnapshot {
  active: boolean;
  keepService: string;
  startedAt: string;
  actor: string;
  snapshot: ExclusiveSnapshotEntry[];
  stopped: string[];
  failed: Array<{ service: string; reason: string }>;
}

export interface ExclusiveResult {
  ok: boolean;
  active: boolean;
  keepService: string;
  stopped: string[];
  started?: string[];
  failed: Array<{ service: string; reason: string }>;
  snapshot: ExclusiveSnapshotEntry[];
  error?: string;
}

const SETTINGS_KEY = 'maintenance.exclusive';

/**
 * Modo Exclusivo: para TUDO exceto o serviço mantido (paralelo, padrão
 * bulk) e restaura exatamente a foto ao liberar.
 *
 * A foto (snapshot) persiste em `settings` para retomada manual via
 * `GET /api/maintenance/status` mesmo se o desligamento travar no meio.
 */
@Injectable()
export class MaintenanceService {
  private readonly logger = new Logger(MaintenanceService.name);

  constructor(
    private readonly discovery: ProtheusDiscoveryService,
    private readonly sc: ScService,
    private readonly settings: SettingsRepository,
    private readonly audit: AuditLogService,
  ) {}

  /** Foto atual (ativa ou última conhecida) para retomada manual. */
  status(): { active: boolean; snapshot: ExclusiveSnapshot | null } {
    const current = this.readSnapshot();
    return { active: current?.active ?? false, snapshot: current };
  }

  async setExclusive(
    on: boolean,
    keepServiceRaw: string | undefined,
    actor = 'web-ui',
  ): Promise<ExclusiveResult> {
    if (on) {
      return this.enable((keepServiceRaw ?? '').trim(), actor);
    }
    return this.disable(actor);
  }

  private async enable(
    keepService: string,
    actor: string,
  ): Promise<ExclusiveResult> {
    const current = this.readSnapshot();
    if (current?.active) {
      throw new BadRequestException(
        `Modo exclusivo já ativo desde ${current.startedAt} (mantido: ${current.keepService || '—'}). Libere antes de ativar de novo.`,
      );
    }
    const services = await this.listManagedServices();
    if (services.length === 0) {
      throw new BadRequestException(
        'Nenhum serviço Protheus encontrado — escaneie a pasta bin em Ambientes antes de ativar o modo exclusivo.',
      );
    }
    const keepLower = keepService.toLowerCase();
    if (keepService) {
      const known = services.some((s) => s.toLowerCase() === keepLower);
      if (!known) {
        throw new BadRequestException(
          `Serviço mantido "${keepService}" não encontrado entre os ${services.length} serviço(s) descobertos.`,
        );
      }
    }

    // Snapshot dos estados (quais rodando) antes de tocar em nada.
    const queries = await Promise.all(
      services.map(async (service) => {
        const q = await this.sc.query(service);
        return {
          service,
          state: q.found ? q.state : 'UNKNOWN',
          wasRunning: q.found && q.state === 'RUNNING',
        } as ExclusiveSnapshotEntry;
      }),
    );

    const toStop = queries
      .filter((q) => q.wasRunning && q.service.toLowerCase() !== keepLower)
      .map((q) => q.service);

    // Persiste a foto ANTES de parar (travou no meio => retomada manual).
    const snap: ExclusiveSnapshot = {
      active: true,
      keepService,
      startedAt: new Date().toISOString(),
      actor,
      snapshot: queries,
      stopped: [],
      failed: [],
    };
    this.writeSnapshot(snap);

    // Para tudo exceto o mantido, em paralelo (padrão bulk).
    const outcomes = await Promise.allSettled(
      toStop.map((service) => this.sc.stop(service)),
    );
    const stopped: string[] = [];
    const failed: Array<{ service: string; reason: string }> = [];
    outcomes.forEach((o, i) => {
      const service = toStop[i];
      if (o.status === 'fulfilled') {
        stopped.push(service);
      } else {
        failed.push({ service, reason: String(o.reason) });
      }
    });

    const updated: ExclusiveSnapshot = {
      ...snap,
      stopped,
      failed,
    };
    this.writeSnapshot(updated);

    this.audit.record({
      actor,
      action: 'maintenance.exclusive.on',
      target: keepService || '(nenhum mantido)',
      result: failed.length ? 'failure' : 'success',
      detail: {
        keepService,
        snapshot: queries,
        stopped,
        failed,
      },
    });
    this.logger.log(
      `Modo exclusivo ATIVADO por "${actor}" (mantido: "${keepService || '—'}"): ${stopped.length} parado(s), ${failed.length} falha(s).`,
    );

    return {
      ok: failed.length === 0,
      active: true,
      keepService,
      stopped,
      failed,
      snapshot: queries,
      error:
        failed.length > 0
          ? `Modo exclusivo parcial: ${failed.length} serviço(s) falharam — use GET /api/maintenance/status para retomada manual: ${failed.map((f) => f.service).join(', ')}.`
          : undefined,
    };
  }

  private async disable(actor: string): Promise<ExclusiveResult> {
    const current = this.readSnapshot();
    if (!current || !current.active) {
      throw new BadRequestException(
        'Nenhum modo exclusivo ativo — nada a liberar.',
      );
    }
    const keepLower = current.keepService.toLowerCase();
    // Restaura exatamente a foto: só quem estava rodando e foi parado.
    const toStart = current.snapshot
      .filter(
        (s) => s.wasRunning && s.service.toLowerCase() !== keepLower,
      )
      .map((s) => s.service);

    const outcomes = await Promise.allSettled(
      toStart.map((service) => this.sc.start(service)),
    );
    const started: string[] = [];
    const failed: Array<{ service: string; reason: string }> = [];
    outcomes.forEach((o, i) => {
      const service = toStart[i];
      if (o.status === 'fulfilled') {
        started.push(service);
      } else {
        failed.push({ service, reason: String(o.reason) });
      }
    });

    const closed: ExclusiveSnapshot = {
      ...current,
      active: false,
    };
    this.writeSnapshot(closed);

    this.audit.record({
      actor,
      action: 'maintenance.exclusive.off',
      target: current.keepService || '(nenhum mantido)',
      result: failed.length ? 'failure' : 'success',
      detail: {
        keepService: current.keepService,
        started,
        failed,
        snapshot: current.snapshot,
      },
    });
    this.logger.log(
      `Modo exclusivo LIBERADO por "${actor}": ${started.length} restaurado(s), ${failed.length} falha(s).`,
    );

    return {
      ok: failed.length === 0,
      active: false,
      keepService: current.keepService,
      stopped: current.stopped,
      started,
      failed,
      snapshot: current.snapshot,
      error:
        failed.length > 0
          ? `Liberação parcial: ${failed.length} serviço(s) não voltaram — retome manualmente: ${failed.map((f) => f.service).join(', ')}.`
          : undefined,
    };
  }

  /** Serviços gerenciados: varredura da última pasta bin configurada. */
  private async listManagedServices(): Promise<string[]> {
    const binPath = this.settings.get('lastBinPath')?.trim();
    if (!binPath) return [];
    try {
      const envs = await this.discovery.discoverFolder(binPath);
      const names = envs.map((e) => e.serviceName?.trim()).filter(Boolean);
      return [...new Set(names)];
    } catch {
      return [];
    }
  }

  private readSnapshot(): ExclusiveSnapshot | null {
    const raw = this.settings.get(SETTINGS_KEY);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as ExclusiveSnapshot;
    } catch {
      return null;
    }
  }

  private writeSnapshot(snap: ExclusiveSnapshot): void {
    this.settings.set(SETTINGS_KEY, JSON.stringify(snap));
  }
}
