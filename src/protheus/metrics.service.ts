import { Injectable, Logger } from '@nestjs/common';
import * as si from 'systeminformation';

export interface MetricsCpu {
  loadPercent: number | null;
  physicalCores: number | null;
  logicalCores: number | null;
}

export interface MetricsMemory {
  totalBytes: number | null;
  usedBytes: number | null;
  freeBytes: number | null;
  percentUsed: number | null;
}

export interface MetricsDisk {
  fs: string;
  mount: string;
  totalBytes: number;
  usedBytes: number;
  freeBytes: number;
  percentUsed: number;
}

export interface SystemMetrics {
  cpu: MetricsCpu | null;
  memory: MetricsMemory | null;
  disks: MetricsDisk[] | null;
}

/**
 * Coleta enxuta de métricas do servidor (CPU, memória e discos) via
 * `systeminformation` (dependência já existente).
 *
 * Cada seção é isolada em try/catch próprio: falha de coleta vira campo
 * `null` na resposta, nunca exceção (o endpoint nunca retorna 500 por
 * causa de coleta).
 */
@Injectable()
export class MetricsService {
  private readonly logger = new Logger(MetricsService.name);

  async getSystemMetrics(): Promise<SystemMetrics> {
    const [cpu, memory, disks] = await Promise.all([
      this.safeCpu(),
      this.safeMemory(),
      this.safeDisks(),
    ]);
    return { cpu, memory, disks };
  }

  private async safeCpu(): Promise<MetricsCpu | null> {
    try {
      const [load, cpu] = await Promise.all([si.currentLoad(), si.cpu()]);
      const loadPercent =
        typeof load?.currentLoad === 'number'
          ? Math.round(load.currentLoad * 10) / 10
          : null;
      return {
        loadPercent,
        physicalCores:
          typeof cpu?.physicalCores === 'number' ? cpu.physicalCores : null,
        logicalCores: typeof cpu?.cores === 'number' ? cpu.cores : null,
      };
    } catch (error) {
      this.logger.debug(`Falha ao coletar CPU: ${String(error)}`);
      return null;
    }
  }

  private async safeMemory(): Promise<MetricsMemory | null> {
    try {
      const mem = await si.mem();
      const total = typeof mem?.total === 'number' ? mem.total : NaN;
      const free =
        typeof mem?.available === 'number'
          ? mem.available
          : typeof mem?.free === 'number'
            ? mem.free
            : NaN;
      if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(free)) {
        return null;
      }
      const used = total - free;
      return {
        totalBytes: total,
        usedBytes: used,
        freeBytes: free,
        percentUsed: Math.round((used / total) * 100),
      };
    } catch (error) {
      this.logger.debug(`Falha ao coletar memória: ${String(error)}`);
      return null;
    }
  }

  private async safeDisks(): Promise<MetricsDisk[] | null> {
    try {
      const volumes = await si.fsSize();
      if (!Array.isArray(volumes)) return null;
      return volumes
        .filter((v) => typeof v?.size === 'number' && v.size > 0)
        .map((v) => {
          const total = v.size;
          const used = typeof v.used === 'number' ? v.used : 0;
          const free =
            typeof v.available === 'number' ? v.available : total - used;
          return {
            fs: String(v.fs ?? ''),
            mount: String(v.mount ?? ''),
            totalBytes: total,
            usedBytes: used,
            freeBytes: free,
            percentUsed:
              typeof v.use === 'number'
                ? Math.round(v.use)
                : Math.round((used / total) * 100),
          };
        });
    } catch (error) {
      this.logger.debug(`Falha ao coletar discos: ${String(error)}`);
      return null;
    }
  }
}
