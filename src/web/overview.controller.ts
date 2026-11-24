import { Controller, Get, Logger } from '@nestjs/common';
import { ProtheusDiscoveryService } from '../protheus/discovery.service';
import { RpoDeployService } from '../protheus/rpo-deploy.service';
import type { RpoSummary } from '../protheus/rpo-deploy.service';
import { SettingsRepository } from '../persistence';
import { runWithEnv } from '../persistence/env-context';
import { ENV_KEYS, type EnvKey } from '../persistence/env-settings';

/** Rótulo gravado em `envTag.<serviço>` (Fase 1) → etiqueta. */
const TAG_LABEL_TO_KEY: Record<string, EnvKey> = {
  Produção: 'prod',
  Homologação: 'hml',
  Desenvolvimento: 'dev',
};
const ENV_LABEL: Record<EnvKey, string> = {
  prod: 'Produção',
  hml: 'Homologação',
  dev: 'Desenvolvimento',
};

export interface OverviewService {
  name: string;
  kind: string;
  state: string;
  found: boolean;
}

export interface OverviewResult {
  ok: true;
  collectedAt: string;
  environments: OverviewEnvironment[];
}

export interface OverviewAlert {
  level: 'error' | 'warn' | 'info';
  message: string;
}

export interface OverviewEnvironment {
  key: EnvKey;
  label: string;
  /** Há pasta bin / ambiente de RPO ou serviço classificado nesta etiqueta. */
  configured: boolean;
  services: OverviewService[];
  running: number;
  stopped: number;
  rpo: RpoSummary | null;
  /** Comparação do RPO com o da Produção (só hml/dev). */
  rpoVsProd: 'same' | 'different' | 'unknown' | null;
  alerts: OverviewAlert[];
}

/**
 * Visão consolidada: um cartão por etiqueta (Produção / Homologação /
 * Desenvolvimento) com serviços, estado, RPO atual e alertas — o painel
 * principal junta a resposta deste servidor com a dos agentes.
 * Só leitura (GET: basta estar autenticado).
 */
@Controller('api/overview')
export class OverviewController {
  private readonly logger = new Logger(OverviewController.name);

  constructor(
    private readonly discovery: ProtheusDiscoveryService,
    private readonly rpo: RpoDeployService,
    private readonly settings: SettingsRepository,
  ) {}

  /** Cache curto (single-flight): o painel consulta a cada 10 s e a descoberta lê todos os .ini. */
  private cache: {
    at: number;
    promise: Promise<OverviewResult>;
  } | null = null;
  private static readonly TTL_MS = 8_000;

  @Get('environments')
  environments(): Promise<OverviewResult> {
    const now = Date.now();
    if (this.cache && now - this.cache.at < OverviewController.TTL_MS) {
      return this.cache.promise;
    }
    const promise = this.compute();
    this.cache = { at: now, promise };
    promise.catch(() => {
      this.cache = null;
    });
    return promise;
  }

