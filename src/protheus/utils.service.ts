import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { hostname } from 'node:os';
import { createConnection } from 'node:net';
import { mkdir, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { ProtheusDiscoveryService } from './discovery.service';
import { IniFile } from './ini-file';
import {
  decodeIniBuffer,
  dominantEol,
  iniBackupsDir,
  pruneIniBackups,
  recordIniBackupIndex,
  withIniLock,
  writeIniAtomic,
  type IniExpectedKey,
} from './ini-io';
import type { ProtheusEnvironment } from './protheus-environment';
import { MaintenanceService } from './maintenance.service';
import {
  AuditLogService,
  SettingsRepository,
  UtilSamplesRepository,
  type UtilSampleRow,
} from '../persistence';

const execFileAsync = promisify(execFile);

/** Artigo TOTVS "Lentidão no Protheus 12" — fonte de todas as verificações. */
export const TOTVS_DOCS_URL =
  'https://centraldeatendimento.totvs.com/hc/pt-br/articles/360017515552';
/** Documentação do SCPing (utilitário de diagnóstico de conexão Smartclient). */
export const SCPING_DOCS_URL =
  'https://tdn.totvs.com/display/public/PROT/SCPing';
/** TDN — chave DebugThreadUsedMemory ([General], item 2.6 do artigo de lentidão). */
export const DEBUG_MEMORY_DOCS_URL =
  'https://tdn.totvs.com/display/tec/DebugThreadUsedMemory';
/** TDN — SCPing / seção [NetTest] (item 2.4 do artigo de lentidão). */
export const NETTEST_DOCS_URL = 'https://tdn.totvs.com/display/tec/SCPing';
/** Aviso fixo do toggles [NetTest]: o alerta é por execução do Smartclient. */
export const NETTEST_NOTE =
  'O alerta aparece 1 vez por execução do Smartclient e grava totvssmartclient_nettest*.log na pasta temp da estação.';

/** GUID oficial do plano de energia "Alto Desempenho" do Windows. */
export const HIGH_PERFORMANCE_GUID =
  '8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c';

/** Limiar oficial TOTVS (item 2.10): mais de 6000 arquivos na pasta system degradam. */
export const SYSTEM_FILES_WARN_THRESHOLD = 6000;

/** Arquivos tocados há menos de 15 minutos não são apagados (sessão em uso). */
export const CLEANUP_GRACE_MS = 15 * 60 * 1000;

/** Máximo de arquivos devolvidos no preview (contagem total continua correta). */
export const CLEANUP_FILE_CAP = 500;

/** Padrões limpáveis do artigo TOTVS 2.10 (case-insensitive). */
export const CLEANUP_PATTERNS = [
  '*.tmp',
  'sc*.log',
  'sc*.dtc',
  'sc*.cdx',
  'sc*',
] as const;

const LATENCY_SAMPLES = 3;
const LATENCY_TIMEOUT_MS = 2000;
/** Limiar oficial TOTVS (item 2.4): latência de conexão acima de 40ms degrada. */
const LATENCY_WARN_MS = 40;

export type CheckupStatus = 'ok' | 'warn' | 'critical';
export type CheckupFixAction =
  | 'high-performance'
  | 'defender-exclusions'
  | 'system-cleanup'
  | null;

export interface CheckupItem {
  id: string;
  title: string;
  status: CheckupStatus;
  detail: string;
  docsUrl: string;
  fixAction: CheckupFixAction;
  /** Contexto legível por máquina para os botões de correção da UI. */
  data?: Record<string, unknown>;
}

export interface CheckupReport {
  ok: true;
  generatedAt: string;
  hostname: string;
  results: CheckupItem[];
}

export interface CleanupFile {
  name: string;
  size: number;
  mtime: string;
  pattern: string;
}

export interface CleanupPatternTotal {
  pattern: string;
  count: number;
  bytes: number;
}

export interface CleanupPreview {
  ok: true;
  path: string;
  totalFiles: number;
  totalBytes: number;
  byPattern: CleanupPatternTotal[];
  files: CleanupFile[];
}

export interface CleanupResult {
  ok: boolean;
  path: string;
  removed: number;
  bytes: number;
  skipped: number;
  skippedFiles: string[];
  failed: Array<{ file: string; error: string }>;
  durationMs: number;
}

interface CleanupFileInternal extends CleanupFile {
  mtimeMs: number;
}

// -------------------------------------------- toggles de diagnóstico .ini

export interface IniToggleEnvironmentState {
  name: string;
  ixblog: boolean;
}

export interface IniToggleNetTestState {
  enabled: boolean;
  latencyWarning?: number;
  pingInterval?: number;
}

export interface IniToggleServer {
  serviceName: string;
  iniPath: string;
  environments: IniToggleEnvironmentState[];
  debugThreadUsedMemory: boolean;
  netTest: IniToggleNetTestState;
  error?: string;
}

export interface TogglesReport {
  ok: true;
  generatedAt: string;
  /** Mais de um appserver → recomendação de habilitar em todos (balanceamento). */
  balanced: boolean;
  servers: IniToggleServer[];
}

export interface IniToggleResult {
  ok: true;
  already?: boolean;
  serviceName: string;
  enabled: boolean;
  /** true quando a chave só passa a valer após restart do appserver. */
  restartRequired?: boolean;
  restartMessage?: string;
  environment?: string;
  note?: string;
  docUrl: string;
}

/** Operação cirúrgica de chave de .ini: grava, grava-só-se-ausente ou remove. */
interface IniKeyOp {
  key: string;
  /** null remove a linha da chave. */
  value: string | null;
  /** true = só escreve quando a chave está ausente (não sobrescreve custom). */
  onlyIfAbsent?: boolean;
}

interface SurgicalIniResult {
  sectionFound: boolean;
  changed: boolean;
  content: string;
  expected: IniExpectedKey[];
}

// -------------------------------------- histórico de amostras (Fase 3)

export interface UtilHistoryPoint {
  /** ISO UTC da amostra. */
  t: string;
  /** ms (latência) ou bytes (memória); -1 = medição falhou. */
  v: number;
  /** Mensagem de erro quando v < 0. */
  err: string | null;
}

export interface UtilHistorySeries {
  target: string;
  points: UtilHistoryPoint[];
  last: { v: number; t: string } | null;
  /** `extra` parseado da última amostra (ex.: { pid, cpuPct, stopped }). */
  lastExtra: Record<string, unknown> | null;
  /** Média só das amostras com sucesso (v >= 0). */
  avg: number | null;
  p95: number | null;
  max: number | null;
  /** Quantidade de amostras que falharam (v < 0). */
  fails: number;
}

export interface UtilHistoryReport {
  ok: true;
  kind: 'latency' | 'memory';
  minutes: number;
  generatedAt: string;
  targets: UtilHistorySeries[];
}

const INI_SECTION_HEADER_RE = /^\s*\[(.+)\]\s*$/;
const INI_KEY_LINE_RE = /^(\s*)([A-Za-z0-9_.\-]+)(\s*=\s*)(.*)$/;

/**
 * Reescrita cirúrgica de chaves numa seção de `.ini` (mesmo estilo de
 * `rewriteIniValue` do rpo-deploy): só toca as linhas das chaves alvo,
 * preservando o restante do arquivo linha a linha e o EOL dominante.
 * `value: null` remove a linha; `onlyIfAbsent` não sobrescreve custom.
 */
export function surgicalSetKeys(
  content: string,
  sectionName: string,
  ops: IniKeyOp[],
  createSection: boolean,
): SurgicalIniResult {
  const eol = dominantEol(content);
  const lines = content.split(/\r?\n/);
  const target = sectionName.trim().toLowerCase();
  const expected: IniExpectedKey[] = [];
  let headerIdx = -1;
  let endIdx = lines.length;
  let label = sectionName.trim();
  for (let i = 0; i < lines.length; i++) {
    const header = INI_SECTION_HEADER_RE.exec(lines[i]);
    if (!header) continue;
    if (headerIdx >= 0) {
      endIdx = i;
      break;
    }
    if (header[1].trim().toLowerCase() === target) {
      headerIdx = i;
      label = header[1].trim();
    }
  }
  if (headerIdx < 0) {
    const adds = ops.filter((op) => op.value !== null);
    if (!createSection || adds.length === 0) {
      return { sectionFound: false, changed: false, content, expected };
    }
    const out = [...lines];
    while (out.length > 0 && out[out.length - 1].trim() === '') out.pop();
    out.push(`[${label}]`);
    for (const op of adds) {
      out.push(`${op.key}=${op.value ?? ''}`);
      expected.push({ section: label, key: op.key, value: op.value ?? '' });
    }
    out.push('');
    return { sectionFound: true, changed: true, content: out.join(eol), expected };
  }
  const pending = new Map(ops.map((op) => [op.key.toLowerCase(), op]));
  const out: string[] = [];
  let changed = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (i > headerIdx && i < endIdx) {
      const match = INI_KEY_LINE_RE.exec(line);
      const op = match ? pending.get(match[2].toLowerCase()) : undefined;
      if (match && op) {
        pending.delete(match[2].toLowerCase());
        if (op.value === null) {
          changed = true;
          continue; // linha removida
        }
        if (match[4].trim() !== op.value) {
          if (op.onlyIfAbsent) {
            out.push(line); // valor custom presente: preserva
          } else {
            changed = true;
            out.push(`${match[1]}${match[2]}${match[3]}${op.value}`);
            expected.push({ section: label, key: match[2], value: op.value });
          }
        } else {
          out.push(line); // já está como o desejado
        }
        continue;
      }
    }
    out.push(line);
  }
  const inserts = [...pending.values()].filter((op) => op.value !== null);
  if (inserts.length > 0) {
    changed = true;
    let pos = endIdx;
    // Insere antes das linhas em branco no fim da seção (se houver).
    while (pos - 1 > headerIdx && out[pos - 1].trim() === '') pos--;
    out.splice(
      pos,
      0,
      ...inserts.map((op) => `${op.key}=${op.value ?? ''}`),
    );
    for (const op of inserts) {
      expected.push({ section: label, key: op.key, value: op.value ?? '' });
    }
  }
  return {
    sectionFound: true,
    changed,
    content: changed ? out.join(eol) : content,
    expected,
  };
}

