import { Controller, Get, Logger } from '@nestjs/common';
import { MetricsService } from '../protheus/metrics.service';
import { ProtheusDiscoveryService } from '../protheus/discovery.service';
import { SettingsRepository } from '../persistence';

export interface MetricsServiceState {
  name: string;
  state: string;
  found: boolean;
}

export interface ProtheusDiskInfo {
  letter: string;
  label: string;
  pct: number | null;
  used: number;
  free: number;
  total: number;
}

/**
 * Métricas do servidor para leitura (papel viewer liberado: GET exige
 * só autenticação, vide `src/auth/roles.ts`).
 *
 * - CPU, memória e discos via `MetricsService` (campos `null` em falha).
 * - Serviços Protheus conhecidos reaproveitando o discovery/scan
 *   (nome + estado via `ScService`, sem netstat).
 * - Disco do Protheus identificado via SourcePath dos ambientes descobertos.
 */
@Controller('api/metrics')
export class MetricsController {
  private readonly logger = new Logger(MetricsController.name);

  /** Cache do descobrimento de serviços para o poll de métricas (a cada
   * 10s): varrer a árvore .ini + ler cada arquivo a cada poll era o maior
   * custo do dashboard. TTL de 15s (≈1,5 poll) — estado de serviço aparece
   * com no máximo ~25s de atraso, irrelevante para o card de métricas, e
   * single-flight evita varreduras duplicadas quando dois polls se
   * sobrepõem. Falha não cacheia. */
  private servicesCache: {
    at: number;
    promise: Promise<MetricsServiceState[]>;
  } | null = null;
  private static readonly SERVICES_TTL_MS = 15_000;

  constructor(
    private readonly metrics: MetricsService,
    private readonly discovery: ProtheusDiscoveryService,
    private readonly settings: SettingsRepository,
  ) {}

  @Get()
  async overview() {
    const [sys, services] = await Promise.all([
      this.metrics.getSystemMetrics(),
      this.safeServices(),
    ]);

    const protheusDisk = await this.getProtheusDisk(sys.disks);

    return {
      ok: true,
      collectedAt: new Date().toISOString(),
      cpu: sys.cpu,
      memory: sys.memory,
      disks: sys.disks,
      protheusDisk,
      services,
    };
  }

  private safeServices(): Promise<MetricsServiceState[]> {
    const now = Date.now();
    if (
      this.servicesCache &&
      now - this.servicesCache.at < MetricsController.SERVICES_TTL_MS
    ) {
      return this.servicesCache.promise;
    }
    const promise = this.discoverServices();
    this.servicesCache = { at: now, promise };
    return promise;
  }

  private async discoverServices(): Promise<MetricsServiceState[]> {
    // Mesmo conjunto do card "Serviços" do painel: bin + License + DBAccess + TSS.
    const paths = [
      this.settings.get('lastBinPath')?.trim(),
      this.settings.get('lastLicensePath')?.trim(),
      ...this.settings.dbaPaths(),
      ...this.settings.tssPaths(),
    ].filter((p): p is string => !!p);
    const seen = new Set<string>();
    const services: MetricsServiceState[] = [];
    let failed = false;
    for (const folder of [...new Set(paths)]) {
      try {
        const envs = await this.discovery.discoverFolder(folder);
        for (const env of envs) {
          const key = env.serviceName.toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          services.push({
            name: env.serviceName,
            state: env.state,
            found: env.isFound,
          });
        }
      } catch (error) {
        failed = true;
        this.logger.debug(
          `Falha ao listar serviços Protheus em "${folder}" nas métricas: ${String(error)}`,
        );
      }
    }
    // Falha não cacheia (a próxima chamada tenta de novo).
    if (failed) this.servicesCache = null;
    return services;
  }

  private async getProtheusDisk(
    disks: Array<{
      fs: string;
      mount: string;
      totalBytes: number;
      usedBytes: number;
      freeBytes: number;
      percentUsed: number;
    }> | null,
  ): Promise<ProtheusDiskInfo | null> {
    if (!disks?.length) return null;

    try {
      const binPath = this.settings.get('lastBinPath')?.trim();
      if (!binPath) return null;

      const envs = await this.discovery.discoverFolder(binPath);

      const sourcePaths: string[] = [];
      for (const env of envs) {
        if (env.kind === 'appserver') {
          for (const rpoEnv of env.rpoEnvironments) {
            if (rpoEnv.sourcePath) {
              const resolved = env.resolveFromBin(rpoEnv.sourcePath);
              sourcePaths.push(resolved);
            }
          }
        }
      }

      if (!sourcePaths.length) return null;

      const driveLetters = new Set<string>();
      for (const sp of sourcePaths) {
        const match = sp.match(/^([A-Za-z]):/);
        if (match) {
          driveLetters.add(match[1].toUpperCase() + ':');
        }
      }

      if (!driveLetters.size) return null;

      for (const letter of driveLetters) {
        const disk = disks.find(
          (d) =>
            d.fs?.toUpperCase().startsWith(letter) ||
            d.mount?.toUpperCase().startsWith(letter),
        );
        if (disk) {
          return {
            letter: disk.fs || letter,
            label: disk.mount || disk.fs || letter,
            pct: disk.percentUsed,
            used: disk.usedBytes,
            free: disk.freeBytes,
            total: disk.totalBytes,
          };
        }
      }

      const firstLetter = driveLetters.values().next().value;
      return {
        letter: firstLetter,
        label: firstLetter,
        pct: null,
        used: 0,
        free: 0,
        total: 0,
      };
    } catch (error) {
      this.logger.debug(
        `Falha ao identificar disco do Protheus: ${String(error)}`,
      );
      return null;
    }
  }
}
