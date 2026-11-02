import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ProtheusDiscoveryService } from './discovery.service';
import { ScService } from './sc.service';
import { AuditLogService, SettingsRepository } from '../persistence';

export interface ExclusiveSnapshotEntry {
  service: string;
  state: string;
  wasRunning: boolean;
}

export type ExclusiveRole = 'license' | 'dbaccess' | 'keep';

export interface BootstrappedEntry {
  service: string;
  role: ExclusiveRole;
  /** true = subiu por causa do modo exclusivo; false = já rodava. */
  startedByExclusive: boolean;
}

export interface ExclusiveSnapshot {
  active: boolean;
  keepService: string;
  startedAt: string;
  actor: string;
  snapshot: ExclusiveSnapshotEntry[];
  stopped: string[];
  started: string[];
  bootstrapped: BootstrappedEntry[];
  failed: Array<{ service: string; reason: string }>;
}

export interface ExclusiveResult {
  ok: boolean;
  active: boolean;
  keepService: string;
  stopped: string[];
  started?: string[];
  bootstrapped?: BootstrappedEntry[];
  failed: Array<{ service: string; reason: string }>;
  snapshot: ExclusiveSnapshotEntry[];
  error?: string;
}

const execFileAsync = promisify(execFile);

const SETTINGS_KEY = 'maintenance.exclusive';

/** Métricas de processo de um serviço gerenciado (uma amostra instantânea). */
export interface ProcessMetricEntry {
  serviceName: string;
  /** Estado do serviço Windows ('Running', 'Stopped', ...) ou 'NOT_FOUND'. */
  state: string;
  pid: number;
  /** Working set em bytes (0 quando parado/não encontrado). */
  memoryBytes: number;
  /** PercentProcessorTime da última amostra do perf (null = indisponível). */
  cpuPct: number | null;
}