  private async compute(): Promise<OverviewResult> {
    // Serviços descobertos por etiqueta (nas pastas PRÓPRIAS dela: campo
    // herdado de Produção não repete os serviços compartilhados).
    const discovered = new Map<
      string,
      { svc: OverviewService; from: EnvKey }
    >();
    const perTagConfigured = new Map<EnvKey, boolean>();
    for (const key of ENV_KEYS) {
      await runWithEnv(key, async () => {
        const eff = this.settings.forEnv(key);
        const own = (f: keyof typeof eff.inherit): boolean => !eff.inherit[f];
        const paths = [
          own('binPath') ? eff.binPath : '',
          own('licensePath') ? eff.licensePath : '',
          ...(own('dbaPaths') ? eff.dbaPaths : []),
          ...(own('tssPaths') ? eff.tssPaths : []),
        ]
          .map((p) => p.trim())
          .filter(Boolean);
        perTagConfigured.set(key, paths.length > 0 || !!eff.rpoEnv);
        for (const folder of [...new Set(paths)]) {
          try {
            const envs = await this.discovery.discoverFolder(folder);
            for (const e of envs) {
              const id = e.serviceName.toLowerCase();
              if (discovered.has(id)) continue;
              discovered.set(id, {
                from: key,
                svc: {
                  name: e.serviceName,
                  kind: String(e.kind),
                  state: String(e.state),
                  found: e.isFound,
                },
              });
            }
          } catch (error) {
            this.logger.debug(
              `Visão geral: falha ao listar serviços em "${folder}": ${String(error)}`,
            );
          }
        }
      });
    }

    // Etiqueta final do serviço: a classificação manual (envTag.*) manda;
    // sem ela, vale a etiqueta cujas pastas o descobriram.
    const byTag = new Map<EnvKey, OverviewService[]>(
      ENV_KEYS.map((k) => [k, []]),
    );
    for (const [id, { svc, from }] of discovered) {
      const manual =
        TAG_LABEL_TO_KEY[this.settings.get(`envTag.${svc.name}`) ?? ''];
      void id;
      byTag.get(manual ?? from)!.push(svc);
    }
    // Classificados que nenhuma pasta descobriu (ex.: pasta herdada) também contam.
    const environments: OverviewEnvironment[] = [];
    const rpoByTag = new Map<EnvKey, RpoSummary | null>();
    for (const key of ENV_KEYS) {
      const rpoEnv = this.settings.resolveEnv(key, 'rpoEnv');
      let summary: RpoSummary | null = null;
      if (rpoEnv) {
        try {
          summary = await runWithEnv(key, () =>
            this.rpo.getRpoSummary(rpoEnv, key === 'prod'),
          );
        } catch (error) {
          this.logger.debug(
            `Visão geral: falha ao resumir o RPO de ${key}: ${String(error)}`,
          );
        }
      }
      rpoByTag.set(key, summary);
    }
    const prodRpo = rpoByTag.get('prod') ?? null;
    for (const key of ENV_KEYS) {
      const services = (byTag.get(key) ?? []).sort((a, b) =>
        a.name.localeCompare(b.name, 'pt-BR'),
      );
      const running = services.filter((s) => s.state === 'RUNNING').length;
      const stopped = services.filter(
        (s) => s.found && s.state !== 'RUNNING',
      ).length;
      const rpo = rpoByTag.get(key) ?? null;
      let rpoVsProd: OverviewEnvironment['rpoVsProd'] = null;
      if (key !== 'prod' && rpo) {
        rpoVsProd =
          prodRpo && prodRpo.files.length
            ? sameRpo(prodRpo, rpo)
              ? 'same'
              : 'different'
            : 'unknown';
      }
      const alerts: OverviewAlert[] = [];
      if (stopped > 0) {
        alerts.push({
          level: 'error',
          message: `${stopped} serviço(s) parado(s): ${services
            .filter((s) => s.found && s.state !== 'RUNNING')
            .map((s) => s.name)
            .slice(0, 4)
            .join(', ')}${stopped > 4 ? '…' : ''}`,
        });
      }
      if (rpoVsProd === 'different') {
        alerts.push({
          level: 'warn',
          message:
            'RPO diferente da Produção — use Promover RPO para atualizar.',
        });
      }
      const configured =
        (perTagConfigured.get(key) ?? false) || services.length > 0;
      if (configured && !rpo && this.settings.resolveEnv(key, 'binPath')) {
        alerts.push({
          level: 'info',
          message: 'Ambiente de RPO não configurado em Patchs / Fontes.',
        });
      }
      environments.push({
        key,
        label: ENV_LABEL[key],
        configured,
        services,
        running,
        stopped,
        rpo,
        rpoVsProd,
        alerts,
      });
    }
    return {
      ok: true,
      collectedAt: new Date().toISOString(),
      environments,
    };
  }
}

/** Mesmos arquivos .rpo (nome + tamanho) nos dois lados. */
export function sameRpo(a: RpoSummary, b: RpoSummary): boolean {
  if (a.files.length !== b.files.length) return false;
  const sig = (s: RpoSummary): string =>
    s.files
      .map((f) => `${f.name.toLowerCase()}:${f.size}`)
      .sort()
      .join('|');
  return sig(a) === sig(b);
}
