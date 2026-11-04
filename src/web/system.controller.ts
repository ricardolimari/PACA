import { Controller, Get, Logger, Query } from '@nestjs/common';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import * as si from 'systeminformation';
import { pacaConfig } from '../config/paca.config';
import { ScService } from '../protheus/sc.service';
import {
  collectDiskUsage,
  type DiskUsageReport,
} from '../protheus/disk-retention';

@Controller('api/system')
export class SystemController {
  private readonly logger = new Logger(SystemController.name);
  private readonly startedAt = Date.now();
  private diskCache: {
    at: number;
    report: DiskUsageReport;
    work: DiskUsageReport | null;
  } | null = null;

  constructor(private readonly sc: ScService) {}

  /**
   * Quanto o PACA ocupa na pasta de dados e quanto resta no disco dela (cartão "Uso de disco" dos Utilitários).
   * A varredura das subpastas é cacheada por 60 s; `?refresh=1` força de novo.
   */
  @Get('disk-usage')
  diskUsage(@Query('refresh') refresh?: string) {
    const now = Date.now();
    if (
      !this.diskCache ||
      refresh === '1' ||
      now - this.diskCache.at > 60_000
    ) {
      this.diskCache = {
        at: now,
        report: collectDiskUsage(pacaConfig.dataDir),
        // pasta de trabalho em outro lugar (PACA_WORK_DIR): mostra o disco dela também
        work:
          pacaConfig.workDir !== pacaConfig.dataDir
            ? collectDiskUsage(pacaConfig.workDir)
            : null,
      };
    }
    return {
      ok: true,
      ...this.diskCache.report,
      work: this.diskCache.work,
    };
  }

  @Get()
  async overview() {
    try {
      const [os, cpu, mem, load, disks] = await Promise.all([
        si.osInfo(),
        si.cpu(),
        si.mem(),
        si.currentLoad(),
        si.fsSize(),
      ]);
      const time = si.time();

      const serviceState = await this.sc.query('PACA');

      let version = 'desconhecida';
      for (const candidate of [
        join(__dirname, '..', 'package.json'),
        join(__dirname, '..', '..', 'package.json'),
      ]) {
        if (existsSync(candidate)) {
          try {
            // eslint-disable-next-line @typescript-eslint/no-require-imports
            const pkg = require(candidate) as { version?: string };
            if (pkg.version) {
              version = pkg.version;
              break;
            }
          } catch {
            /* tenta o próximo candidato */
          }
        }
      }

      return {
        version,
        port: pacaConfig.port,
        serviceState,
        uptimeSeconds: Math.floor(time.uptime),
        processUptimeSeconds: Math.floor((Date.now() - this.startedAt) / 1000),
        hostname: os.hostname,
        platform: `${os.platform} ${os.arch} ${os.release}`,
        cpu: {
          model: cpu.brand,
          cores: cpu.cores,
          loadPercent: Math.round(load.currentLoad * 10) / 10,
        },
        memory: {
          totalGb: Math.round((mem.total / 1073741824) * 100) / 100,
          freeGb: Math.round((mem.available / 1073741824) * 100) / 100,
          percentUsed: Math.round(
            ((mem.total - mem.available) / mem.total) * 100,
          ),
        },
        disks: disks
          .filter((d) => d.size > 0)
          .map((d) => ({
            fs: d.fs,
            mount: d.mount,
            sizeGb: Math.round((d.size / 1073741824) * 100) / 100,
            usedGb: Math.round((d.used / 1073741824) * 100) / 100,
            percentUsed: Math.round(d.use ?? 0),
          })),
      };
    } catch (error) {
      this.logger.warn(
        `Falha ao coletar informações do sistema: ${String(error)}`,
      );
      return { ok: false, error: String(error) };
    }
  }
}
