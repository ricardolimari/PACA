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

  private async safeServices(): Promise<MetricsServiceState[]> {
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
      return [];
    }
  }
}