/** Classifica um arquivo pelos padrões limpáveis (case-insensitive). */
export function cleanupPatternOf(name: string): string | null {
  const lower = name.toLowerCase();
  for (const pattern of CLEANUP_PATTERNS) {
    switch (pattern) {
      case '*.tmp':
        if (lower.endsWith('.tmp')) return pattern;
        break;
      case 'sc*.log':
        if (lower.startsWith('sc') && lower.endsWith('.log')) return pattern;
        break;
      case 'sc*.dtc':
        if (lower.startsWith('sc') && lower.endsWith('.dtc')) return pattern;
        break;
      case 'sc*.cdx':
        if (lower.startsWith('sc') && lower.endsWith('.cdx')) return pattern;
        break;
      case 'sc*':
        if (lower.startsWith('sc') && !lower.includes('.')) return pattern;
        break;
    }
  }
  return null;
}

/** Valida forma de caminho Windows: letra de drive (C:\...) ou UNC (\\servidor\...). */
export function isValidWindowsPath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\');
}

/** Valida/normaliza um caminho Windows vindo da requisição (400 quando inválido). */
export function validateWindowsPathInput(
  value: unknown,
  label = 'caminho',
): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new BadRequestException(`Informe "${label}" com um caminho válido.`);
  }
  const path = value.trim();
  if (!isValidWindowsPath(path)) {
    throw new BadRequestException(
      `${label} inválido: "${path}" — informe uma letra de unidade (ex.: C:\\dados) ou um caminho de rede (\\\\servidor\\pasta).`,
    );
  }
  return path;
}

/** Valida/normaliza uma letra de unidade vinda da requisição (A-Z). */
export function validateDriveLetter(value: unknown): string {
  const letter = String(value ?? '').trim().toUpperCase();
  if (!/^[A-Z]$/.test(letter)) {
    throw new BadRequestException(
      `Informe "drive" com uma única letra de unidade (ex.: E).`,
    );
  }
  return letter;
}

