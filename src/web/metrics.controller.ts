import { Controller, Get, Logger } from '@nestjs/common';
import { MetricsService } from '../protheus/metrics.service';
import { ProtheusDiscoveryService } from '../protheus/discovery.service';
import { SettingsRepository } from '../persistence';

export interface MetricsServiceState {
  name: string;
  state: string;
  found: boolean;
}

/**
 * Métricas do servidor para leitura (papel viewer liberado: GET exige
 * só autenticação, vide `src/auth/roles.ts`).
 *
 * - CPU, memória e discos via `MetricsService` (campos `null` em falha).
 * - Serviços Protheus conhecidos reaproveitando o discovery/scan
 *   (nome + estado via `ScService`, sem netstat).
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
    return {
      ok: true,
      collectedAt: new Date().toISOString(),
      cpu: sys.cpu,
      memory: sys.memory,
      disks: sys.disks,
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
    try {
      const binPath = this.settings.get('lastBinPath')?.trim();
      if (!binPath) return [];
      const envs = await this.discovery.discoverFolder(binPath);
      return envs.map((env) => ({
        name: env.serviceName,
        state: env.state,
        found: env.isFound,
      }));
    } catch (error) {
      this.logger.debug(
        `Falha ao listar serviços Protheus nas métricas: ${String(error)}`,
      );
      // Falha não cacheia: o próximo poll tenta de novo.
      this.servicesCache = null;
      return [];
    }
  }
}