/**
 * Modo Exclusivo como "estado desejado": ao ativar, para tudo que está
 * rodando fora do trio {License, DBAccess, appserver exclusivo} e garante
 * que os três do trio terminem RODANDO (sobe em sequência License →
 * DBAccess → exclusivo quem estiver parado; quem já roda não é tocado).
 *
 * A foto (snapshot) persiste em `settings` para retomada manual via
 * `GET /api/maintenance/status` mesmo se a operação travar no meio.
 *
 * LIBERAÇÃO (intencional, não muda): restaura exatamente a foto — inicia
 * só quem estava rodando e foi parado. Serviços que subiram SÓ por causa
 * do modo exclusivo (wasRunning=false no snapshot) SEGUEM RODANDO após
 * liberar; a liberação nunca para nada.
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

  /**
   * Estado real do modo exclusivo. A flag gravada é só intenção: se os serviços que o modo derrubou
   * já voltaram a rodar (botão Iniciar, "Iniciar todos", agendamento, services.msc), nada está
   * excluído e o modo é encerrado sozinho (auditado). Devolve também quem segue parado.
   */
  async reconcile(): Promise<{
    active: boolean;
    snapshot: ExclusiveSnapshot | null;
    pendingStopped: string[];
  }> {
    const current = this.readSnapshot();
    if (!current?.active) {
      return { active: false, snapshot: current, pendingStopped: [] };
    }
    const excluded = [
      ...new Set([...current.stopped, ...current.failed.map((f) => f.service)]),
    ];
    const states = await Promise.all(
      excluded.map(async (service) => {
        try {
          const q = await this.sc.query(service);
          return { service, running: q.found && q.state === 'RUNNING' };
        } catch {
          // sem resposta do SCM: não encerra por palpite
          return { service, running: false };
        }
      }),
    );
    const pendingStopped = states
      .filter((s) => !s.running)
      .map((s) => s.service);
    if (pendingStopped.length > 0) {
      return { active: true, snapshot: current, pendingStopped };
    }
    const closed: ExclusiveSnapshot = { ...current, active: false };
    this.writeSnapshot(closed);
    this.audit.record({
      actor: 'sistema',
      action: 'Modo exclusivo encerrado automaticamente',
      target: current.keepService || '(nenhum mantido)',
      result: 'success',
      detail: {
        motivo:
          'todos os serviços parados pelo modo exclusivo voltaram a rodar',
        servicos: excluded,
      },
    });
    this.logger.log(
      'Modo exclusivo encerrado automaticamente: nenhum serviço excluído segue parado.',
    );
    return { active: false, snapshot: closed, pendingStopped: [] };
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
    const current = (await this.reconcile()).snapshot;
    if (current?.active) {
      throw new BadRequestException(
        `Modo exclusivo já ativo desde ${current.startedAt} (mantido: ${current.keepService || '—'}). Libere antes de ativar de novo.`,
      );
    }
    const managed = await this.listManagedServices();
    const services = managed.all;
    if (services.length === 0) {
      throw new BadRequestException(
        'Nenhum serviço Protheus encontrado — escaneie a pasta bin em Ambientes antes de ativar o modo exclusivo.',
      );
    }
    if (!keepService) {
      throw new BadRequestException(
        'Informe o appserver exclusivo a manter (keepService é obrigatório).',
      );
    }
    const keepLower = keepService.toLowerCase();
    const known = services.some((s) => s.toLowerCase() === keepLower);
    if (!known) {
      throw new BadRequestException(
        `Serviço mantido "${keepService}" não encontrado entre os ${services.length} serviço(s) descobertos.`,
      );
    }

    // Trio desejado em ordem de subida: License → DBAccess → exclusivo.
    // (keep sobrescreve o papel se por acaso repetir um nome do trio.)
    const desiredByLower = new Map<string, BootstrappedEntry>();
    const pushDesired = (name: string | undefined, role: ExclusiveRole) => {
      const trimmed = (name ?? '').trim();
      if (!trimmed) return;
      desiredByLower.set(trimmed.toLowerCase(), {
        service: trimmed,
        role,
        startedByExclusive: false,
      });
    };
    pushDesired(managed.license, 'license');
    // Todos os DBAccess (master + slaves) ficam de pé — cada appserver
    // depende do seu middleware; parar um slave derrubaria o appserver dele.
    for (const dba of managed.dbaccess) pushDesired(dba, 'dbaccess');
    pushDesired(keepService, 'keep');

    // Snapshot dos estados (quais rodando) antes de tocar em nada.
    const queries = await Promise.all(
      services.map(async (service) => {
        const q = await this.sc.query(service);
        return {
          service,
          state: q.found ? q.state : 'UNKNOWN',
          wasRunning: q.found && q.state === 'RUNNING',
        };
      }),
    );

    const toStop = queries
      .filter(
        (q) => q.wasRunning && !desiredByLower.has(q.service.toLowerCase()),
      )
      .map((q) => q.service);

    // Trio parado que precisa subir (ordem License → DBAccess → keep).
    const byLower = new Map(queries.map((q) => [q.service.toLowerCase(), q]));
    const toBoot = [...desiredByLower.values()].filter((d) => {
      const q = byLower.get(d.service.toLowerCase());
      return q && !q.wasRunning;
    });

    // Persiste a foto ANTES de mexer (travou no meio => retomada manual).
    const snap: ExclusiveSnapshot = {
      active: true,
      keepService,
      startedAt: new Date().toISOString(),
      actor,
      snapshot: queries,
      stopped: [],
      started: [],
      bootstrapped: [...desiredByLower.values()],
      failed: [],
    };
    this.writeSnapshot(snap);

    // Para tudo fora do trio, em paralelo (padrão bulk).
    const stopOutcomes = await Promise.allSettled(
      toStop.map((service) => this.sc.stop(service)),
    );
    const stopped: string[] = [];
    const failed: Array<{ service: string; reason: string }> = [];
    stopOutcomes.forEach((o, i) => {
      const service = toStop[i];
      if (o.status === 'fulfilled') {
        stopped.push(service);
      } else {
        failed.push({ service, reason: String(o.reason) });
      }
    });

    // Sobe o trio que estava parado, em SEQUÊNCIA (ordem importa).
    const started: string[] = [];
    for (const d of toBoot) {
      try {
        await this.sc.start(d.service);
        started.push(d.service);
      } catch (err) {
        failed.push({ service: d.service, reason: String(err) });
      }
    }
    const bootstrapped: BootstrappedEntry[] = [...desiredByLower.values()].map(
      (d) => ({
        ...d,
        startedByExclusive: started.includes(d.service),
      }),
    );

    const updated: ExclusiveSnapshot = {
      ...snap,
      stopped,
      started,
      bootstrapped,
      failed,
    };
    this.writeSnapshot(updated);

    this.audit.record({
      actor,
      action: 'Ativação modo exclusivo',
      target: keepService || '(nenhum mantido)',
      result: failed.length ? 'failure' : 'success',
      detail: {
        keepService,
        snapshot: queries,
        stopped,
        started,
        failed,
        bootstrapped,
      },
    });
    this.logger.log(
      `Modo exclusivo ATIVADO por "${actor}" (mantido: "${keepService || '—'}"): ${stopped.length} parado(s), ${started.length} iniciado(s), ${failed.length} falha(s).`,
    );

    return {
      ok: failed.length === 0,
      active: true,
      keepService,
      stopped,
      started,
      bootstrapped,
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
    const keepLower = (current.keepService ?? '').toLowerCase();
    // Restaura exatamente a foto: só quem estava rodando e foi parado.
    // INTENCIONAL: serviços que subiram SÓ por causa do modo exclusivo
    // (wasRunning=false no snapshot — License/DBAccess/exclusivo
    // bootstrapped) seguem rodando; a liberação nunca para nada.
    const entries = Array.isArray(current.snapshot) ? current.snapshot : [];
    const toStart = entries
      .filter((s) => s.wasRunning && s.service.toLowerCase() !== keepLower)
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
      action: 'Desativação modo exclusivo',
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

  /**
   * Conjunto completo de serviços gerenciados: appservers da última pasta
   * bin + License (via `lastLicensePath`) + DBAccess (via `lastDbaPath`).
   * Caminhos de License/DBAccess vazios ou ilegíveis são pulados sem
   * falhar (cliente pode não usar).
   */
  private async listManagedServices(): Promise<{
    all: string[];
    license?: string;
    dbaccess: string[];
  }> {
    const binPath = this.settings.get('lastBinPath')?.trim();
    let appservers: string[] = [];
    if (binPath) {
      try {
        const envs = await this.discovery.discoverFolder(binPath);
        const names = envs.map((e) => e.serviceName?.trim()).filter(Boolean);
        appservers = [...new Set(names)];
      } catch {
        appservers = [];
      }
    }
    const license = await this.discoverSpecialName(
      'license',
      this.settings.get('lastLicensePath')?.trim(),
    );
    const dbaccess: string[] = [];
    for (const dbaPath of this.settings.dbaPaths()) {
      const name = await this.discoverSpecialName('dbaccess', dbaPath);
      if (name) dbaccess.push(name);
    }
    // União dedupada (case-insensitive), preservando a primeira grafia.
    const seen = new Set<string>();
    const all: string[] = [];
    for (const name of [
      ...appservers,
      ...(license ? [license] : []),
      ...dbaccess,
    ]) {
      const lower = name.toLowerCase();
      if (!seen.has(lower)) {
        seen.add(lower);
        all.push(name);
      }
    }
    return { all, license, dbaccess };
  }

  /**
   * Métricas instantâneas de processo de TODOS os serviços gerenciados
   * (appservers + License + DBAccess) com UMA única chamada PowerShell por
   * tick: Win32_Service (estado/pid) com join no contador de performance de
   * processo (working set + %CPU). Serviço parado ou não encontrado volta
   * com pid/memória zerados e `state` correspondente — nunca lança por
   * falha de um serviço individual.
   */
  async snapshotProcessMetrics(): Promise<ProcessMetricEntry[]> {
    const managed = await this.listManagedServices();
    const names = managed.all;
    if (names.length === 0) return [];
    const literal =
      '@(' + names.map((n) => `'${n.replace(/'/g, "''")}'`).join(',') + ')';
    const script =
      `$names = ${literal}; ` +
      `$perf = @{}; ` +
      `Get-Process -ErrorAction SilentlyContinue | ForEach-Object { $perf[[int]$_.Id] = $_ }; ` +
      `Get-CimInstance Win32_Service -ErrorAction SilentlyContinue | Where-Object { $names -contains $_.Name } | ForEach-Object { ` +
      `  $ws = 0; $cpu = ''; ` +
      `  $p = $perf[[int]$_.ProcessId]; ` +
      `  if ($p) { $ws = [long]$p.WorkingSet64; $cpu = [string][int]$p.CPU }; ` +
      `  Write-Output ($_.Name + '|' + $_.State + '|' + [int]$_.ProcessId + '|' + $ws + '|' + $cpu) ` +
      `}`;
    const seen = new Map<string, ProcessMetricEntry>();
    try {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; ' + script,
        ],
        { timeout: 30_000, windowsHide: true },
      );
      for (const line of stdout.split(/\r?\n/)) {
        const parts = line.split('|');
        if (parts.length < 5) continue;
        const [name, state, pidRaw, wsRaw, cpuRaw] = parts;
        const trimmed = (name ?? '').trim();
        if (!trimmed) continue;
        const cpu = Number((cpuRaw ?? '').trim());
        seen.set(trimmed.toLowerCase(), {
          serviceName: trimmed,
          state: (state ?? '').trim() || 'UNKNOWN',
          pid: Number((pidRaw ?? '').trim()) || 0,
          memoryBytes: Number((wsRaw ?? '').trim()) || 0,
          cpuPct:
            Number.isFinite(cpu) && (cpuRaw ?? '').trim() !== '' ? cpu : null,
        });
      }
    } catch (error) {
      this.logger.warn(
        `snapshotProcessMetrics: PowerShell falhou (${String(error)}) — serviços voltam sem métricas.`,
      );
    }
    // Quem não apareceu na saída: serviço parado (Win32_Service não lista
    // processo) ou não registrado — devolve zerado, sem erro.
    return names.map((name) => {
      const found = seen.get(name.toLowerCase());
      if (found) return found;
      return {
        serviceName: name,
        state: 'NOT_FOUND',
        pid: 0,
        memoryBytes: 0,
        cpuPct: null,
      };
    });
  }

  private async discoverSpecialName(
    kind: 'license' | 'dbaccess',
    rootPath: string | undefined | null,
  ): Promise<string | undefined> {
    const trimmed = (rootPath ?? '').trim();
    if (!trimmed) return undefined;
    try {
      const env = await this.discovery.discoverSpecial(kind, trimmed);
      const name = env?.serviceName?.trim();
      return name || undefined;
    } catch {
      return undefined;
    }
  }

  private readSnapshot(): ExclusiveSnapshot | null {
    const raw = this.settings.get(SETTINGS_KEY);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as Partial<ExclusiveSnapshot>;
      // Defensivo: snapshots antigos não têm `started`/`bootstrapped`.
      return {
        active: parsed.active ?? false,
        keepService: parsed.keepService ?? '',
        startedAt: parsed.startedAt ?? '',
        actor: parsed.actor ?? '',
        snapshot: Array.isArray(parsed.snapshot) ? parsed.snapshot : [],
        stopped: Array.isArray(parsed.stopped) ? parsed.stopped : [],
        started: Array.isArray(parsed.started) ? parsed.started : [],
        bootstrapped: Array.isArray(parsed.bootstrapped)
          ? parsed.bootstrapped
          : [],
        failed: Array.isArray(parsed.failed) ? parsed.failed : [],
      };
    } catch {
      return null;
    }
  }

  private writeSnapshot(snap: ExclusiveSnapshot): void {
    this.settings.set(SETTINGS_KEY, JSON.stringify(snap));
  }
}