/** Normaliza caminho para comparação: minúsculas, barra única, sem trailing slash. */
function normalizeWinPath(path: string): string {
  return path
    .trim()
    .replace(/\//g, '\\')
    .replace(/\\+$/, '')
    .toLowerCase();
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function stripOuterQuotes(value: string): string {
  let v = value.trim();
  if (
    (v.startsWith('"') && v.endsWith('"') && v.length >= 2) ||
    (v.startsWith("'") && v.endsWith("'") && v.length >= 2)
  ) {
    v = v.slice(1, -1).trim();
  }
  return v;
}

/** Interpreta um valor de flag de .ini: 1/true/on/yes ligam, resto desliga. */
function truthyIniFlag(value: string | undefined): boolean {
  const raw = String(value ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'on' || raw === 'yes';
}

function median(values: number[]): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Utilitários de diagnóstico e performance do artigo TOTVS "Lentidão no
 * Protheus 12": checkup de performance (12 verificações), limpeza da pasta
 * system (arquivos temporários sc* e *.tmp), plano de energia Alto Desempenho,
 * exclusões do Defender e indexação de disco.
 */
@Injectable()
export class UtilsService {
  private readonly logger = new Logger(UtilsService.name);

  constructor(
    private readonly discovery: ProtheusDiscoveryService,
    private readonly settings: SettingsRepository,
    private readonly audit: AuditLogService,
    private readonly samples: UtilSamplesRepository,
    private readonly maintenance: MaintenanceService,
  ) {}

  // ------------------------------------------------------------- checkup

  /**
   * Executa todas as verificações em paralelo. Nenhuma verificação individual
   * rejeita — falha vira item crítico "não foi possível verificar".
   */
  async getCheckup(): Promise<CheckupReport> {
    const envs = await this.discoveredEnvironments();
    const [licenseIni, dbaccessIni] = await Promise.all([
      this.loadSpecialIni('license', 'lastLicensePath'),
      this.loadSpecialIni('dbaccess', 'lastDbaPath'),
    ]);
    const checks: Array<{
      id: string;
      title: string;
      docsUrl: string;
      run: () => Promise<Partial<CheckupItem>>;
    }> = [
      {
        id: 'system-files',
        title: 'Arquivos temporários na pasta system',
        docsUrl: TOTVS_DOCS_URL,
        run: () => this.checkSystemFiles(envs),
      },
      {
        id: 'power-plan',
        title: 'Plano de energia do servidor',
        docsUrl: TOTVS_DOCS_URL,
        run: () => this.checkPowerPlan(),
      },
      {
        id: 'disk-indexing',
        title: 'Indexação de disco',
        docsUrl: TOTVS_DOCS_URL,
        run: () => this.checkDiskIndexing(envs),
      },
      {
        id: 'defender-exclusions',
        title: 'Exclusões do antivírus (Defender)',
        docsUrl: TOTVS_DOCS_URL,
        run: () => this.checkDefenderExclusions(envs),
      },
      {
        id: 'showstatus',
        title: 'ShowStatus no License Server',
        docsUrl: TOTVS_DOCS_URL,
        run: () => this.checkShowStatus(licenseIni),
      },
      {
        id: 'traceindex',
        title: 'TraceIndex no DBAccess',
        docsUrl: TOTVS_DOCS_URL,
        run: () => this.checkTraceIndex(dbaccessIni),
      },
      {
        id: 'index-monitor',
        title: 'Monitor de índices no DBAccess',
        docsUrl: TOTVS_DOCS_URL,
        run: () => this.checkIndexMonitor(dbaccessIni),
      },
      {
        id: 'appserver-cohesion',
        title: 'RootPath único entre appservers',
        docsUrl: TOTVS_DOCS_URL,
        run: () => this.checkAppserverCohesion(envs),
      },
      {
        id: 'dbaccess-colocation',
        title: 'DBAccess na máquina do banco',
        docsUrl: TOTVS_DOCS_URL,
        run: () => this.checkDbaccessColocation(dbaccessIni),
      },
      {
        id: 'latency',
        title: 'Latência de conexão TCP',
        docsUrl: TOTVS_DOCS_URL,
        run: () => this.checkLatency(envs),
      },
      {
        id: 'versions',
        title: 'Versão dos binários dos serviços',
        docsUrl: TOTVS_DOCS_URL,
        run: () => this.checkVersions(envs),
      },
      {
        id: 'smartclient-advice',
        title: 'Smartclient no desktop do usuário',
        docsUrl: SCPING_DOCS_URL,
        run: async () => ({
          status: 'ok',
          detail:
            'Sempre execute o Smartclient instalado localmente na estação do usuário — executar por compartilhamento de rede degrada a inicialização e o uso diário. O utilitário SCPing ajuda a medir o tempo de conexão.',
          fixAction: null,
        }),
      },
    ];
    const results = await Promise.all(
      checks.map((check) => this.safeCheck(check)),
    );
    return {
      ok: true,
      generatedAt: new Date().toISOString(),
      hostname: hostname(),
      results,
    };
  }

  /** Roda uma verificação sem nunca rejeitar (falha vira item crítico). */
  private async safeCheck(check: {
    id: string;
    title: string;
    docsUrl: string;
    run: () => Promise<Partial<CheckupItem>>;
  }): Promise<CheckupItem> {
    try {
      const partial = await check.run();
      return {
        id: check.id,
        title: check.title,
        docsUrl: check.docsUrl,
        status: partial.status ?? 'ok',
        detail: partial.detail ?? '',
        fixAction: partial.fixAction ?? null,
        ...(partial.data ? { data: partial.data } : {}),
      };
    } catch (error) {
      return {
        id: check.id,
        title: check.title,
        docsUrl: check.docsUrl,
        status: 'critical',
        detail: `não foi possível verificar: ${errorMessage(error)}`,
        fixAction: null,
      };
    }
  }

  /** Item 2.10: mais de 6000 arquivos na pasta system degradam o ambiente. */
  private async checkSystemFiles(
    envs: ProtheusEnvironment[],
  ): Promise<Partial<CheckupItem>> {
    const seen = new Set<string>();
    const rows: Array<{
      serviceName: string;
      rootPath: string;
      systemPath: string;
      exists: boolean;
      files: number;
      cleanable: number;
      cleanableBytes: number;
    }> = [];
    for (const env of envs) {
      const rootPath = this.rootPathOfEnv(env);
      if (!rootPath) continue;
      const key = normalizeWinPath(rootPath);
      if (seen.has(key)) continue;
      seen.add(key);
      const systemPath = join(rootPath, 'system');
      let dirents;
      try {
        dirents = await readdir(systemPath, { withFileTypes: true });
      } catch {
        rows.push({
          serviceName: env.serviceName,
          rootPath,
          systemPath,
          exists: false,
          files: 0,
          cleanable: 0,
          cleanableBytes: 0,
        });
        continue;
      }
      const fileNames = dirents.filter((d) => d.isFile()).map((d) => d.name);
      let cleanable = 0;
      let cleanableBytes = 0;
      for (const name of fileNames) {
        if (!cleanupPatternOf(name)) continue;
        cleanable += 1;
        try {
          const info = await stat(join(systemPath, name));
          cleanableBytes += info.size;
        } catch {
          /* arquivo sumiu entre readdir e stat: conta sem bytes */
        }
      }
      rows.push({
        serviceName: env.serviceName,
        rootPath,
        systemPath,
        exists: true,
        files: fileNames.length,
        cleanable,
        cleanableBytes,
      });
    }
    if (rows.length === 0) {
      return {
        status: 'ok',
        detail:
          'Nenhum ambiente com RootPath escaneado — escaneie a pasta bin em Ambientes para habilitar esta verificação.',
        fixAction: null,
      };
    }
    const overThreshold = rows.filter(
      (r) => r.exists && r.files > SYSTEM_FILES_WARN_THRESHOLD,
    );
    const lines = rows.map((r) =>
      r.exists
        ? `${r.systemPath}: ${r.files} arquivo(s) — ${r.cleanable} temporário(s) limpável(is) (${formatBytes(
            r.cleanableBytes,
          )})`
        : `${r.rootPath}: pasta system não encontrada`,
    );
    if (overThreshold.length > 0) {
      return {
        status: 'warn',
        detail:
          `${overThreshold.length} pasta(s) system acima do limite TOTVS de ${SYSTEM_FILES_WARN_THRESHOLD} arquivos — ` +
          `arquivos temporários acumulados degradam a inicialização e o uso diário. ` +
          lines.join(' | '),
        fixAction: 'system-cleanup',
        data: { paths: rows },
      };
    }
    return {
      status: 'ok',
      detail: `Todas as pastas system abaixo do limite TOTVS de ${SYSTEM_FILES_WARN_THRESHOLD} arquivos. ${lines.join(' | ')}`,
      fixAction: null,
      data: { paths: rows },
    };
  }

  /** Item 2.12: servidor Protheus deve usar plano de energia Alto Desempenho. */
  private async checkPowerPlan(): Promise<Partial<CheckupItem>> {
    const plan = await this.getActivePowerPlan();
    if (isHighPerformancePlan(plan)) {
      return {
        status: 'ok',
        detail: `Plano de energia atual: ${plan} (recomendado pela TOTVS para servidores Protheus).`,
        fixAction: null,
        data: { plan },
      };
    }
    return {
      status: 'warn',
      detail: `Plano de energia atual: ${plan} — a TOTVS recomenda o plano Alto Desempenho para servidores Protheus.`,
      fixAction: 'high-performance',
      data: { plan },
    };
  }

  /** Item 2.13: indexação de arquivo no volume do protheus_data degrada I/O. */
  private async checkDiskIndexing(
    envs: ProtheusEnvironment[],
  ): Promise<Partial<CheckupItem>> {
    const rootPaths = envs
      .map((e) => this.rootPathOfEnv(e))
      .filter((p): p is string => Boolean(p));
    const drives = uniqueDriveLetters(rootPaths);
    const first = rootPaths[0];
    if (!first) {
      return {
        status: 'ok',
        detail:
          'Nenhum ambiente com RootPath escaneado — nada a verificar sobre indexação.',
        fixAction: null,
        data: { drives },
      };
    }
    const letterMatch = first.match(/^([A-Za-z]):[\\/]/);
    if (!letterMatch) {
      return {
        status: 'ok',
        detail: `RootPath em caminho de rede (${first}) — indexação local não se aplica.`,
        fixAction: null,
        data: { drives },
      };
    }
    const letter = letterMatch[1].toUpperCase();
    const out = await this.runPowerShell(
      `$v = Get-CimInstance Win32_Volume -Filter "DriveLetter='${letter}:'"; ` +
        `if ($v) { Write-Output ('TYPE=' + $v.DriveType); Write-Output ('INDEXING=' + $v.IndexingEnabled) } else { Write-Output 'ABSENT' }`,
    );
    const absent = /^ABSENT\s*$/m.test(out);
    if (absent) {
      return {
        status: 'ok',
        detail: `Volume ${letter}: não encontrado neste servidor — nada a verificar.`,
        fixAction: null,
        data: { drives, drive: letter },
      };
    }
    const type = out.match(/^TYPE=(\d+)\s*$/m)?.[1];
    const indexing = out.match(/^INDEXING=(True|False)\s*$/mi)?.[1];
    if (type && type !== '3') {
      return {
        status: 'ok',
        detail: `Volume ${letter}: não é disco fixo local (tipo ${type}) — indexação local não se aplica.`,
        fixAction: null,
        data: { drives, drive: letter },
      };
    }
    if (indexing && indexing.toLowerCase() === 'true') {
      return {
        status: 'warn',
        detail: `Indexação de arquivo ATIVA no volume ${letter}: (onde fica o protheus_data) — a TOTVS recomenda desabilitá-la para reduzir I/O desnecessário.`,
        fixAction: null,
        data: { drives, drive: letter, indexing: true },
      };
    }
    return {
      status: 'ok',
      detail: `Indexação de arquivo desabilitada no volume ${letter}: (recomendado).`,
      fixAction: null,
      data: { drives, drive: letter, indexing: false },
    };
  }

  /** Item 2.14: antivírus deve ignorar as pastas do Protheus (RootPath/SourcePath). */
  private async checkDefenderExclusions(
    envs: ProtheusEnvironment[],
  ): Promise<Partial<CheckupItem>> {
    let exclusionPaths: string[];
    let exclusionProcesses: string[];
    try {
      const out = await this.runPowerShell(
        '$p = Get-MpPreference; ' +
          "Write-Output '---PATH---'; @($p.ExclusionPath) | ForEach-Object { Write-Output $_ }; " +
          "Write-Output '---PROCESS---'; @($p.ExclusionProcess) | ForEach-Object { Write-Output $_ }",
      );
      const pathPart = out.split('---PROCESS---')[0] ?? '';
      const processPart = out.split('---PROCESS---')[1] ?? '';
      exclusionPaths = pathPart
        .replace('---PATH---', '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      exclusionProcesses = processPart
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
    } catch {
      return {
        status: 'ok',
        detail:
          'Antivírus não-Defender ou indisponível — verifique manualmente as exclusões recomendadas (RootPath, SourcePath e binários do Protheus).',
        fixAction: null,
      };
    }
    const candidates = this.protheusCandidatePaths(envs);
    const missing = candidates.filter(
      (path) => !isCoveredByExclusion(path, exclusionPaths),
    );
    if (missing.length > 0) {
      return {
        status: 'warn',
        detail:
          `${missing.length} caminho(s) do Protheus sem exclusão no antivírus: ` +
          `${missing.join('; ')}. A TOTVS recomenda excluir as pastas do Protheus da varredura em tempo real.`,
        fixAction: 'defender-exclusions',
        data: { missing, exclusionPaths, exclusionProcesses },
      };
    }
    return {
      status: 'ok',
      detail: `RootPath e SourcePath dos ambientes cobertos pelas exclusões do Defender (${exclusionPaths.length} exclusão(ões) de caminho).`,
      fixAction: null,
    };
  }

  /** Item 2.7: ShowStatus=1 no License Server grava volume alto no console.log. */
  private async checkShowStatus(
    licenseIni: IniFile | null,
  ): Promise<Partial<CheckupItem>> {
    if (!licenseIni) {
      return {
        status: 'ok',
        detail: 'License Server não configurado no PACA.',
        fixAction: null,
      };
    }
    const raw =
      licenseIni.get('General', 'ShowStatus') ??
      licenseIni.getFromAnySection('ShowStatus');
    if (truthyIniFlag(raw)) {
      return {
        status: 'warn',
        detail:
          `ShowStatus=${String(raw ?? '').trim()} no License Server (${licenseIni.path}) — ` +
          'grava volume alto de eventos de licença no console.log e degrada a performance. Remova a chave ou defina ShowStatus=0.',
        fixAction: null,
      };
    }
    return {
      status: 'ok',
      detail: 'ShowStatus desligado no License Server (padrão recomendado).',
      fixAction: null,
    };
  }

  /** Item 2.8: TraceIndex=1 no DBAccess gera trace de índices e degrada bases legadas. */
  private async checkTraceIndex(
    dbaccessIni: IniFile | null,
  ): Promise<Partial<CheckupItem>> {
    if (!dbaccessIni) {
      return {
        status: 'ok',
        detail: 'DBAccess não configurado no PACA — nada a verificar.',
        fixAction: null,
      };
    }
    const raw =
      dbaccessIni.get('DBAccess', 'TraceIndex') ??
      dbaccessIni.get('General', 'TraceIndex');
    if (truthyIniFlag(raw)) {
      return {
        status: 'warn',
        detail:
          `TraceIndex=${String(raw ?? '').trim()} no dbaccess.ini (${dbaccessIni.path}) — ` +
          'gera arquivo de trace de índices a cada acesso e degrada bases legadas. Remova a chave ou defina TraceIndex=0.',
        fixAction: null,
      };
    }
    return {
      status: 'ok',
      detail: 'TraceIndex desligado no DBAccess (padrão recomendado).',
      fixAction: null,
    };
  }

  /** Monitor de índices do DBAccess ligado degrada bases legadas. */
  private async checkIndexMonitor(
    dbaccessIni: IniFile | null,
  ): Promise<Partial<CheckupItem>> {
    if (!dbaccessIni) {
      return {
        status: 'ok',
        detail: 'DBAccess não configurado no PACA — nada a verificar.',
        fixAction: null,
      };
    }
    const raw =
      dbaccessIni.get('General', 'IndexMonitor') ??
      dbaccessIni.get('DBAccess', 'IndexMonitor') ??
      dbaccessIni.getFromAnySection('INDEXMONITOR');
    if (truthyIniFlag(raw)) {
      return {
        status: 'warn',
        detail:
          `INDEXMONITOR=${String(raw ?? '').trim()} no dbaccess.ini (${dbaccessIni.path}) — ` +
          'o monitor de índices ligado degrada bases legadas. Remova a chave ou defina INDEXMONITOR=0.',
        fixAction: null,
      };
    }
    return {
      status: 'ok',
      detail:
        'Monitor de índices desligado no DBAccess (padrão recomendado — ligado, degrada bases legadas).',
      fixAction: null,
    };
  }

  /** Item 2.5: appservers de produção devem compartilhar o mesmo RootPath. */
  private async checkAppserverCohesion(
    envs: ProtheusEnvironment[],
  ): Promise<Partial<CheckupItem>> {
    const byRoot = new Map<string, Array<{ service: string; rootPath: string }>>();
    for (const env of envs) {
      if (env.kind !== 'appserver') continue;
      const rootPath = this.rootPathOfEnv(env);
      if (!rootPath) continue;
      const key = normalizeWinPath(rootPath);
      const list = byRoot.get(key) ?? [];
      list.push({ service: env.serviceName, rootPath });
      byRoot.set(key, list);
    }
    if (byRoot.size === 0) {
      return {
        status: 'ok',
        detail:
          'Nenhum appserver com RootPath escaneado — nada a verificar de coesão.',
        fixAction: null,
      };
    }
    if (byRoot.size > 1) {
      const divergent = [...byRoot.values()]
        .flat()
        .map((e) => `${e.service}: ${e.rootPath}`);
      return {
        status: 'warn',
        detail:
          `${byRoot.size} RootPath(s) diferentes entre os appservers — em ambiente corretamente configurado todos compartilham o mesmo protheus_data. ` +
          `Divergentes: ${divergent.join(' | ')}.`,
        fixAction: null,
      };
    }
    const [first] = byRoot.values();
    return {
      status: 'ok',
      detail: `${first.length} appserver(s) compartilham o RootPath ${first[0].rootPath} (configuração coesa).`,
      fixAction: null,
    };
  }

  /**
   * TDN Sizing: não é recomendado o uso do DBAccess na máquina do banco de
   * dados — deve ficar junto à aplicação.
   */
  private async checkDbaccessColocation(
    dbaccessIni: IniFile | null,
  ): Promise<Partial<CheckupItem>> {
    if (!dbaccessIni) {
      return {
        status: 'ok',
        detail: 'DBAccess não configurado no PACA — nada a verificar.',
        fixAction: null,
      };
    }
    const server = (
      dbaccessIni.get('DBAccess', 'Server') ??
      dbaccessIni.getFromAnySection('Server') ??
      ''
    ).trim();
    if (!server) {
      return {
        status: 'ok',
        detail:
          'Host do banco não encontrado no dbaccess.ini — não foi possível determinar a colocação.',
        fixAction: null,
      };
    }
    const local = hostname().toLowerCase();
    const dbHost = server.toLowerCase();
    if (dbHost === local || ['localhost', '127.0.0.1', '(local)', '.'].includes(dbHost)) {
      return {
        status: 'critical',
        detail:
          `O DBAccess está na MESMA máquina do banco de dados (${server}) — ` +
          'a recomendação oficial TOTVS é rodar o DBAccess junto à aplicação, não no servidor de banco.',
        fixAction: null,
      };
    }
    return {
      status: 'ok',
      detail: `DBAccess em ${hostname()} e banco em ${server} — separados conforme a recomendação TOTVS.`,
      fixAction: null,
    };
  }

  /** Item 2.4: latência de conexão acima de 40ms degrada (limiar oficial TOTVS). */
  private async checkLatency(
    envs: ProtheusEnvironment[],
  ): Promise<Partial<CheckupItem>> {
    const targets = this.latencyTargets(envs);
    if (targets.length === 0) {
      return {
        status: 'ok',
        detail:
          'Nenhum alvo de latência encontrado (sem porta [TCP] nos appservers escaneados).',
        fixAction: null,
      };
    }
    const lines: string[] = [];
    let anyFailed = false;
    let worst = 0;
    for (const target of targets) {
      const samples: number[] = [];
      for (let i = 0; i < LATENCY_SAMPLES; i++) {
        try {
          samples.push(
            await this.tcpPing(target.host, target.port, LATENCY_TIMEOUT_MS),
          );
        } catch {
          /* amostra falhou — conta como falha do alvo */
        }
      }
      if (samples.length === 0) {
        anyFailed = true;
        lines.push(`${target.label}: sem conexão`);
        continue;
      }
      const med = median(samples);
      worst = Math.max(worst, med);
      lines.push(
        `${target.label}: ${med.toFixed(1)} ms (mediana de ${samples.length} amostra(s))`,
      );
    }
    if (anyFailed) {
      return {
        status: 'critical',
        detail: `Falha de conexão em ao menos um alvo — verifique os serviços envolvidos. ${lines.join(' | ')}`,
        fixAction: null,
      };
    }
    if (worst > LATENCY_WARN_MS) {
      return {
        status: 'warn',
        detail:
          `Latência acima do limiar TOTVS (${LATENCY_WARN_MS} ms): pior mediana ${worst.toFixed(1)} ms. ` +
          `${lines.join(' | ')}`,
        fixAction: null,
      };
    }
    return {
      status: 'ok',
      detail: `Latência dentro do limiar TOTVS (${LATENCY_WARN_MS} ms). ${lines.join(' | ')}`,
      fixAction: null,
    };
  }

  /**
   * Itens 1.1/1.2: binários do mesmo papel (appserver.exe, dbaccess.exe) devem
   * estar na mesma versão — tamanho + data como proxy sem executar nada.
   */
  private async checkVersions(
    envs: ProtheusEnvironment[],
  ): Promise<Partial<CheckupItem>> {
    const roles: Array<{
      label: string;
      binary: string;
      binPaths: Array<{ service: string; path: string }>;
    }> = [
      {
        label: 'appserver',
        binary: 'appserver.exe',
        binPaths: envs
          .filter((e) => e.kind === 'appserver')
          .map((e) => ({ service: e.serviceName, path: e.binPath })),
      },
      {
        label: 'dbaccess',
        binary: 'dbaccess.exe',
        binPaths: envs
          .filter((e) => e.kind === 'dbaccess')
          .map((e) => ({ service: e.serviceName, path: e.binPath })),
      },
    ];
    const lines: string[] = [];
    let divergent = false;
    for (const role of roles) {
      const found: Array<{
        service: string;
        size: number;
        mtimeMs: number;
      }> = [];
      for (const entry of role.binPaths) {
        try {
          const info = await stat(join(entry.path, role.binary));
          if (!info.isFile()) continue;
          found.push({
            service: entry.service,
            size: info.size,
            mtimeMs: info.mtimeMs,
          });
        } catch {
          /* binário ausente: fora da comparação */
        }
      }
      if (found.length < 2) continue;
      const signatures = new Set(
        found.map((f) => `${f.size}::${f.mtimeMs}`),
      );
      if (signatures.size > 1) {
        divergent = true;
        lines.push(
          `${role.label}: binários divergentes entre serviços (${found
            .map((f) => `${f.service}=${f.size} bytes`)
            .join(', ')})`,
        );
      } else {
        lines.push(`${role.label}: ${found.length} binários idênticos`);
      }
    }
    if (divergent) {
      return {
        status: 'warn',
        detail:
          'Binários divergentes entre serviços do mesmo papel — verifique se todos estão na mesma versão e confirme no Portal do Cliente TOTVS. ' +
          `${lines.join(' | ')}.`,
        fixAction: null,
      };
    }
    return {
      status: 'ok',
      detail:
        lines.length > 0
          ? `Sem divergência de versão detectada por tamanho/data. ${lines.join(' | ')}.`
          : 'Binários insuficientes para comparar (menos de 2 serviços por papel).',
      fixAction: null,
    };
  }

  // --------------------------------------------------- limpeza da pasta system

  /** Resolve a pasta system: rootPath direto OU ambiente pelo nome do serviço. */
  async resolveCleanupRootPath(
    environmentId: string | undefined,
    rootPath: string | undefined,
  ): Promise<string> {
    const direct = (rootPath ?? '').trim();
    if (direct) return direct;
    const name = (environmentId ?? '').trim();
    if (!name) {
      throw new BadRequestException(
        'Informe "rootPath" ou "environmentId" para localizar a pasta system.',
      );
    }
    const envs = await this.discoveredEnvironments();
    const env = envs.find(
      (e) => e.serviceName.toLowerCase() === name.toLowerCase(),
    );
    if (!env) {
      throw new BadRequestException(
        `Ambiente "${environmentId}" não encontrado — escaneie a pasta bin em Ambientes primeiro.`,
      );
    }
    const resolved = this.rootPathOfEnv(env);
    if (!resolved) {
      throw new BadRequestException(
        `O ambiente "${environmentId}" não tem RootPath configurado no .ini — informe "rootPath" direto.`,
      );
    }
    return resolved;
  }

  /** Prévia seca: o que seria apagado na pasta system (não apaga nada). */
  async previewSystemCleanup(rootPath: string): Promise<CleanupPreview> {
    const systemDir = join(rootPath, 'system');
    const files = await this.listCleanupFiles(systemDir);
    const byPattern = CLEANUP_PATTERNS.map<CleanupPatternTotal>((pattern) => ({
      pattern,
      count: 0,
      bytes: 0,
    }));
    let totalBytes = 0;
    for (const file of files) {
      totalBytes += file.size;
      const entry = byPattern.find((b) => b.pattern === file.pattern);
      if (entry) {
        entry.count += 1;
        entry.bytes += file.size;
      }
    }
    return {
      ok: true,
      path: systemDir,
      totalFiles: files.length,
      totalBytes,
      byPattern,
      files: files.slice(0, CLEANUP_FILE_CAP),
    };
  }

  /**
   * Apaga os arquivos temporários da pasta system (padrões do artigo 2.10).
   * Arquivos tocados nos últimos 15 minutos são preservados (sessão em uso);
   * cada falha é registrada individualmente sem abortar as demais.
   */
  async runSystemCleanup(
    rootPath: string,
    actor = 'web-ui',
  ): Promise<CleanupResult> {
    const startedAt = Date.now();
    const systemDir = join(rootPath, 'system');
    const files = await this.listCleanupFiles(systemDir);
    const now = Date.now();
    const removed: string[] = [];
    const skipped: string[] = [];
    const failed: Array<{ file: string; error: string }> = [];
    let bytes = 0;
    const outcomes = await Promise.allSettled(
      files.map(async (file) => {
        const abs = join(systemDir, file.name);
        const info = await stat(abs);
        if (now - info.mtimeMs < CLEANUP_GRACE_MS) {
          skipped.push(file.name);
          return;
        }
        await unlink(abs);
        removed.push(file.name);
        bytes += info.size;
      }),
    );
    outcomes.forEach((outcome, i) => {
      if (outcome.status === 'rejected') {
        failed.push({
          file: files[i].name,
          error: errorMessage(outcome.reason),
        });
      }
    });
    const durationMs = Date.now() - startedAt;
    this.audit.record({
      actor,
      action: 'Limpeza da pasta system',
      target: systemDir,
      result: failed.length > 0 ? 'failure' : 'success',
      detail: {
        path: systemDir,
        removed: removed.length,
        bytes,
        skipped: skipped.length,
        failed,
      },
    });
    this.logger.log(
      `Limpeza da pasta system "${systemDir}" por "${actor}": ${removed.length} removido(s) (${bytes} bytes), ${skipped.length} pulado(s), ${failed.length} falha(s).`,
    );
    return {
      ok: failed.length === 0,
      path: systemDir,
      removed: removed.length,
      bytes,
      skipped: skipped.length,
      skippedFiles: skipped,
      failed,
      durationMs,
    };
  }

  /** Lista os arquivos limpáveis do TOPO da pasta system (não desce subpastas). */
  private async listCleanupFiles(
    systemDir: string,
  ): Promise<CleanupFileInternal[]> {
    let dirents;
    try {
      dirents = await readdir(systemDir, { withFileTypes: true });
    } catch {
      throw new BadRequestException(
        `A pasta system não foi encontrada em "${systemDir}" — verifique o caminho do ambiente.`,
      );
    }
    const files: CleanupFileInternal[] = [];
    for (const entry of dirents) {
      if (!entry.isFile()) continue;
      const pattern = cleanupPatternOf(entry.name);
      if (!pattern) continue;
      try {
        const info = await stat(join(systemDir, entry.name));
        files.push({
          name: entry.name,
          size: info.size,
          mtime: info.mtime.toISOString(),
          mtimeMs: info.mtimeMs,
          pattern,
        });
      } catch {
        /* arquivo sumiu ou travado entre readdir e stat: pula */
      }
    }
    return files.sort((a, b) => a.name.localeCompare(b.name));
  }

  // ----------------------------------------------------------- ações do servidor

  /** Aplica o plano de energia Alto Desempenho (GUID oficial). */
  async setPowerPlan(
    actor = 'web-ui',
  ): Promise<{ ok: boolean; before: string; after: string; already?: boolean }> {
    const before = await this.getActivePowerPlan();
    if (isHighPerformancePlan(before)) {
      return { ok: true, before, after: before, already: true };
    }
    await execFileAsync('powercfg', ['/setactive', HIGH_PERFORMANCE_GUID], {
      timeout: 15_000,
      windowsHide: true,
    });
    const after = await this.getActivePowerPlan();
    const ok = isHighPerformancePlan(after);
    this.audit.record({
      actor,
      action: 'Plano de energia (Alto Desempenho)',
      target: 'powercfg',
      result: ok ? 'success' : 'failure',
      detail: { before, after },
    });
    this.logger.log(
      `Plano de energia alterado por "${actor}": "${before}" → "${after}".`,
    );
    return { ok, before, after };
  }

  /** Adiciona exclusões de caminho no Windows Defender (idempotente). */
  async addDefenderExclusions(
    paths: string[],
    actor = 'web-ui',
  ): Promise<{ ok: true; added: string[]; exclusions: string[] }> {
    const list = (paths ?? [])
      .map((p) => String(p ?? '').trim())
      .filter(Boolean);
    if (list.length === 0) {
      throw new BadRequestException(
        'Informe ao menos um caminho para excluir no antivírus.',
      );
    }
    const psLiteral =
      '@(' + list.map((p) => `'${p.replace(/'/g, "''")}'`).join(',') + ')';
    const defenderUnavailable =
      'Defender não disponível — configure as exclusões manualmente no seu antivírus.';
    try {
      await this.runPowerShell(`Add-MpPreference -ExclusionPath ${psLiteral}`);
    } catch {
      throw new BadRequestException(defenderUnavailable);
    }
    let exclusions: string[];
    try {
      exclusions = await this.listDefenderExclusionPaths();
    } catch {
      throw new BadRequestException(defenderUnavailable);
    }
    this.audit.record({
      actor,
      action: 'Exclusões do antivírus (Defender)',
      target: list.join('; '),
      result: 'success',
      detail: { added: list, exclusions },
    });
    this.logger.log(
      `Exclusões do Defender adicionadas por "${actor}": ${list.join(', ')}.`,
    );
    return { ok: true, added: list, exclusions };
  }

  /** Desabilita a indexação de arquivo de um volume (ex.: onde fica o protheus_data). */
  async disableVolumeIndexing(
    drive: string,
    actor = 'web-ui',
  ): Promise<{ ok: boolean; drive: string; before: string; after: string }> {
    const letter = validateDriveLetter(drive);
    const out = await this.runPowerShell(
      `$v = Get-CimInstance Win32_Volume -Filter "DriveLetter='${letter}:'"; ` +
        `if ($v) { Write-Output ('BEFORE=' + $v.IndexingEnabled); ` +
        `Invoke-CimMethod -InputObject $v -MethodName SetIndexing -Arguments @{IndexingEnabled=$false} | Out-Null; ` +
        `$v2 = Get-CimInstance Win32_Volume -Filter "DriveLetter='${letter}:'"; ` +
        `if ($v2) { Write-Output ('AFTER=' + $v2.IndexingEnabled) } else { Write-Output 'AFTER=ABSENT' } ` +
        `} else { Write-Output 'ABSENT' }`,
    );
    if (/^ABSENT\s*$/m.test(out)) {
      throw new BadRequestException(
        `Volume ${letter}: não encontrado neste servidor — verifique a letra da unidade.`,
      );
    }
    const before = out.match(/^BEFORE=(True|False)\s*$/mi)?.[1] ?? 'desconhecido';
    const afterRaw = out.match(/^AFTER=(True|False|ABSENT)\s*$/mi)?.[1] ?? 'desconhecido';
    const ok = afterRaw.toLowerCase() === 'false';
    this.audit.record({
      actor,
      action: 'Indexação do disco (desabilitada)',
      target: `${letter}:`,
      result: ok ? 'success' : 'failure',
      detail: { drive: letter, before, after: afterRaw },
    });
    this.logger.log(
      `Indexação do volume ${letter}: desabilitada por "${actor}" (${before} → ${afterRaw}).`,
    );
    return { ok, drive: letter, before, after: afterRaw };
  }

  // ------------------------------------------- toggles de diagnóstico .ini

  /**
   * Estado atual dos toggles de diagnóstico nos .ini dos appservers
   * descobertos: IXBLOG por ambiente (item 2.2), DebugThreadUsedMemory na
   * [General] (item 2.6) e [NetTest]/SCPing (item 2.4). Falha individual de
   * um appserver vira item com `error` — nunca rejeita o relatório todo.
   */
  async getIniToggles(): Promise<TogglesReport> {
    const envs = await this.discoveredEnvironments();
    const appservers = envs.filter((e) => e.kind === 'appserver');
    const servers = await Promise.all(
      appservers.map(async (env): Promise<IniToggleServer> => {
        try {
          const ini = await IniFile.read(env.iniPath);
          const environments = env.rpoEnvironments.map<IniToggleEnvironmentState>(
            (rpo) => ({
              name: rpo.name,
              ixblog:
                (ini.get(rpo.name, 'IXBLOG') ?? '').trim().toUpperCase() ===
                'NORUN',
            }),
          );
          const latencyRaw = ini.get('NetTest', 'LatencyWarning');
          const intervalRaw = ini.get('NetTest', 'PingInterval');
          const latencyWarning = Number((latencyRaw ?? '').trim());
          const pingInterval = Number((intervalRaw ?? '').trim());
          return {
            serviceName: env.serviceName,
            iniPath: env.iniPath,
            environments,
            debugThreadUsedMemory: truthyIniFlag(
              ini.get('General', 'DebugThreadUsedMemory'),
            ),
            netTest: {
              enabled: truthyIniFlag(ini.get('NetTest', 'Enable')),
              ...(latencyRaw !== undefined && Number.isFinite(latencyWarning)
                ? { latencyWarning }
                : {}),
              ...(intervalRaw !== undefined && Number.isFinite(pingInterval)
                ? { pingInterval }
                : {}),
            },
          };
        } catch (error) {
          return {
            serviceName: env.serviceName,
            iniPath: env.iniPath,
            environments: [],
            debugThreadUsedMemory: false,
            netTest: { enabled: false },
            error: `não foi possível ler o .ini: ${errorMessage(error)}`,
          };
        }
      }),
    );
    return {
      ok: true,
      generatedAt: new Date().toISOString(),
      balanced: appservers.length > 1,
      servers,
    };
  }

  /**
   * Item 2.2: `IXBLOG=NORUN` na seção do ambiente desliga pontos de entrada
   * (rotinas customizadas) — modo diagnóstico para isolar lentidão de
   * customização. Exige restart do appserver para valer (o operador decide).
   */
  async setIxblog(
    serviceName: string,
    environmentName: string,
    enable: boolean,
    actor = 'web-ui',
  ): Promise<IniToggleResult> {
    const env = await this.findDiscoveredService(serviceName);
    const envSection = environmentName.trim();
    const ini = await IniFile.read(env.iniPath);
    const sectionExists = Object.keys(ini.document).some(
      (name) => name.toLowerCase() === envSection.toLowerCase(),
    );
    if (!sectionExists) {
      throw new BadRequestException(
        `Ambiente "${envSection}" não encontrado no .ini de "${env.serviceName}" (${env.iniPath}) — verifique o nome do ambiente.`,
      );
    }
    const current =
      (ini.get(envSection, 'IXBLOG') ?? '').trim().toUpperCase() === 'NORUN';
    const restartMessage = `A chave só passa a valer depois de REINICIAR o serviço ${env.serviceName} — o restart não foi feito automaticamente.`;
    if (current === enable) {
      return {
        ok: true,
        already: true,
        serviceName: env.serviceName,
        environment: envSection,
        enabled: enable,
        restartRequired: true,
        restartMessage,
        docUrl: TOTVS_DOCS_URL,
      };
    }
    await this.mutateIniKeys(
      env.iniPath,
      envSection,
      [enable ? { key: 'IXBLOG', value: 'NORUN' } : { key: 'IXBLOG', value: null }],
      { createSection: false },
    );
    this.audit.record({
      actor,
      action: 'Modo diagnóstico (IXBLOG=NORUN)',
      target: `${env.serviceName} / ${envSection}`,
      result: 'success',
      detail: {
        serviceName: env.serviceName,
        environment: envSection,
        iniPath: env.iniPath,
        ativado: enable,
      },
    });
    this.logger.log(
      `IXBLOG=${enable ? 'NORUN' : 'removido'} em [${envSection}] de "${env.iniPath}" por "${actor}" (restart pendente).`,
    );
    return {
      ok: true,
      serviceName: env.serviceName,
      environment: envSection,
      enabled: enable,
      restartRequired: true,
      restartMessage,
      docUrl: TOTVS_DOCS_URL,
    };
  }

  /**
   * Item 2.6: `DebugThreadUsedMemory` na [General] ativa o monitor de consumo
   * de memória por programa. TDN: a config só é considerada no boot — restart
   * obrigatório. Em balanceamento, habilitar em TODOS os appservers.
   */
  async setDebugThreadUsedMemory(
    serviceName: string,
    enable: boolean,
    actor = 'web-ui',
  ): Promise<IniToggleResult> {
    const env = await this.findDiscoveredService(serviceName);
    const ini = await IniFile.read(env.iniPath);
    const current = truthyIniFlag(ini.get('General', 'DebugThreadUsedMemory'));
    const restartMessage = `A chave só é considerada no boot do appserver — REINICIE o serviço ${env.serviceName} para valer (o restart não foi feito automaticamente).`;
    if (current === enable) {
      return {
        ok: true,
        already: true,
        serviceName: env.serviceName,
        enabled: enable,
        restartRequired: true,
        restartMessage,
        docUrl: DEBUG_MEMORY_DOCS_URL,
      };
    }
    await this.mutateIniKeys(
      env.iniPath,
      'General',
      [
        enable
          ? { key: 'DebugThreadUsedMemory', value: '1' }
          : { key: 'DebugThreadUsedMemory', value: null },
      ],
      { createSection: true },
    );
    this.audit.record({
      actor,
      action: 'Monitor de memória (DebugThreadUsedMemory)',
      target: env.serviceName,
      result: 'success',
      detail: { serviceName: env.serviceName, iniPath: env.iniPath, ativado: enable },
    });
    this.logger.log(
      `DebugThreadUsedMemory ${enable ? 'ativado' : 'removido'} em "${env.iniPath}" por "${actor}" (restart pendente).`,
    );
    return {
      ok: true,
      serviceName: env.serviceName,
      enabled: enable,
      restartRequired: true,
      restartMessage,
      docUrl: DEBUG_MEMORY_DOCS_URL,
    };
  }

  /**
   * Item 2.4: seção [NetTest] (SCPing) mede a latência da estação. Ao ativar,
   * só escreve as chaves AUSENTES com os padrões oficiais TDN — valores
   * custom existentes são preservados. Ao desativar, apenas Enable=0.
   */
  async setNetTest(
    serviceName: string,
    enable: boolean,
    actor = 'web-ui',
  ): Promise<IniToggleResult> {
    const env = await this.findDiscoveredService(serviceName);
    const ini = await IniFile.read(env.iniPath);
    const current = truthyIniFlag(ini.get('NetTest', 'Enable'));
    if (current === enable) {
      return {
        ok: true,
        already: true,
        serviceName: env.serviceName,
        enabled: enable,
        note: NETTEST_NOTE,
        docUrl: NETTEST_DOCS_URL,
      };
    }
    const ops: IniKeyOp[] = enable
      ? [
          { key: 'Enable', value: '1' },
          { key: 'Warning', value: '1', onlyIfAbsent: true },
          { key: 'LatencyWarning', value: '100', onlyIfAbsent: true },
          { key: 'PingInterval', value: '1000', onlyIfAbsent: true },
          { key: 'MaxPingCount', value: '1000', onlyIfAbsent: true },
          { key: 'Shortcut', value: '1', onlyIfAbsent: true },
        ]
      : [{ key: 'Enable', value: '0' }];
    await this.mutateIniKeys(env.iniPath, 'NetTest', ops, { createSection: true });
    this.audit.record({
      actor,
      action: 'SCPing / NetTest',
      target: env.serviceName,
      result: 'success',
      detail: { serviceName: env.serviceName, iniPath: env.iniPath, ativado: enable },
    });
    this.logger.log(
      `[NetTest] ${enable ? 'ativado' : 'desativado'} em "${env.iniPath}" por "${actor}".`,
    );
    return {
      ok: true,
      serviceName: env.serviceName,
      enabled: enable,
      note: NETTEST_NOTE,
      docUrl: NETTEST_DOCS_URL,
    };
  }

  /** Localiza um serviço descoberto pelo nome (case-insensitive) → 400 PT-BR. */
  private async findDiscoveredService(
    serviceName: string,
  ): Promise<ProtheusEnvironment> {
    const name = serviceName.trim();
    const envs = await this.discoveredEnvironments();
    const env = envs.find(
      (e) => e.serviceName.toLowerCase() === name.toLowerCase(),
    );
    if (!env) {
      throw new BadRequestException(
        `Serviço "${name}" não encontrado — escaneie a pasta bin em Ambientes primeiro.`,
      );
    }
    return env;
  }

  /**
   * Ciclo completo de escrita de .ini dentro do lock do caminho: lê o
   * original, aplica a reescrita cirúrgica, cria backup indexado e grava
   * atômico com conferência pós-escrita (ini-io). Sem mudança → sem escrita.
   */
  private async mutateIniKeys(
    iniPath: string,
    sectionName: string,
    ops: IniKeyOp[],
    opts: { createSection: boolean },
  ): Promise<boolean> {
    return withIniLock(iniPath, async () => {
      const originalBuffer = await readFile(iniPath);
      const original = decodeIniBuffer(originalBuffer);
      const result = surgicalSetKeys(original, sectionName, ops, opts.createSection);
      if (!result.sectionFound) {
        throw new BadRequestException(
          `Seção [${sectionName}] não encontrada em "${iniPath}" — verifique o nome do ambiente.`,
        );
      }
      if (!result.changed) {
        return false;
      }
      const backupDir = iniBackupsDir();
      await mkdir(backupDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const backupPath = join(backupDir, `${basename(iniPath)}-${stamp}.bak`);
      await writeFile(backupPath, originalBuffer);
      await recordIniBackupIndex(backupPath, iniPath);
      await pruneIniBackups();
      await writeIniAtomic({
        fullPath: iniPath,
        content: result.content,
        originalBuffer,
        expectKeys: result.expected.length > 0 ? result.expected : undefined,
        logger: this.logger,
      });
      return true;
    });
  }

  // ------------------------------------------- amostradores (daemon, Fase 3)

  /**
   * Uma amostra de latência TCP por alvo (appservers descobertos + DBAccess
   * do .ini salvo + banco quando a porta é identificável). NUNCA lança:
   * falha de um alvo vira row com value=-1 e `extra.error`.
   * Retorna quantas amostras foram gravadas.
   */
  async sampleLatencies(): Promise<number> {
    try {
      const targets = await this.latencySampleTargets();
      const sampledAt = new Date().toISOString();
      const results = await Promise.allSettled(
        targets.map(async (t) => {
          try {
            const ms = await this.tcpPing(t.host, t.port, LATENCY_TIMEOUT_MS);
            this.samples.insert({
              kind: 'latency',
              target: t.target,
              value: ms,
              extra: { ok: true, connected: true },
              sampledAt,
            });
          } catch (error) {
            this.samples.insert({
              kind: 'latency',
              target: t.target,
              value: -1,
              extra: {
                ok: false,
                connected: false,
                error: errorMessage(error),
              },
              sampledAt,
            });
          }
        }),
      );
      return results.length;
    } catch (error) {
      this.logger.warn(`Amostragem de latência falhou: ${errorMessage(error)}`);
      return 0;
    }
  }

  /**
   * Uma amostra de memória (working set + %CPU) por serviço gerenciado, via
   * `snapshotProcessMetrics()` do MaintenanceService (1 PowerShell por tick).
   * Serviço parado grava value=0 com `extra.stopped=true` (sem erro).
   * NUNCA lança. Retorna quantas amostras foram gravadas.
   */
  async sampleMemory(): Promise<number> {
    try {
      const metrics = await this.maintenance.snapshotProcessMetrics();
      const sampledAt = new Date().toISOString();
      for (const m of metrics) {
        const stopped = m.state.toLowerCase() !== 'running';
        this.samples.insert({
          kind: 'memory',
          target: `svc:${m.serviceName}`,
          value: m.memoryBytes,
          extra: {
            pid: m.pid,
            cpuPct: m.cpuPct,
            stopped,
            state: m.state,
          },
          sampledAt,
        });
      }
      return metrics.length;
    } catch (error) {
      this.logger.warn(`Amostragem de memória falhou: ${errorMessage(error)}`);
      return 0;
    }
  }

  /** Dispara uma amostra imediata dos dois tipos (botão "Medir agora"). */
  async sampleNow(): Promise<{
    ok: true;
    sampledAt: string;
    latency: number;
    memory: number;
  }> {
    const [latency, memory] = await Promise.all([
      this.sampleLatencies(),
      this.sampleMemory(),
    ]);
    return { ok: true, sampledAt: new Date().toISOString(), latency, memory };
  }

  /** Séries de latência dos últimos N minutos (default 60). */
  getLatencyHistory(minutes = 60): UtilHistoryReport {
    return this.buildHistory('latency', minutes);
  }

  /** Séries de memória dos últimos N minutos (default 60). */
  getMemoryHistory(minutes = 60): UtilHistoryReport {
    return this.buildHistory('memory', minutes);
  }

  /**
   * Monta as séries por alvo: pontos ordenados por hora, média/p95/máximo
   * calculados só com sucessos (value >= 0); falhas contam em `fails`.
   */
  private buildHistory(
    kind: 'latency' | 'memory',
    minutes: number,
  ): UtilHistoryReport {
    const clamped = Math.min(24 * 60, Math.max(1, Math.floor(minutes) || 60));
    const since = new Date(Date.now() - clamped * 60_000).toISOString();
    const rows = this.samples.recent(kind, since);
    const byTarget = new Map<string, UtilSampleRow[]>();
    for (const row of rows) {
      const list = byTarget.get(row.target) ?? [];
      list.push(row);
      byTarget.set(row.target, list);
    }
    const targets: UtilHistorySeries[] = [];
    for (const [target, list] of byTarget) {
      const points: UtilHistoryPoint[] = list.map((row) => {
        let err: string | null = null;
        if (row.value < 0 && row.extra) {
          try {
            const parsed = JSON.parse(row.extra) as { error?: unknown };
            err = typeof parsed.error === 'string' ? parsed.error : null;
          } catch {
            err = null;
          }
        }
        return { t: row.sampled_at, v: row.value, err };
      });
      const successes = points.filter((p) => p.v >= 0).map((p) => p.v);
      const sorted = [...successes].sort((a, b) => a - b);
      const avg =
        successes.length > 0
          ? successes.reduce((acc, v) => acc + v, 0) / successes.length
          : null;
      const p95 =
        sorted.length > 0
          ? sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]
          : null;
      const max = sorted.length > 0 ? sorted[sorted.length - 1] : null;
      const lastPoint = points.length > 0 ? points[points.length - 1] : null;
      let lastExtra: Record<string, unknown> | null = null;
      const lastRow = list.length > 0 ? list[list.length - 1] : null;
      if (lastRow?.extra) {
        try {
          const parsed = JSON.parse(lastRow.extra) as unknown;
          if (parsed && typeof parsed === 'object') {
            lastExtra = parsed as Record<string, unknown>;
          }
        } catch {
          lastExtra = null;
        }
      }
      targets.push({
        target,
        points,
        last: lastPoint ? { v: lastPoint.v, t: lastPoint.t } : null,
        lastExtra,
        avg,
        p95,
        max,
        fails: points.length - successes.length,
      });
    }
    targets.sort((a, b) => a.target.localeCompare(b.target));
    return {
      ok: true,
      kind,
      minutes: clamped,
      generatedAt: new Date().toISOString(),
      targets,
    };
  }

  /**
   * Alvos de amostra de latência com rótulo estável para o histórico:
   * `svc:<serviço>` (porta [TCP] de cada appserver), `dba:<host:porta>`
   * (listener do DBAccess do .ini salvo) e `db:<host:porta>` (banco, quando
   * a porta do RDBMS é identificável no dbaccess.ini — senão pula sem erro).
   */
  private async latencySampleTargets(): Promise<
    Array<{ target: string; host: string; port: number }>
  > {
    const seen = new Set<string>();
    const out: Array<{ target: string; host: string; port: number }> = [];
    const push = (target: string, host: string, port: number) => {
      const key = `${target}|${host.toLowerCase()}:${port}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ target, host, port });
    };
    const envs = await this.discoveredEnvironments();
    for (const env of envs) {
      if (env.kind !== 'appserver') continue;
      const tcpPort = Number((env.getConfigValue('TCP', 'Port') ?? '').trim());
      if (Number.isFinite(tcpPort) && tcpPort > 0) {
        push(`svc:${env.serviceName}`, 'localhost', tcpPort);
      }
    }
    const dbaccessIni = await this.loadSpecialIni('dbaccess', 'lastDbaPath');
    if (dbaccessIni) {
      const dbaPort = Number(
        (
          dbaccessIni.get('General', 'Port') ??
          dbaccessIni.getFromAnySection('Port') ??
          ''
        ).trim(),
      );
      if (Number.isFinite(dbaPort) && dbaPort > 0) {
        push(`dba:127.0.0.1:${dbaPort}`, '127.0.0.1', dbaPort);
      }
      const server = (
        dbaccessIni.get('DBAccess', 'Server') ??
        dbaccessIni.getFromAnySection('Server') ??
        ''
      ).trim();
      if (server) {
        const hostPort = server.match(/^(.+):(\d+)$/);
        if (hostPort) {
          push(`db:${hostPort[1]}:${hostPort[2]}`, hostPort[1], Number(hostPort[2]));
        } else {
          const dbPort = Number(
            (
              dbaccessIni.getFromAnySection('DbPort') ??
              dbaccessIni.getFromAnySection('DatabasePort') ??
              ''
            ).trim(),
          );
          if (Number.isFinite(dbPort) && dbPort > 0) {
            push(`db:${server}:${dbPort}`, server, dbPort);
          }
          // Porta não identificável: pula o alvo de banco sem erro.
        }
      }
    }
    return out;
  }

  // ------------------------------------------------------------- helpers internos

  /** Ambientes descobertos da última pasta bin salva (varredura silenciosa). */
  private async discoveredEnvironments(): Promise<ProtheusEnvironment[]> {
    const binPath = (this.settings.get('lastBinPath') ?? '').trim();
    if (!binPath) return [];
    try {
      return await this.discovery.discoverFolder(binPath);
    } catch {
      return [];
    }
  }

  /**
   * Lê o .ini de um componente especial (License/DBAccess) a partir do valor
   * salvo em settings: aceita caminho direto do .ini OU pasta (via discovery).
   */
  private async loadSpecialIni(
    kind: 'license' | 'dbaccess',
    settingKey: string,
  ): Promise<IniFile | null> {
    const raw = (this.settings.get(settingKey) ?? '').trim();
    if (!raw) return null;
    if (raw.toLowerCase().endsWith('.ini')) {
      try {
        return await IniFile.read(raw);
      } catch {
        return null;
      }
    }
    try {
      const env = await this.discovery.discoverSpecial(kind, raw);
      if (env?.iniPath) {
        try {
          return await IniFile.read(env.iniPath);
        } catch {
          return null;
        }
      }
    } catch {
      /* pasta ilegível ou inexistente — sem ini */
    }
    return null;
  }

  /**
   * RootPath do ambiente: da seção default (App_Environment), senão da
   * primeira seção que tenha a chave (case-insensitive, aspas removidas).
   */
  private rootPathOfEnv(env: ProtheusEnvironment): string | undefined {
    const defaultEnv = (
      env.getConfigValue('General', 'App_Environment') ?? ''
    ).trim();
    let first: string | undefined;
    for (const [sectionName, sectionVal] of Object.entries(env.config)) {
      if (!sectionVal || typeof sectionVal !== 'object') continue;
      const rec = sectionVal as Record<string, unknown>;
      const key = Object.keys(rec).find((k) => k.toLowerCase() === 'rootpath');
      if (!key) continue;
      const raw = String(rec[key] ?? '').trim();
      const value = raw ? stripOuterQuotes(raw).trim() : '';
      if (!value) continue;
      if (
        defaultEnv &&
        sectionName.toLowerCase() === defaultEnv.toLowerCase()
      ) {
        return value;
      }
      if (!first) first = value;
    }
    return first;
  }

  /** Caminhos do Protheus candidatos a exclusão de antivírus. */
  private protheusCandidatePaths(envs: ProtheusEnvironment[]): string[] {
    const paths = new Set<string>();
    for (const env of envs) {
      const rootPath = this.rootPathOfEnv(env);
      if (rootPath) paths.add(rootPath);
      for (const rpo of env.rpoEnvironments) {
        const resolved = env.resolveFromBin(rpo.sourcePath);
        if (resolved) paths.add(resolved);
      }
    }
    return [...paths];
  }

  /** Alvos de latência: porta [TCP] de cada appserver + DBAccess do .ini dele. */
  private latencyTargets(
    envs: ProtheusEnvironment[],
  ): Array<{ label: string; host: string; port: number }> {
    const seen = new Set<string>();
    const targets: Array<{ label: string; host: string; port: number }> = [];
    const push = (label: string, host: string, port: number) => {
      const key = `${host.toLowerCase()}:${port}`;
      if (seen.has(key)) return;
      seen.add(key);
      targets.push({ label, host, port });
    };
    for (const env of envs) {
      if (env.kind !== 'appserver') continue;
      const tcpPort = Number((env.getConfigValue('TCP', 'Port') ?? '').trim());
      if (Number.isFinite(tcpPort) && tcpPort > 0) {
        push(`${env.serviceName} (porta ${tcpPort})`, 'localhost', tcpPort);
      }
      const dbServer = (env.getConfigValue('DBAccess', 'Server') ?? '').trim();
      let dbHost = dbServer;
      let dbPort = Number(
        (env.getConfigValue('DBAccess', 'Port') ?? '').trim(),
      );
      const hostPort = dbServer.match(/^(.+):(\d+)$/);
      if (hostPort) {
        dbHost = hostPort[1];
        if (!Number.isFinite(dbPort) || dbPort <= 0) {
          dbPort = Number(hostPort[2]);
        }
      }
      if (dbHost && Number.isFinite(dbPort) && dbPort > 0) {
        push(
          `DBAccess de ${env.serviceName} (${dbHost}:${dbPort})`,
          dbHost,
          dbPort,
        );
      }
    }
    return targets;
  }

  /** Nome amigável do plano de energia ativo (texto entre parênteses do powercfg). */
  private async getActivePowerPlan(): Promise<string> {
    const { stdout } = await execFileAsync(
      'powercfg',
      ['/getactivescheme'],
      { timeout: 10_000, windowsHide: true },
    );
    const match = stdout.match(/\(([^)]+)\)/);
    return (match ? match[1] : stdout).trim() || 'desconhecido';
  }

  /** Lista as exclusões de caminho atuais do Defender. */
  private async listDefenderExclusionPaths(): Promise<string[]> {
    const out = await this.runPowerShell(
      '@((Get-MpPreference).ExclusionPath) | ForEach-Object { Write-Output $_ }',
    );
    return out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  }

  /** Executa PowerShell com output UTF-8 e timeout defensivo. */
  private async runPowerShell(command: string): Promise<string> {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; ' + command,
      ],
      { timeout: 30_000, windowsHide: true },
    );
    return stdout;
  }

  /** TCP-connect ping: resolve com o tempo de conexão em ms. */
  private tcpPing(
    host: string,
    port: number,
    timeoutMs: number,
  ): Promise<number> {
    return new Promise((resolve, reject) => {
      const startedAt = process.hrtime.bigint();
      const socket = createConnection({ host, port }, () => {
        const elapsedMs =
          Number(process.hrtime.bigint() - startedAt) / 1_000_000;
        socket.destroy();
        resolve(elapsedMs);
      });
      socket.once('error', (error) => {
        socket.destroy();
        reject(error);
      });
      socket.setTimeout(timeoutMs, () => {
        socket.destroy();
        reject(new Error(`timeout de ${timeoutMs} ms`));
      });
    });
  }
}

/** Plano de energia é "Alto Desempenho"? (Windows pt-BR e en-US). */
export function isHighPerformancePlan(name: string): boolean {
  return /alto desempenho|high performance/i.test(name);
}

/** Um caminho é coberto por alguma exclusão do antivírus? */
function isCoveredByExclusion(path: string, exclusions: string[]): boolean {
  const normalized = normalizeWinPath(path);
  return exclusions.some((exclusion) => {
    const candidate = normalizeWinPath(exclusion);
    if (!candidate) return false;
    return (
      normalized === candidate || normalized.startsWith(candidate + '\\')
    );
  });
}

/** Letras de unidade únicas de uma lista de caminhos (para o seletor de drive). */
function uniqueDriveLetters(paths: string[]): string[] {
  const letters = new Set<string>();
  for (const path of paths) {
    const match = path.match(/^([A-Za-z]):[\\/]/);
    if (match) letters.add(`${match[1].toUpperCase()}:`);
  }
  return [...letters].sort();
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${bytes} bytes`;
}
