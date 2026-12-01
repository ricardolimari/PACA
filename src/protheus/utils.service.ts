import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { hostname } from 'node:os';
import { promises as dnsPromises } from 'node:dns';
import * as si from 'systeminformation';
import {
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import * as iconv from 'iconv-lite';
import { ProtheusDiscoveryService } from './discovery.service';
import { IniFile, type IniDocument } from './ini-file';
import {
  escapePgIdent,
  parsePgServerMajorVersion,
  pgBinEmbeddedPath,
  resolvePgBin,
  type PgCloneCreds,
} from './pg-clone.service';
import { normalizeOracleServiceKind } from './oracle-clone.service';
import { pacaConfig } from '../config/paca.config';
import {
  decodeIniBuffer,
  dominantEol,
  iniBackupsDir,
  pruneIniBackups,
  recordIniBackupIndex,
  withIniLock,
  writeIniAtomic,
  writeIniSidecarBackup,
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
/** TDN — artigo "Lentidão no Protheus" (fonte do card de análise .ini). */
export const INI_PERF_DOCS_URL =
  'https://centraldeatendimento.totvs.com/hc/pt-br/articles/360017515552';

/** GUID oficial do plano de energia "Alto Desempenho" do Windows. */
export const HIGH_PERFORMANCE_GUID = '8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c';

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

export type CheckupStatus = 'ok' | 'warn' | 'critical';
export type CheckupFixAction =
  'high-performance' | 'system-cleanup' | 'disable-indexing' | null;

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

export interface TskFileEntry {
  name: string;
  folder: string;
  size: number;
  mtime: string;
}

export interface TskPreview {
  ok: true;
  folders: string[];
  totalFiles: number;
  totalBytes: number;
  files: TskFileEntry[];
}

export interface TskCleanupResult {
  ok: boolean;
  folders: string[];
  removed: number;
  bytes: number;
  failed: Array<{ file: string; error: string }>;
  durationMs: number;
}

/** Nomes exatos (minúsculas) dos TSK de atualização apagáveis. */
export const TSK_FILENAMES = ['mpupd.tsk', 'mpupddistri.tsk'];

export type Sx6Engine = 'mssql' | 'postgres' | 'oracle';

export interface Sx6Row {
  table: string;
  filial: string;
  variable: string;
  type: string;
  description: string;
  content: string;
}

export interface Sx6Result {
  ok: true;
  engine: Sx6Engine;
  database: string;
  variable: string;
  tables: string[];
  rows: Sx6Row[];
}

/** Colunas SX6 resolvidas no catálogo (nomes variam por release: X6_FILIAL/X6_FIL…). */
export interface Sx6Columns {
  filial: string;
  variable: string;
  type: string;
  description: string;
  content: string;
  deleted: string;
}

/** Terceira exceção legítima de UTF-8 explícito (além de binários e INI
 *  CP1252): bytes do Postgres vêm na codificação do SERVIDOR (Protheus usa
 *  WIN1252/LATIN1) — decodificar como UTF-8 gera mojibake (�). */
export function decodeDbText(buf: Buffer, serverEncoding: string): string {
  const name = String(serverEncoding ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
  if (name === 'utf8') return buf.toString('utf8');
  if (name && iconv.encodingExists(name)) {
    try {
      return iconv.decode(buf, name);
    } catch {
      /* cai no fallback */
    }
  }
  return iconv.decode(buf, 'latin1');
}
/** Casa colunas do catálogo (case-insensitive) com o que a leitura precisa. */
export function resolveSx6Columns(catalogued: string[]): Sx6Columns | null {
  const lowered = catalogued.map((c) => String(c ?? '').toLowerCase());
  const pick = (names: string[]): string | null => {
    const idx = lowered.findIndex((c) => names.includes(c));
    return idx < 0 ? null : catalogued[idx];
  };
  const filial = pick(['x6_filial', 'x6_fil']);
  const variable = pick(['x6_var']);
  const type = pick(['x6_tipo']);
  const description = pick(['x6_descric']);
  const content = pick(['x6_conteud']);
  const deleted = pick(['d_e_l_e_t_']);
  if (!filial || !variable || !type || !description || !content || !deleted) {
    return null;
  }
  return { filial, variable, type, description, content, deleted };
}

interface CleanupFileInternal extends CleanupFile {
  mtimeMs: number;
}

// -------------------------------------------- achados de lentidão no .ini

/** Teto recomendado do console.log (50 MB) — acima disso (ou sem limite) degrada I/O. */
export const INI_PERF_CONSOLE_MAX_BYTES = 52428800;

export type IniPerfSeverity = 'warn' | 'info';

export interface IniPerfFixAction {
  key: string;
  section: string;
  /** null remove a chave do .ini. */
  valueToSet: string | null;
}

export interface IniPerfFinding {
  id: string;
  key: string;
  section: string;
  environment?: string;
  currentValue: string;
  severity: IniPerfSeverity;
  message: string;
  fixable: boolean;
  fixAction?: IniPerfFixAction;
}

export interface IniPerfServer {
  serviceName: string;
  iniPath: string;
  findings: IniPerfFinding[];
  error?: string;
}

export interface IniPerfReport {
  ok: true;
  generatedAt: string;
  servers: IniPerfServer[];
}

export interface IniPerfFixResult {
  ok: true;
  already?: boolean;
  serviceName: string;
  key: string;
  section: string;
  /** true quando a chave só passa a valer após restart do serviço. */
  restartRequired?: boolean;
  restartMessage?: string;
  /** Caminho do backup central gravado (null quando nada foi escrito). */
  backupPath?: string | null;
  /** Cópia local visível ao lado do .ini (null quando pulada). */
  sidecarBackupPath?: string | null;
}

/** Operação cirúrgica de chave de .ini: grava, grava-só-se-ausente ou remove. */
export interface IniKeyOp {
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

// -------------------------------------- banco de dados (Fase 4)

/** TDN — DBAccess: bancos suportados / ClientLibrary (item 3 do artigo). */
export const DBACCESS_DB_DOCS_URL =
  'https://tdn.totvs.com/display/tec/DBAccess+-+Banco+de+dados';
/** TDN — ClientLibrary (driver usado pelo DBAccess por SGBD). */
export const DBACCESS_CLIENTLIBRARY_DOCS_URL =
  'https://tdn.totvs.com/display/tec/ClientLibrary';
/** TDN — bancos de dados homologados para o Protheus. */
export const DB_HOMOLOGADOS_DOCS_URL =
  'https://tdn.totvs.com/display/tec/Protheus+-+Banco+de+dados+homologados';

/** Limiar de fragmentação (%) acima do qual o índice pede REBUILD. */
export const DB_MSSQL_FRAGMENTATION_WARN_PCT = 30;
/** Idade máxima (dias) aceitável para as estatísticas antes de alertar. */
export const DB_STATS_WARN_DAYS = 30;
/** Máximo de tabelas por execução de rebuild (evita janela infinita). */
export const DB_MSSQL_REINDEX_TABLE_CAP = 20;
/** Timeout das ações de manutenção de banco (15 min). */
export const DB_ACTION_TIMEOUT_MS = 15 * 60 * 1000;
/** Timeout curto das consultas de status. */
export const DB_STATUS_TIMEOUT_MS = 30_000;
/** Timeout da checagem de ferramenta (where/psql --version). */
export const DB_TOOL_CHECK_TIMEOUT_MS = 10_000;
/** Timeout de cada tentativa da prova viva de colocação (pergunta ao banco). */
export const DB_LIVE_PROBE_TIMEOUT_MS = 5_000;
/** Tamanho máximo do tail de erro da ferramenta devolvido ao operador. */
export const DB_ERROR_TAIL_MAX = 500;

export type DbmsType = 'mssql' | 'oracle' | 'postgres';

/** SGBD + conexão detectados do dbaccess.ini / seção [DBACCESS] do appserver. */
export interface DbTarget {
  type: DbmsType;
  host: string;
  port: number;
  /** Nome da base/schema quando presente no .ini (chave DATABASE). */
  name: string | null;
  /** De onde a detecção veio (caminho do .ini) — exibido no card. */
  source: string;
}

export type DbStatusSeverity = 'ok' | 'warn' | 'critical';

export interface DbStatusItem {
  id: string;
  title: string;
  status: DbStatusSeverity;
  detail: string;
  docsUrl: string;
}

export interface DbStatusReport {
  ok: true;
  generatedAt: string;
  db: DbTarget | null;
  items: DbStatusItem[];
  tool: { available: boolean; name: string | null; hint: string | null };
}

/** Resultado de uma ação de manutenção de banco (auditoria + UI). */
export interface DbActionResult {
  ok: true;
  action: string;
  database?: string;
  schema?: string;
  detail: Record<string, unknown>;
  durationMs: number;
}

/** Credenciais write-only da operação: nunca persistidas, nunca logadas. */
export interface DbCreds {
  user?: string;
  password?: string;
}

/**
 * Classifica o SGBD a partir de um valor TYPE/CLIENTLIBRARY (ou nome de
 * seção) do .ini — case-insensitive e tolerante (MSSQL7/MSSQL2012/
 * PPOSTGRES/ORACLE/MSSQLSRV32/FFSODBC...). Retorna null quando o valor
 * não permite classificar (ex.: ODBC genérico).
 */
export function classifyDbmsType(
  raw: string | undefined | null,
): DbmsType | null {
  const value = String(raw ?? '')
    .trim()
    .toUpperCase();
  if (!value) return null;
  if (
    value.startsWith('MSSQL') ||
    value.includes('MSSQLSRV') ||
    value === 'FFSODBC'
  ) {
    return 'mssql';
  }
  if (
    value === 'PPOSTGRES' ||
    value.startsWith('POSTGRES') ||
    value.startsWith('POSTGRE') ||
    value.startsWith('PSQL') ||
    value.startsWith('PG')
  ) {
    return 'postgres';
  }
  if (value.startsWith('ORACLE') || value === 'OO4O') return 'oracle';
  return null;
}

/** Porta padrão por SGBD (usada quando o .ini não informa). */
function defaultDbPort(type: DbmsType): number {
  if (type === 'oracle') return 1521;
  if (type === 'postgres') return 5432;
  return 1433;
}

/**
 * Veredito de colocação a partir do endereço que o próprio banco respondeu
 * (`inet_server_addr` / `local_net_address`): compara com os nomes/endereços
 * da máquina local. Loopback é mesma máquina por construção (o servidor só
 * devolve loopback para conexão local). Qualquer dúvida = 'unknown' (nunca
 * acusa sem prova).
 */
export function colocationVerdictFromDbAddress(
  answer: string | null | undefined,
  localNames: string[],
): 'colocated' | 'separate' | 'unknown' {
  const a = String(answer ?? '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .split('%')[0];
  if (!a) return 'unknown';
  if (
    a === 'localhost' ||
    a === '127.0.0.1' ||
    a === '::1' ||
    a === '(local)' ||
    a === '.'
  ) {
    return 'colocated';
  }
  const set = new Set(
    localNames
      .map((n) =>
        String(n ?? '')
          .trim()
          .toLowerCase(),
      )
      .filter(Boolean),
  );
  return set.has(a) ? 'colocated' : 'separate';
}

/** Busca case-insensitive numa seção do documento .ini (aspas removidas). */
function iniDocGet(
  doc: IniDocument,
  sectionName: string,
  key: string,
): string | undefined {
  const lowerSec = sectionName.toLowerCase();
  const lowerKey = key.toLowerCase();
  for (const [sec, value] of Object.entries(doc)) {
    if (sec.toLowerCase() !== lowerSec) continue;
    if (!value || typeof value !== 'object') continue;
    const rec = value as Record<string, unknown>;
    for (const k of Object.keys(rec)) {
      if (k.toLowerCase() === lowerKey) {
        const v = rec[k];
        return v === undefined || v === null ? undefined : String(v);
      }
    }
  }
  return undefined;
}

/** Busca case-insensitive de uma chave em qualquer seção do .ini. */
function iniDocGetAny(doc: IniDocument, key: string): string | undefined {
  const lowerKey = key.toLowerCase();
  for (const sec of Object.keys(doc)) {
    const value = doc[sec];
    if (!value || typeof value !== 'object') continue;
    const rec = value as Record<string, unknown>;
    for (const k of Object.keys(rec)) {
      if (k.toLowerCase() === lowerKey) {
        const v = rec[k];
        if (v !== undefined && v !== null) return String(v);
      }
    }
  }
  return undefined;
}

/** Separar "host:porta" / "host,porta" em host + porta (quando presente). */
function splitHostPort(raw: string): { host: string; port: number | null } {
  const value = stripOuterQuotes(raw.trim());
  const match = value.match(/^(.+)[,:](\d{1,5})$/);
  if (match && !/[\\/]/.test(match[2])) {
    const port = Number(match[2]);
    if (Number.isInteger(port) && port > 0 && port < 65536) {
      return { host: match[1].trim(), port };
    }
  }
  return { host: value, port: null };
}

/**
 * Detecção tolerante do SGBD a partir de um documento .ini (dbaccess.ini ou
 * seção [DBACCESS]/[ORACLE] embutida): TYPE (qualquer seção), depois
 * CLIENTLIBRARY, depois nomes de seção (PPOSTGRES/MSSQL/ORACLE). Host/porta
 * vêm da seção do SGBD (SERVER/PORT/DATABASE), com fallbacks DBMSSERVER/
 * DBMSPORT/SERVER. Formato NOVO da TOTVS (seções [POSTGRES/alias] sem
 * SERVER/DBMSSERVER): host e nome vêm da seção do ambiente no appserver.ini
 * dos ambientes descobertos, com fallback localhost. Retorna null quando não
 * dá para classificar o tipo.
 */
export function detectDbTargetFromIni(
  doc: IniDocument,
  source: string,
  envs: ProtheusEnvironment[] = [],
): DbTarget | null {
  const type =
    classifyDbmsType(iniDocGetAny(doc, 'TYPE')) ??
    classifyDbmsType(iniDocGetAny(doc, 'CLIENTLIBRARY'));
  const sectionNames = Object.keys(doc);
  let typeSection: string | null = null;
  if (type) {
    const patterns: Record<DbmsType, RegExp> = {
      mssql: /^(dbaccess.*mssql|mssq.*)$/i,
      postgres: /^(ppostgres|postgres.*)$/i,
      oracle: /^oracle.*$/i,
    };
    typeSection =
      sectionNames.find((name) => patterns[type].test(name.trim())) ?? null;
  }
  const sectionType =
    type ??
    classifyDbmsType(
      sectionNames.find((name) =>
        /^(mssql|ppostgres|postgres|oracle)/i.test(name.trim()),
      ),
    ) ??
    null;
  if (!sectionType) return null;
  const sec = typeSection ?? '';
  const from = (key: string) =>
    sec ? iniDocGet(doc, sec, key) : iniDocGetAny(doc, key);
  const hostRaw =
    from('SERVER') ??
    from('DBMSSERVER') ??
    iniDocGetAny(doc, 'DBMSSERVER') ??
    iniDocGetAny(doc, 'SERVER');
  if (!hostRaw || !hostRaw.trim()) {
    return detectDbTargetFromVendorAliases(doc, source, envs, sectionType);
  }
  const { host, port: hostPort } = splitHostPort(hostRaw);
  if (!host) return null;
  const portRaw =
    from('PORT') ?? from('DBMSPORT') ?? iniDocGetAny(doc, 'DBMSPORT');
  const port = hostPort ?? (portRaw ? Number(portRaw.trim()) : Number.NaN);
  const finalPort =
    Number.isInteger(port) && port > 0 && port < 65536
      ? port
      : defaultDbPort(sectionType);
  const nameRaw =
    from('DATABASE') ?? from('DB') ?? iniDocGetAny(doc, 'DATABASE');
  const name = nameRaw ? stripOuterQuotes(nameRaw).trim() : '';
  return {
    type: sectionType,
    host,
    port: finalPort,
    name: name || null,
    source,
  };
}

/**
 * Porta explícita do SGBD no dbaccess.ini (formato novo): chave cujo nome
 * referencia explicitamente o servidor de banco (contém "dbms" e "port",
 * ex.: DBMSPORT) — na seção vendor que declarou o alias, senão em qualquer
 * seção. Portas do appserver/DBAccess ([TCP] Port, DBPort da seção do
 * ambiente) NUNCA entram aqui: na topologia clássica o appserver conecta no
 * serviço DBAccess (ex.: DBAccess:7890 -> banco:5432), então essas chaves
 * não dizem nada sobre a porta do SGBD.
 */
function explicitRdbmsPortFromDoc(
  doc: IniDocument,
  vendorSection: string | null,
): number | null {
  const passes: Array<string | null> = vendorSection
    ? [vendorSection.trim().toLowerCase(), null]
    : [null];
  for (const wanted of passes) {
    for (const [name, value] of Object.entries(doc)) {
      if (wanted && name.trim().toLowerCase() !== wanted) continue;
      if (!value || typeof value !== 'object') continue;
      const rec = value as Record<string, unknown>;
      for (const key of Object.keys(rec)) {
        const lower = key.toLowerCase();
        if (!lower.includes('dbms') || !lower.includes('port')) continue;
        const num = Number(stripOuterQuotes(String(rec[key] ?? '')).trim());
        if (Number.isInteger(num) && num > 0 && num < 65536) return num;
      }
    }
  }
  return null;
}

/**
 * Formato NOVO do dbaccess.ini da TOTVS: seções de vendor por alias
 * ([POSTGRES/protheus] User/Password/TableSpace/Disable, [POSTGRES]
 * environments=protheus) sem TYPE/SERVER/DBMSSERVER — o host do banco vive no
 * appserver.ini, na seção do ambiente (ex.: [LIMA] DBServer=…, DBAlias=protheus).
 * Alias: sufixo "VENDOR/alias" do nome da seção ou valor de environments=.
 * Host: qualquer seção do appserver.ini dos ambientes descobertos cujo DBAlias
 * (ou nome) case com o alias — DBServer/DbDNSSERVER/DATABASE/DBMSSERVER nessa
 * ordem, com preferência pela seção do ambiente default (App_Environment);
 * fallback localhost. Nome: o próprio alias. Porta: embutida no host
 * (DBServer=host:porta) ou chave explícita do SGBD no dbaccess.ini (ex.:
 * DBMSPORT), senão default por tipo — DBPort/Port da seção do ambiente são
 * portas do serviço DBAccess, nunca do banco, e são ignoradas aqui.
 * Retorna null quando o dbaccess.ini não permite determinar o alias (não é
 * o formato novo).
 */
function detectDbTargetFromVendorAliases(
  doc: IniDocument,
  source: string,
  envs: ProtheusEnvironment[],
  type: DbmsType,
): DbTarget | null {
  const aliases = new Map<string, string>();
  const aliasSections = new Map<string, string>();
  const addAlias = (raw: string, fromSection: string) => {
    const value = stripOuterQuotes(raw).trim();
    if (!value) return;
    const key = value.toLowerCase();
    aliases.set(key, value);
    if (!aliasSections.has(key)) aliasSections.set(key, fromSection);
  };
  for (const name of Object.keys(doc)) {
    const sectionName = name.trim();
    if (!/^(mssql|ppostgres|postgres|oracle)/i.test(sectionName)) continue;
    const slash = sectionName.indexOf('/');
    if (slash >= 0) addAlias(sectionName.slice(slash + 1), name);
    const envList = iniDocGet(doc, name, 'ENVIRONMENTS');
    if (envList)
      envList.split(/[,;]/).forEach((alias) => addAlias(alias, name));
  }
  if (aliases.size === 0) return null;
  const [fallbackName] = aliases.values();
  let host = 'localhost';
  let port: number | null = null;
  let name = fallbackName;
  for (const env of envs) {
    const defaultEnv = (env.getConfigValue('General', 'App_Environment') ?? '')
      .trim()
      .toLowerCase();
    let firstHit: { host: string; port: number | null; name: string } | null =
      null;
    let defaultHit: { host: string; port: number | null; name: string } | null =
      null;
    for (const sectionName of Object.keys(env.config)) {
      const section = env.config[sectionName];
      if (!section || typeof section !== 'object') continue;
      const dbAlias = stripOuterQuotes(
        iniDocGet(env.config, sectionName, 'DBALIAS') ?? '',
      ).trim();
      let matchedAlias: string | null = null;
      if (dbAlias && aliases.has(dbAlias.toLowerCase())) {
        matchedAlias = dbAlias;
      } else if (aliases.has(sectionName.trim().toLowerCase())) {
        matchedAlias = aliases.get(sectionName.trim().toLowerCase()) ?? null;
      }
      if (!matchedAlias) continue;
      const hostRaw =
        iniDocGet(env.config, sectionName, 'DBSERVER') ??
        iniDocGet(env.config, sectionName, 'DBDNSSERVER') ??
        iniDocGet(env.config, sectionName, 'DATABASE') ??
        iniDocGet(env.config, sectionName, 'DBMSSERVER');
      if (!hostRaw || !hostRaw.trim()) continue;
      const split = splitHostPort(hostRaw);
      if (!split.host) continue;
      // DBPort/Port da seção do ambiente apontam para o serviço DBAccess
      // (topologia clássica: appserver -> DBAccess:7890 -> banco), nunca para
      // o SGBD — aqui só a porta embutida no host (DBServer=host:porta) vale.
      const hit = {
        host: split.host,
        port: split.port,
        name: dbAlias || matchedAlias,
      };
      if (sectionName.trim().toLowerCase() === defaultEnv) {
        defaultHit = hit;
        break;
      }
      firstHit = firstHit ?? hit;
    }
    const hit = defaultHit ?? firstHit;
    if (hit) {
      host = hit.host;
      port = hit.port;
      name = hit.name;
      break;
    }
  }
  const explicitPort = explicitRdbmsPortFromDoc(
    doc,
    aliasSections.get(name.toLowerCase()) ?? null,
  );
  return {
    type,
    host,
    port: port ?? explicitPort ?? defaultDbPort(type),
    name,
    source,
  };
}

/**
 * Fallback appserver: seção [ORACLE] direta (SERVER/PORT) ou [DBACCESS]
 * embutida com CLIENTLIBRARY (DBMSSERVER/DBMSPORT). A chave SERVER da
 * [DBACCESS] do appserver aponta para o DBAccess, não para o banco — só
 * DBMSSERVER é usado como host do SGBD aqui.
 */
export function detectDbTargetFromAppserver(
  env: ProtheusEnvironment,
): DbTarget | null {
  const oracleServer = (env.getConfigValue('ORACLE', 'SERVER') ?? '').trim();
  if (oracleServer) {
    const { host, port } = splitHostPort(oracleServer);
    const portRaw = Number((env.getConfigValue('ORACLE', 'PORT') ?? '').trim());
    return {
      type: 'oracle',
      host,
      port: port ?? (Number.isInteger(portRaw) && portRaw > 0 ? portRaw : 1521),
      name: null,
      source: env.iniPath,
    };
  }
  const clientLibrary = env.getConfigValue('DBACCESS', 'CLIENTLIBRARY');
  const type = classifyDbmsType(clientLibrary);
  if (!type) return null;
  const hostRaw = (env.getConfigValue('DBACCESS', 'DBMSSERVER') ?? '').trim();
  if (!hostRaw) return null;
  const { host, port } = splitHostPort(hostRaw);
  const portRaw = Number(
    (env.getConfigValue('DBACCESS', 'DBMSPORT') ?? '').trim(),
  );
  return {
    type,
    host,
    port:
      port ??
      (Number.isInteger(portRaw) && portRaw > 0
        ? portRaw
        : defaultDbPort(type)),
    name: (env.getConfigValue('DBACCESS', 'DATABASE') ?? '').trim() || null,
    source: env.iniPath,
  };
}

/** Identificador SQL Server: [A-Za-z0-9_-] (sem ] ou ; — injeção impossível). */
export function validateMssqlIdentifier(value: unknown, label: string): string {
  const name = String(value ?? '').trim();
  if (!name) {
    throw new BadRequestException(`Informe "${label}" com um valor válido.`);
  }
  if (!/^[A-Za-z0-9_-]+$/.test(name)) {
    throw new BadRequestException(
      `"${label}" usa caracteres não suportados (use letras, números, hífen ou _): "${name}".`,
    );
  }
  return name;
}

/** Owner/schema Oracle: [A-Za-z0-9_$#] (SQL nunca concatenado sem validação). */
export function validateOracleSchema(value: unknown): string {
  const name = String(value ?? '').trim();
  if (!name) {
    throw new BadRequestException(
      'Informe "schema" (owner) com um valor válido.',
    );
  }
  if (!/^[A-Za-z0-9_$#]+$/.test(name)) {
    throw new BadRequestException(
      `"schema" usa caracteres não suportados (use letras, números, _, $ ou #): "${name}".`,
    );
  }
  return name;
}

/** Nome de banco PostgreSQL (mesma régua do dbclone). */
export function validatePgDatabaseName(value: unknown): string {
  const name = String(value ?? '').trim();
  if (!name) {
    throw new BadRequestException(
      'Informe "database" (nome do banco) com um valor válido.',
    );
  }
  if (!/^[a-zA-Z0-9_$-]+$/.test(name)) {
    throw new BadRequestException(
      `"database" usa caracteres não suportados (use letras, números, _ ou $): "${name}".`,
    );
  }
  return name;
}

/** `[nome]` com `]` escapado — identificador seguro em SQL Server. */
export function bracketQuoteIdent(name: string): string {
  return `[${name.replace(/\]/g, ']]')}]`;
}

/** Tolerante a vírgula decimal (locale pt-BR do servidor SQL). */
function parseNumberTolerant(raw: string): number {
  const text = raw.trim().replace(/\s/g, '');
  const match = text.match(/^-?\d+(?:[.,]\d+)?/);
  if (!match) return Number.NaN;
  return Number(match[0].replace(',', '.'));
}

/** 'yyyy-mm-dd hh:mm:ss' → Date (sqlcmd com estilo 120 / TO_CHAR). */
function parseDbDate(raw: string): Date | null {
  const text = raw.trim();
  if (!text || /^null$/i.test(text) || /^nunca$/i.test(text)) return null;
  const normalized = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/.exec(text);
  const parsed = new Date(
    normalized ? `${normalized[1]}T${normalized[2]}Z` : text,
  );
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/** Linhas não vazias de uma saída sqlcmd/psql -tA. */
function outputRows(stdout: string): string[] {
  return stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/** Redact da senha no texto de erro + tail de no máximo 500 chars. */
export function dbErrorTail(error: unknown, password?: string): string {
  const err = error as { stderr?: unknown; message?: unknown } | null;
  let text = String(
    (err && typeof err.stderr === 'string' && err.stderr.trim()) ||
      (err && err.message) ||
      error ||
      'erro desconhecido',
  );
  const pass = String(password ?? '').trim();
  if (pass) text = text.split(pass).join('***');
  text = text.replace(/\s+/g, ' ').trim();
  if (text.length > DB_ERROR_TAIL_MAX) {
    text = '…' + text.slice(text.length - DB_ERROR_TAIL_MAX);
  }
  return text;
}

/** Rótulo PT-BR do SGBD (mensagens de operador). */
function dbToolLabel(type: DbmsType): string {
  if (type === 'mssql') return 'SQL Server';
  if (type === 'oracle') return 'Oracle';
  return 'PostgreSQL';
}

const INI_SECTION_HEADER_RE = /^\s*\[(.+)\]\s*$/;
const INI_KEY_LINE_RE = /^(\s*)([A-Za-z0-9_.-]+)(\s*=\s*)(.*)$/;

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
    return {
      sectionFound: true,
      changed: true,
      content: out.join(eol),
      expected,
    };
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
    out.splice(pos, 0, ...inserts.map((op) => `${op.key}=${op.value ?? ''}`));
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
  const letter = String(value ?? '')
    .trim()
    .toUpperCase();
  if (!/^[A-Z]$/.test(letter)) {
    throw new BadRequestException(
      `Informe "drive" com uma única letra de unidade (ex.: E).`,
    );
  }
  return letter;
}

/** Normaliza caminho para comparação: minúsculas, barra única, sem trailing slash. */
function normalizeWinPath(path: string): string {
  return path.trim().replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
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
  const raw = String(value ?? '')
    .trim()
    .toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'on' || raw === 'yes';
}

/**
 * Utilitários de diagnóstico e performance do artigo TOTVS "Lentidão no
 * Protheus 12": checkup de performance (10 verificações), limpeza da pasta
 * system (arquivos temporários sc* e *.tmp), plano de energia Alto Desempenho
 * e indexação de disco.
 */
@Injectable()
export class UtilsService {
  private readonly logger = new Logger(UtilsService.name);
  // Limpeza em curso + último resultado — alimenta GET cleanup-status para
  // retomada após F5. Em memória, como os demais busies.
  private cleanupBusy: { root: string; total: number } | null = null;
  private tskBusy: { total: number } | null = null;
  private lastTskResult: { result: TskCleanupResult; at: string } | null = null;
  private lastCleanupResult: { result: CleanupResult; at: string } | null =
    null;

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
      this.loadSpecialIni('license'),
      this.loadSpecialIni('dbaccess'),
    ]);
    const checks: Array<{
      id: string;
      title: string;
      docsUrl: string;
      run: () => Promise<Partial<CheckupItem>>;
    }> = [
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
        run: () => this.checkDbaccessColocation(dbaccessIni, envs),
      },
      {
        id: 'versions',
        title: 'Versão dos binários dos serviços',
        docsUrl: TOTVS_DOCS_URL,
        run: () => this.checkVersions(envs),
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
        `if ($v) { Write-Output ('TYPE=' + $v.DriveType); Write-Output ('INDEXING=' + $v.IndexingEnabled) } else { Write-Output 'ABSENT' }; ` +
        `$d = Get-Partition -DriveLetter ${letter} -ErrorAction SilentlyContinue | Get-Disk; ` +
        `if ($d) { Write-Output ('BUSTYPE=' + $d.BusType) } else { Write-Output 'BUSTYPE=UNKNOWN' }`,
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
    const indexing = out.match(/^INDEXING=(True|False)\s*$/im)?.[1];
    const bustype = out.match(/^BUSTYPE=([^\r\n]+?)\s*$/m)?.[1];
    if (type && type !== '3') {
      return {
        status: 'ok',
        detail: `Volume ${letter}: não é disco fixo local (tipo ${type}) — indexação local não se aplica.`,
        fixAction: null,
        data: { drives, drive: letter },
      };
    }
    if (bustype && bustype.toLowerCase() === 'usb') {
      return {
        status: 'ok',
        detail: `Volume ${letter}: em disco USB/removível — a recomendação de desabilitar indexação se aplica apenas a discos locais fixos.`,
        fixAction: null,
        data: { drives, drive: letter, bustype: 'USB' },
      };
    }
    if (indexing && indexing.toLowerCase() === 'true') {
      return {
        status: 'warn',
        detail: `Indexação de arquivo ATIVA no volume ${letter}: (onde fica o protheus_data) — a TOTVS recomenda desabilitá-la para reduzir I/O desnecessário.`,
        fixAction: 'disable-indexing',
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
    const byRoot = new Map<
      string,
      Array<{ service: string; rootPath: string }>
    >();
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
   *
   * Nova lógica: compara o IP do banco (das Configurações do PACA) com o IP
   * do DBACCESS (do appserver.ini do Principal). O IP do banco NÃO está nos
   * .ini — está no ODBC e salvo nas Configurações.
   *
   * 1. Detecta tipo de banco (MSSQL/PostgreSQL/Oracle) no dbaccess.ini ou appserver.ini
   * 2. Lê IP do banco das Configurações (dbclone.host / pgclone.host / oracleclone.host)
   * 3. Lê IP do DBACCESS do appserver.ini do Principal (principalDbHost)
   * 4. Resolve ambos para IP e compara
   */
  private async checkDbaccessColocation(
    dbaccessIni: IniFile | null,
    envs: ProtheusEnvironment[] = [],
  ): Promise<Partial<CheckupItem>> {
    // 1. Detecta tipo de banco
    const dbType = this.detectDatabaseType(dbaccessIni, envs);
    if (!dbType) {
      return {
        status: 'ok',
        detail:
          'Tipo de banco não identificado — não foi possível verificar colocação.',
        fixAction: null,
      };
    }

    // 2. IP do banco vem das Configurações do PACA
    const dbHostSetting = this.getDbHostSettingKey(dbType);
    const dbHost = (this.settings.get(dbHostSetting) ?? '').trim();
    if (!dbHost) {
      return {
        status: 'warn',
        detail:
          `IP do banco (${dbHostSetting}) não configurado na página Configurações do PACA — ` +
          `não foi possível verificar se o DBAccess está na mesma máquina do banco. ` +
          `Configure o IP do banco em Configurações > Clonagem de Banco (${dbType.toUpperCase()}) para habilitar esta verificação.`,
        fixAction: null,
      };
    }

    // 3. IP do DBACCESS vem do appserver.ini do Principal (prioridade)
    // Fallback: dbaccess.ini legado ([DBAccess] Server=) ou appserver.ini dos ambientes
    const principal = await this.principalDbHost().catch(() => null);
    let dbaccessHost = principal?.host?.trim();
    let dbaccessSource = principal
      ? `appserver.ini do Principal (${principal.source})`
      : '';

    if (!dbaccessHost && dbaccessIni) {
      // Fallback: dbaccess.ini legado com [DBAccess] Server=
      const legacyServer = dbaccessIni.get('DBAccess', 'Server')?.trim();
      if (legacyServer) {
        dbaccessHost = legacyServer;
        dbaccessSource = 'dbaccess.ini (legado)';
      }
    }
    if (!dbaccessHost) {
      // Fallback: appserver.ini dos ambientes descobertos ([DBAccess] Server= ou [Ambiente] DBServer/DBMSSERVER)
      for (const env of envs) {
        const fromEnv =
          env.getConfigValue('DBAccess', 'Server') ??
          env.getConfigValue('DBAccess', 'DBMSSERVER') ??
          env.getConfigValue('General', 'DBServer') ??
          env.getConfigValue('General', 'DBMSSERVER');
        if (fromEnv) {
          dbaccessHost = fromEnv.trim();
          dbaccessSource = `${env.iniPath} [${env.getConfigValue('General', 'App_Environment') || 'env'}]`;
          break;
        }
      }
    }

    if (!dbaccessHost) {
      return {
        status: 'ok',
        detail:
          'Não foi possível obter IP do DBACCESS (Principal não configurado, dbaccess.ini sem [DBAccess] Server=, ambientes sem DBServer/DBMSSERVER).',
        fixAction: null,
      };
    }

    // 4. Resolve ambos para IP e compara
    return this.compareDbAndDbaccessHosts(
      dbHost,
      dbaccessHost,
      dbType,
      dbaccessSource,
    );
  }

  /**
   * Detecta o tipo de banco (mssql/postgres/oracle) a partir do dbaccess.ini
   * ou, se não der, do appserver.ini dos ambientes descobertos.
   */
  private detectDatabaseType(
    dbaccessIni: IniFile | null,
    envs: ProtheusEnvironment[],
  ): DbmsType | null {
    // Tenta primeiro no dbaccess.ini
    if (dbaccessIni) {
      const type =
        classifyDbmsType(dbaccessIni.getFromAnySection('TYPE')) ??
        classifyDbmsType(dbaccessIni.getFromAnySection('CLIENTLIBRARY'));
      if (type) return type;
      // Formato novo: procura seções MSSQL/POSTGRES/ORACLE
      for (const secName of Object.keys(dbaccessIni.document)) {
        const upper = secName.trim().toUpperCase();
        if (upper.startsWith('MSSQL')) return 'mssql';
        if (upper.startsWith('POSTGRES') || upper.startsWith('PPOSTGRES'))
          return 'postgres';
        if (upper.startsWith('ORACLE')) return 'oracle';
      }
    }
    // Fallback: procura no appserver.ini dos ambientes
    for (const env of envs) {
      const clientLib = env.getConfigValue('DBACCESS', 'CLIENTLIBRARY');
      const type = classifyDbmsType(clientLib);
      if (type) return type;
      const dbmsType =
        env.getConfigValue('DBACCESS', 'TYPE') ??
        env.getConfigValue('General', 'TYPE');
      const type2 = classifyDbmsType(dbmsType);
      if (type2) return type2;
    }
    return null;
  }

  /** Chave de configuração do IP do banco conforme o tipo. */
  private getDbHostSettingKey(dbType: DbmsType): string {
    switch (dbType) {
      case 'mssql':
        return 'dbclone.host';
      case 'postgres':
        return 'pgclone.host';
      case 'oracle':
        return 'oracleclone.host';
    }
  }

  /**
   * Compara IP do banco (das Configurações) com IP do DBACCESS.
   * Resolve hostnames para IPs antes de comparar.
   */
  private async compareDbAndDbaccessHosts(
    dbHost: string,
    dbaccessHost: string,
    dbType: DbmsType,
    dbaccessSource: string = '',
  ): Promise<Partial<CheckupItem>> {
    const [dbIps, dbaccessIps] = await Promise.all([
      this.resolveHostToIps(dbHost),
      this.resolveHostToIps(dbaccessHost),
    ]);

    if (dbIps.length === 0 || dbaccessIps.length === 0) {
      return {
        status: 'ok',
        detail: `Não foi possível resolver IPs para comparação (banco: ${dbHost}, DBACCESS: ${dbaccessHost}).`,
        fixAction: null,
      };
    }

    const dbIpSet = new Set(dbIps.map((ip) => ip.toLowerCase()));
    const isColocated = dbaccessIps.some((ip) => dbIpSet.has(ip.toLowerCase()));

    const sourceInfo = dbaccessSource ? ` — ${dbaccessSource}` : '';

    if (isColocated) {
      return {
        status: 'critical',
        detail:
          `O DBAccess está na MESMA máquina do banco de dados ` +
          `(banco: ${dbHost} → ${dbIps.join(', ')}, DBACCESS: ${dbaccessHost} → ${dbaccessIps.join(', ')})${sourceInfo} — ` +
          'a recomendação oficial TOTVS é rodar o DBAccess junto à aplicação, não no servidor de banco.',
        fixAction: null,
      };
    }

    return {
      status: 'ok',
      detail:
        `DBAccess (${dbaccessHost} → ${dbaccessIps.join(', ')}) e banco ` +
        `(${dbHost} → ${dbIps.join(', ')}) estão em máquinas separadas — conforme a recomendação TOTVS.${sourceInfo}`,
      fixAction: null,
    };
  }

  /**
   * Resolve hostname para lista de IPs (IPv4/IPv6). Inclui o próprio hostname
   * na lista para comparação textual também.
   */
  private async resolveHostToIps(host: string): Promise<string[]> {
    const h = host.trim();
    if (!h) return [];
    const ips: string[] = [h.toLowerCase()]; // inclui o hostname original
    // Se já parece um IP (IPv4 ou IPv6), não tenta resolver DNS
    const isIp =
      /^(\d{1,3}\.){3}\d{1,3}$/.test(h) || /^\[?[0-9a-f:]+\]?$/i.test(h);
    if (!isIp) {
      try {
        const looked = await Promise.race([
          dnsPromises.lookup(h, { all: true }),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('timeout')), 2000),
          ),
        ]);
        for (const a of looked) {
          if (a.address) ips.push(a.address.toLowerCase());
        }
      } catch {
        // ignora falha de resolução/timeout
      }
    }
    // Remove duplicatas
    return [...new Set(ips)];
  }

  /**
   * Host do banco na visão do Principal: `[DBAccess] Server=` do
   * appserver.ini do ambiente Principal (primaryProdIni ou 1º prodIni da
   * config `rpo.<lastRpoEnv>`), senão `DBServer`/`DBMSSERVER` da seção do
   * ambiente (explícita `::ENV`, default `App_Environment`, ou primeira com
   * a chave). Sem Principal configurado ou sem chave, retorna null.
   */
  private async principalDbHost(): Promise<{
    host: string;
    source: string;
  } | null> {
    try {
      const lastEnv = (this.settings.rpoEnvId() ?? '').trim();
      if (!lastEnv) return null;
      const raw = (this.settings.get(`rpo.${lastEnv}`) ?? '').trim();
      if (!raw) return null;
      let cfg: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return null;
        }
        cfg = parsed as Record<string, unknown>;
      } catch {
        return null;
      }
      const prodInis = Array.isArray(cfg.prodInis)
        ? cfg.prodInis.map((p) => String(p ?? '').trim()).filter(Boolean)
        : [];
      // Múltiplos principais: usa o primeiro da lista como referência
      // (todos devem manter o mesmo RPO; a visão de banco do primeiro vale)
      const primaryList = Array.isArray(cfg.primaryProdInis)
        ? cfg.primaryProdInis.map((p) => String(p ?? '').trim()).filter(Boolean)
        : [];
      const primary =
        primaryList[0] ||
        String(cfg.primaryProdIni ?? '').trim() ||
        prodInis[0] ||
        '';
      if (!primary) return null;
      const sep = primary.indexOf('::');
      const iniPath = (sep >= 0 ? primary.slice(0, sep) : primary).trim();
      const envName = sep >= 0 ? primary.slice(sep + 2).trim() : '';
      if (!iniPath) return null;
      const ini = await IniFile.read(iniPath).catch(() => null);
      if (!ini) return null;
      const server = (ini.get('DBAccess', 'Server') ?? '').trim();
      if (server) return { host: server, source: `${iniPath} [DBAccess]` };
      const doc = ini.document;
      const defaultEnv = (ini.get('General', 'App_Environment') ?? '').trim();
      const ordered = [envName, defaultEnv, ...Object.keys(doc)];
      const seen = new Set<string>();
      for (const sec of ordered) {
        const name = String(sec ?? '').trim();
        if (!name) continue;
        const key = name.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        const hit = (
          iniDocGet(doc, name, 'DBServer') ??
          iniDocGet(doc, name, 'DBMSSERVER') ??
          ''
        ).trim();
        if (hit) return { host: hit, source: `${iniPath} [${name}]` };
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * Veredito com DNS: além da comparação textual (loopback/hostname),
   * resolve o nome e compara com os IPs locais. Nome que não resolve nem
   * casa volta `separate` (remoto provável); vazio volta `unknown`.
   */
  private async colocationVerdictFromHost(
    host: string,
  ): Promise<'colocated' | 'separate' | 'unknown'> {
    const h = String(host ?? '').trim();
    if (!h) return 'unknown';
    const locals = await this.localMachineNames().catch((): string[] => []);
    if (colocationVerdictFromDbAddress(h, locals) === 'colocated') {
      return 'colocated';
    }
    try {
      const looked: string[] = await Promise.race([
        dnsPromises.lookup(h, { all: true }).then(
          (list) => list.map((a) => String(a.address ?? '').toLowerCase()),
          () => [] as string[],
        ),
        new Promise<string[]>((resolve) => {
          const t = setTimeout(() => resolve([]), 4000);
          (t as unknown as { unref?: () => void }).unref?.();
        }),
      ]);
      const set = new Set(locals);
      if (looked.some((a) => a && set.has(a))) return 'colocated';
    } catch {
      /* nome não resolve: mantém o veredito textual */
    }
    return 'separate';
  }

  /** Item pronto a partir de um host resolvido (qualquer fonte). */
  private async colocationResult(
    host: string,
    where: string,
  ): Promise<Partial<CheckupItem>> {
    const verdict = await this.colocationVerdictFromHost(host).catch(
      (): 'colocated' | 'separate' | 'unknown' => 'unknown',
    );
    if (verdict === 'colocated') {
      return {
        status: 'critical',
        detail:
          `O DBAccess está na MESMA máquina do banco de dados (${host.trim()} — ${where}) — ` +
          'a recomendação oficial TOTVS é rodar o DBAccess junto à aplicação, não no servidor de banco.',
        fixAction: null,
      };
    }
    if (verdict === 'separate') {
      return {
        status: 'ok',
        detail: `DBAccess em ${hostname()} e banco em ${host.trim()} (${where}) — separados conforme a recomendação TOTVS.`,
        fixAction: null,
      };
    }
    return {
      status: 'ok',
      detail:
        `Host do banco (${host.trim()}) sem resolução conclusiva (${where}) — ` +
        'não foi possível determinar a colocação.',
      fixAction: null,
    };
  }

  /**
   * Prova viva de colocação (formato novo do dbaccess.ini, sem `Server=`):
   * resolve o SGBD/alvo, pergunta ao próprio banco seu endereço
   * (`inet_server_addr` no Postgres, `local_net_address` no SQL Server) e
   * compara com a máquina local. Sem credencial salva não há o que tentar
   * além de auth local (trust/Windows) — qualquer falha vira "indeterminado",
   * nunca veredito. Oracle: sem tentativa séria sem credencial.
   */
  private async checkDbaccessColocationLive(
    dbaccessIni: IniFile,
    envs: ProtheusEnvironment[],
  ): Promise<Partial<CheckupItem>> {
    const undetermined = (why: string): Partial<CheckupItem> => ({
      status: 'ok',
      detail:
        `Host do banco não resolvido no dbaccess.ini (${why}) — ` +
        'não foi possível determinar a colocação.',
      fixAction: null,
    });
    let target: DbTarget | null = null;
    try {
      target = detectDbTargetFromIni(
        dbaccessIni.document,
        dbaccessIni.path,
        envs,
      );
    } catch {
      return undetermined('formato não reconhecido');
    }
    if (!target) return undetermined('SGBD não detectado');
    if (target.type === 'oracle') {
      // Oracle sem Server= só é testável com credencial salva (ver Configurações)
      const oracleUser = (this.settings.get('oracleclone.user') ?? '').trim();
      const oraclePsw = this.settings.get('oracleclone.password') ?? '';
      const oracleSvc = (this.settings.get('oracleclone.service') ?? '').trim();
      if (!oracleUser || !oraclePsw || !oracleSvc) {
        return undetermined(
          'Oracle exige acesso salvo em Configurações (usuário, senha e service)',
        );
      }
    }
    const tool = await this.checkDbTool(target.type);
    if (!tool.available) {
      return undetermined(`ferramenta ${tool.name ?? 'cliente'} indisponível`);
    }
    const answer = await this.probeDbServerAddress(target, tool.name).catch(
      () => null,
    );
    if (!answer) {
      return undetermined('banco inacessível sem credencial');
    }
    const verdict = await this.colocationVerdictFromHost(answer).catch(
      (): 'colocated' | 'separate' | 'unknown' => 'unknown',
    );
    if (verdict === 'colocated') {
      return {
        status: 'critical',
        detail:
          `O DBAccess está na MESMA máquina do banco de dados (o próprio banco respondeu ${answer}) — ` +
          'a recomendação oficial TOTVS é rodar o DBAccess junto à aplicação, não no servidor de banco.',
        fixAction: null,
      };
    }
    if (verdict === 'separate') {
      return {
        status: 'ok',
        detail: `DBAccess em ${hostname()} e banco em ${answer} — separados conforme a recomendação TOTVS.`,
        fixAction: null,
      };
    }
    return undetermined('resposta vazia do banco');
  }

  /**
   * Pergunta ao banco seu próprio endereço, tentando `localhost` antes do
   * host detectado (recusa local é instantânea; evita timeout quando não há
   * banco aqui). Usa a credencial salva em Configurações quando existe
   * (PG: usuário salvo ou `postgres`; MSSQL: salva ou Windows auth `-E`;
   * Oracle: salva + service salvo via EZCONNECT); sem nada, tenta auth
   * local e falha rápido. Retorna a primeira linha não vazia ou null.
   */
  private async probeDbServerAddress(
    target: DbTarget,
    toolName: string | null,
  ): Promise<string | null> {
    const savedUser =
      target.type === 'postgres'
        ? (this.settings.get('pgclone.user') ?? '').trim()
        : target.type === 'mssql'
          ? (this.settings.get('dbclone.user') ?? '').trim()
          : (this.settings.get('oracleclone.user') ?? '').trim();
    const savedPsw =
      target.type === 'postgres'
        ? (this.settings.get('pgclone.password') ?? '')
        : target.type === 'mssql'
          ? (this.settings.get('dbclone.password') ?? '')
          : (this.settings.get('oracleclone.password') ?? '');
    const hosts: string[] = [];
    for (const h of ['localhost', target.host]) {
      const t = String(h ?? '').trim();
      if (t && !hosts.some((x) => x.toLowerCase() === t.toLowerCase())) {
        hosts.push(t);
      }
    }
    for (const host of hosts) {
      try {
        let out: string;
        if (target.type === 'postgres') {
          out = await this.psqlExec(
            toolName ?? 'psql',
            { ...target, host },
            target.name ?? 'postgres',
            ['-w', '-tAc', 'SELECT inet_server_addr()'],
            {
              host,
              port: target.port,
              user: savedUser || 'postgres',
              password: savedPsw,
            },
            DB_LIVE_PROBE_TIMEOUT_MS,
          );
        } else if (target.type === 'mssql') {
          const creds: DbCreds = savedUser
            ? { user: savedUser, password: savedPsw || undefined }
            : {};
          out = await this.sqlcmdExec(
            { ...target, host },
            null,
            "SELECT CONNECTIONPROPERTY('local_net_address')",
            creds,
            DB_LIVE_PROBE_TIMEOUT_MS,
          );
        } else {
          const svc = (this.settings.get('oracleclone.service') ?? '').trim();
          const svcKind = normalizeOracleServiceKind(
            this.settings.get('oracleclone.serviceKind'),
          );
          if (!svc) return null;
          out = await this.runSqlplusScript(
            { ...target, host },
            "SELECT SYS_CONTEXT('USERENV','SERVER_HOST') FROM DUAL;",
            {
              user: savedUser,
              password: savedPsw,
              tns:
                svcKind === 'sid'
                  ? `${host}:${target.port}:${svc}`
                  : `${host}:${target.port}/${svc}`,
            },
            DB_LIVE_PROBE_TIMEOUT_MS,
          );
        }
        const line = out
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find(Boolean);
        if (line) return line;
      } catch {
        /* próximo candidato */
      }
    }
    return null;
  }

  /** Hostname (curto e FQDN) + todos os IPs locais, para a comparação. */
  private async localMachineNames(): Promise<string[]> {
    const names = new Set<string>();
    try {
      const h = hostname().trim();
      if (h) {
        names.add(h.toLowerCase());
        const short = h.split('.')[0];
        if (short) names.add(short.toLowerCase());
      }
    } catch {
      /* sem hostname: segue com IPs */
    }
    try {
      const ifaces = await si.networkInterfaces();
      for (const ni of Array.isArray(ifaces) ? ifaces : []) {
        const rec = ni as unknown as Record<string, unknown>;
        for (const key of ['ip4', 'ip6']) {
          const v = String(rec[key] ?? '')
            .trim()
            .toLowerCase()
            .split('%')[0];
          if (v) names.add(v);
        }
      }
    } catch {
      /* sem interfaces: segue com hostname */
    }
    return [...names];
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
      const signatures = new Set(found.map((f) => `${f.size}::${f.mtimeMs}`));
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
  getCleanupStatus(): {
    busy: boolean;
    root: string | null;
    total: number;
    last: { result: CleanupResult; at: string } | null;
    tskBusy: boolean;
    tskTotal: number;
    lastTsk: { result: TskCleanupResult; at: string } | null;
  } {
    return {
      busy: this.cleanupBusy !== null,
      root: this.cleanupBusy?.root ?? null,
      total: this.cleanupBusy?.total ?? 0,
      last: this.lastCleanupResult,
      tskBusy: this.tskBusy !== null,
      tskTotal: this.tskBusy?.total ?? 0,
      lastTsk: this.lastTskResult,
    };
  }

  async runSystemCleanup(
    rootPath: string,
    actor = 'web-ui',
  ): Promise<CleanupResult> {
    const startedAt = Date.now();
    const systemDir = join(rootPath, 'system');
    const files = await this.listCleanupFiles(systemDir);
    const job = { root: systemDir, total: files.length };
    this.cleanupBusy = job;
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
    const result: CleanupResult = {
      ok: failed.length === 0,
      path: systemDir,
      removed: removed.length,
      bytes,
      skipped: skipped.length,
      skippedFiles: skipped,
      failed,
      durationMs,
    };
    try {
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
    } finally {
      if (this.cleanupBusy === job) this.cleanupBusy = null;
    }
    this.lastCleanupResult = {
      result,
      at: new Date().toISOString(),
    };
    this.logger.log(
      `Limpeza da pasta system "${systemDir}" por "${actor}": ${removed.length} removido(s) (${bytes} bytes), ${skipped.length} pulado(s), ${failed.length} falha(s).`,
    );
    return result;
  }

  /**
   * Varre as pastas bin dos ambientes descobertos (só o topo, sem recursão)
   * procurando os TSK de atualização (nomes exatos). Só leitura.
   */
  private async listTskFiles(): Promise<{
    folders: string[];
    files: TskFileEntry[];
  }> {
    const binPath = (this.settings.binPath() ?? '').trim();
    if (!binPath) {
      throw new BadRequestException(
        'Nenhuma pasta bin configurada — escaneie os ambientes em Serviços primeiro.',
      );
    }
    const inis = await this.discovery.listIniFiles(binPath);
    const folders = [...new Set(inis.map((f) => dirname(f)))].sort((a, b) =>
      a.localeCompare(b),
    );
    const files: TskFileEntry[] = [];
    for (const folder of folders) {
      let entries: string[];
      try {
        entries = await readdir(folder);
      } catch {
        continue;
      }
      for (const name of entries) {
        if (!TSK_FILENAMES.includes(name.toLowerCase())) continue;
        const full = join(folder, name);
        try {
          const info = await stat(full);
          if (!info.isFile()) continue;
          files.push({
            name,
            folder,
            size: info.size,
            mtime: info.mtime.toISOString(),
          });
        } catch {
          /* sumiu ou travado entre readdir e stat: pula */
        }
      }
    }
    files.sort(
      (a, b) =>
        a.folder.localeCompare(b.folder) || a.name.localeCompare(b.name),
    );
    return { folders, files };
  }

  /** Prévia seca: quais TSK seriam apagados (não apaga nada). */
  async previewTskCleanup(): Promise<TskPreview> {
    const { files } = await this.listTskFiles();
    const folders = [...new Set(files.map((f) => f.folder))].sort((a, b) =>
      a.localeCompare(b),
    );
    return {
      ok: true,
      folders,
      totalFiles: files.length,
      totalBytes: files.reduce((sum, f) => sum + f.size, 0),
      files: files.slice(0, CLEANUP_FILE_CAP),
    };
  }

  /**
   * Apaga os TSK de atualização das pastas bin. Sem período de graça (são
   * marcadores órfãos de update, não temporários em uso); cada falha é
   * registrada sem abortar as demais.
   */
  async runTskCleanup(actor = 'web-ui'): Promise<TskCleanupResult> {
    const startedAt = Date.now();
    const { folders, files } = await this.listTskFiles();
    const job = { total: files.length };
    this.tskBusy = job;
    const removed: string[] = [];
    const failed: Array<{ file: string; error: string }> = [];
    let bytes = 0;
    try {
      const outcomes = await Promise.allSettled(
        files.map(async (file) => {
          await unlink(join(file.folder, file.name));
          removed.push(`${file.folder}\\${file.name}`);
          bytes += file.size;
        }),
      );
      outcomes.forEach((outcome, i) => {
        if (outcome.status === 'rejected') {
          failed.push({
            file: `${files[i].folder}\\${files[i].name}`,
            error: errorMessage(outcome.reason),
          });
        }
      });
    } finally {
      if (this.tskBusy === job) this.tskBusy = null;
    }
    const durationMs = Date.now() - startedAt;
    const result: TskCleanupResult = {
      ok: failed.length === 0,
      folders,
      removed: removed.length,
      bytes,
      failed,
      durationMs,
    };
    this.lastTskResult = { result, at: new Date().toISOString() };
    this.audit.record({
      actor,
      action: 'Remoção de TSK',
      target: 'pastas binário do Protheus',
      result: failed.length > 0 ? 'failure' : 'success',
      detail: { folders, removed: removed.length, bytes, failed },
    });
    this.logger.log(
      `Remoção de TSK por "${actor}": ${removed.length} removido(s) (${bytes} bytes), ${failed.length} falha(s).`,
    );
    return result;
  }

  /** Lista os arquivos limpáveis do TOPO da pasta system (não desce subpastas). */
  private async listCleanupFiles(
    systemDir: string,
  ): Promise<CleanupFileInternal[]> {
    let dirents: Dirent[];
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
  async setPowerPlan(actor = 'web-ui'): Promise<{
    ok: boolean;
    before: string;
    after: string;
    already?: boolean;
  }> {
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

  /** Desabilita a indexação de arquivo de um volume (ex.: onde fica o protheus_data). */
  async disableVolumeIndexing(
    drive: string,
    actor = 'web-ui',
  ): Promise<{ ok: boolean; drive: string; before: string; after: string }> {
    const letter = validateDriveLetter(drive);
    const out = await this.runPowerShell(
      `$ErrorActionPreference = 'Stop'; ` +
        `try { ` +
        `$before = (Get-CimInstance Win32_Volume -Filter "DriveLetter='${letter}:'").IndexingEnabled; ` +
        `if ($null -eq $before) { Write-Output 'ABSENT' } else { ` +
        `[System.IO.File]::SetAttributes('${letter}:\\', [System.IO.FileAttributes]::NotContentIndexed); ` +
        `$after = (Get-CimInstance Win32_Volume -Filter "DriveLetter='${letter}:'").IndexingEnabled; ` +
        `Write-Output ('BEFORE=' + $before); ` +
        `Write-Output ('AFTER=' + $after) } ` +
        `} catch { Write-Output ('ERROR=' + $_.Exception.Message) }`,
    );
    if (/^ABSENT\s*$/m.test(out)) {
      throw new BadRequestException(
        `Volume ${letter}: não encontrado neste servidor — verifique a letra da unidade.`,
      );
    }
    const psError = out.match(/^ERROR=([^\r\n]+?)\s*$/m)?.[1];
    if (psError) {
      throw new BadRequestException(
        `Falha ao desabilitar a indexação do volume ${letter}: ${psError.trim()}`,
      );
    }
    const before =
      out.match(/^BEFORE=(True|False)\s*$/im)?.[1] ?? 'desconhecido';
    const afterRaw =
      out.match(/^AFTER=(True|False|ABSENT)\s*$/im)?.[1] ?? 'desconhecido';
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

  // ------------------------------------------- achados de lentidão no .ini

  /**
   * Análise de lentidão nos appserver.ini descobertos (artigo TOTVS "Lentidão
   * no Protheus 12"): lista achados de configuração conhecidos por causar
   * lentidão, cada um com correção opcional via `POST ini-perf-fix`. Falha
   * individual de um servidor vira item com `error` — nunca rejeita o
   * relatório todo.
   */
  async getIniPerfFindings(): Promise<IniPerfReport> {
    const envs = await this.discoveredEnvironments();
    const targets = envs.filter(
      (e) => e.kind === 'appserver' || e.kind === 'license',
    );
    const servers = await Promise.all(
      targets.map(async (env): Promise<IniPerfServer> => {
        try {
          const ini = await IniFile.read(env.iniPath);
          return {
            serviceName: env.serviceName,
            iniPath: env.iniPath,
            findings: this.detectIniPerfFindings(env, ini),
          };
        } catch (error) {
          return {
            serviceName: env.serviceName,
            iniPath: env.iniPath,
            findings: [],
            error: `não foi possível ler o .ini: ${errorMessage(error)}`,
          };
        }
      }),
    );
    return {
      ok: true,
      generatedAt: new Date().toISOString(),
      servers,
    };
  }

  /**
   * Catálogo de achados de lentidão (artigo TOTVS 360017515552): verifica, por
   * appserver, as seções de ambiente (rpoEnvironments) + [General], e no
   * License Server a chave ShowStatus. Leitura case-insensitive de seção e
   * chave (via `IniFile.get`, que já normaliza).
   */
  private detectIniPerfFindings(
    env: ProtheusEnvironment,
    ini: IniFile,
  ): IniPerfFinding[] {
    const findings: IniPerfFinding[] = [];
    if (env.kind === 'license') {
      const raw =
        ini.get('General', 'ShowStatus') ?? ini.getFromAnySection('ShowStatus');
      if ((raw ?? '').trim() === '1') {
        findings.push({
          id: 'showstatus',
          key: 'ShowStatus',
          section: 'General',
          currentValue: raw?.trim() ?? '1',
          severity: 'warn',
          message:
            'ShowStatus=1 no License Server grava volume alto de eventos de licença no console.log e degrada a performance — defina ShowStatus=0.',
          fixable: true,
          fixAction: { key: 'ShowStatus', section: 'General', valueToSet: '0' },
        });
      }
      return findings;
    }
    for (const rpo of env.rpoEnvironments) {
      const section = rpo.name;
      const trace = ini.get(section, 'Trace');
      if ((trace ?? '').trim() === '1') {
        findings.push({
          id: 'trace',
          key: 'Trace',
          section,
          environment: section,
          currentValue: trace?.trim() ?? '1',
          severity: 'warn',
          message:
            'Trace=1 grava log de execução linha a linha no console.log — overhead de I/O em toda thread. Desative após o diagnóstico.',
          fixable: true,
          fixAction: { key: 'Trace', section, valueToSet: '0' },
        });
      }
      const replay = ini.get(section, 'AdvSQLReplay');
      if ((replay ?? '').trim() === '1') {
        findings.push({
          id: 'advsqreplay',
          key: 'AdvSQLReplay',
          section,
          environment: section,
          currentValue: replay?.trim() ?? '1',
          severity: 'warn',
          message:
            'AdvSQLReplay=1 mantém o replay de SQL ativo — gera I/O extra de log em todas as operações de banco. Recurso de diagnóstico pontual, não deve ficar ligado.',
          fixable: true,
          fixAction: { key: 'AdvSQLReplay', section, valueToSet: null },
        });
      }
      const profiler = ini.get(section, 'LogProfiler');
      if ((profiler ?? '').trim() === '1') {
        findings.push({
          id: 'logprofiler',
          key: 'LogProfiler',
          section,
          environment: section,
          currentValue: profiler?.trim() ?? '1',
          severity: 'warn',
          message:
            'LogProfiler=1 mantém o profiler de log ativo — registra cada operação com custo de I/O. Procedimento pontual de suporte, não deve ficar ligado.',
          fixable: true,
          fixAction: { key: 'LogProfiler', section, valueToSet: null },
        });
      }
      const killStack = ini.get(section, 'KillStack');
      if ((killStack ?? '').trim() === '1') {
        findings.push({
          id: 'killstack',
          key: 'KillStack',
          section,
          environment: section,
          currentValue: killStack?.trim() ?? '1',
          severity: 'info',
          message:
            'KillStack=1 ativo — gera dump de stack a cada erro, com overhead em rotinas com erro frequente. Avalie desligar se houver lentidão nessas rotinas.',
          fixable: false,
        });
      }
    }
    const consoleLog = ini.get('General', 'ConsoleLog');
    if ((consoleLog ?? '').trim() === '1') {
      const maxRaw = ini.get('General', 'ConsoleMaxSize');
      const max = maxRaw ? Number(maxRaw.trim()) : Number.NaN;
      if (
        !maxRaw ||
        !Number.isFinite(max) ||
        max > INI_PERF_CONSOLE_MAX_BYTES
      ) {
        const unbounded = !maxRaw || !Number.isFinite(max);
        findings.push({
          id: 'consolemaxsize',
          key: 'ConsoleMaxSize',
          section: 'General',
          currentValue: unbounded
            ? '(ausente — sem limite)'
            : (maxRaw?.trim() ?? ''),
          severity: 'warn',
          message: unbounded
            ? 'ConsoleLog=1 sem limite (ConsoleMaxSize ausente) — o console.log pode crescer sem teto e degradar I/O e disco. Limite recomendado: 50MB.'
            : `ConsoleMaxSize=${maxRaw?.trim()} acima de 50MB (52428800) com ConsoleLog=1 — o console.log pode crescer demais e degradar I/O e disco.`,
          fixable: true,
          fixAction: {
            key: 'ConsoleMaxSize',
            section: 'General',
            valueToSet: String(INI_PERF_CONSOLE_MAX_BYTES),
          },
        });
      }
    }
    return findings;
  }

  /**
   * Situação da chave `[TDS] AllowApplyPatch` no appserver.ini do serviço
   * (necessária para o AppServer aceitar patchApply). Só leitura.
   */
  async tdsApplyPatchStatus(serviceName: string): Promise<{
    ok: true;
    serviceName: string;
    iniPath: string;
    present: boolean;
    value: string;
    enabled: boolean;
  }> {
    const env = await this.findDiscoveredService(serviceName);
    const ini = await IniFile.read(env.iniPath);
    const value = (ini.get('TDS', 'AllowApplyPatch') ?? '').trim();
    return {
      ok: true,
      serviceName: env.serviceName,
      iniPath: env.iniPath,
      present: value !== '',
      value,
      enabled: value !== '' && value !== '0' && value.toLowerCase() !== 'false',
    };
  }

  /**
   * Acrescenta `[TDS] AllowApplyPatch=*` ao appserver.ini quando a chave não
   * existe (backup + escrita atômica). Chave já presente com valor próprio
   * (ex.: IP da estação) é preservada; só `0`/`false` são trocados por `*`.
   */
  async enableTdsApplyPatch(
    serviceName: string,
    actor = 'web-ui',
  ): Promise<{
    ok: true;
    already: boolean;
    serviceName: string;
    iniPath: string;
    restartRequired: boolean;
    restartMessage: string;
    backupPath: string | null;
  }> {
    const env = await this.findDiscoveredService(serviceName);
    const before = await this.tdsApplyPatchStatus(env.serviceName);
    if (before.enabled) {
      return {
        ok: true,
        already: true,
        serviceName: env.serviceName,
        iniPath: env.iniPath,
        restartRequired: false,
        restartMessage: '',
        backupPath: null,
      };
    }
    const { backupPath } = await this.mutateIniKeys(
      env.iniPath,
      'TDS',
      [{ key: 'AllowApplyPatch', value: '*' }],
      { createSection: true },
    );
    this.audit.record({
      actor,
      action: 'Liberar AllowApplyPatch no .ini',
      target: `${env.serviceName} / TDS / AllowApplyPatch`,
      result: 'success',
      detail: {
        serviceName: env.serviceName,
        iniPath: env.iniPath,
        antes: before.present ? before.value : '(ausente)',
        depois: '*',
      },
    });
    this.logger.log(
      `[TDS] AllowApplyPatch=* gravado em "${env.iniPath}" por "${actor}" (restart pendente).`,
    );
    return {
      ok: true,
      already: false,
      serviceName: env.serviceName,
      iniPath: env.iniPath,
      restartRequired: true,
      restartMessage: `A chave só passa a valer depois de REINICIAR o serviço ${env.serviceName} — o restart não foi feito automaticamente.`,
      backupPath,
    };
  }

  /**
   * Aplica a correção de um achado de lentidão no .ini (remoção ou gravação
   * da chave via `mutateIniKeys`, com backup e escrita atômica). A chave só
   * passa a valer após restart do serviço (o operador decide).
   */
  async fixIniPerfFinding(
    serviceName: string,
    section: string,
    key: string,
    valueToSet: string | null,
    actor = 'web-ui',
  ): Promise<IniPerfFixResult> {
    const env = await this.findDiscoveredService(serviceName);
    const sectionName = section.trim();
    const keyName = key.trim();
    if (!sectionName) {
      throw new BadRequestException('Informe "section" com um valor válido.');
    }
    if (!keyName) {
      throw new BadRequestException('Informe "key" com um valor válido.');
    }
    if (valueToSet !== null && typeof valueToSet !== 'string') {
      throw new BadRequestException(
        'Informe "valueToSet" como texto ou null (remover a chave).',
      );
    }
    const ini = await IniFile.read(env.iniPath);
    const before = ini.get(sectionName, keyName);
    const beforeTrimmed = (before ?? '').trim();
    const afterTrimmed = (valueToSet ?? '').trim();
    const restartMessage = `A correção só passa a valer depois de REINICIAR o serviço ${env.serviceName} — o restart não foi feito automaticamente.`;
    const unchanged =
      valueToSet === null
        ? before === undefined
        : beforeTrimmed === afterTrimmed;
    if (unchanged) {
      return {
        ok: true,
        already: true,
        serviceName: env.serviceName,
        key: keyName,
        section: sectionName,
        restartRequired: true,
        restartMessage,
        backupPath: null,
        sidecarBackupPath: null,
      };
    }
    const createSection = sectionName.toLowerCase() === 'general';
    const { backupPath, sidecarBackupPath } = await this.mutateIniKeys(
      env.iniPath,
      sectionName,
      [{ key: keyName, value: valueToSet }],
      { createSection },
    );
    this.audit.record({
      actor,
      action: 'Correção de lentidão .ini',
      target: `${env.serviceName} / ${sectionName} / ${keyName}`,
      result: 'success',
      detail: {
        serviceName: env.serviceName,
        section: sectionName,
        key: keyName,
        iniPath: env.iniPath,
        antes: before === undefined ? '(ausente)' : beforeTrimmed,
        depois: valueToSet === null ? '(removida)' : afterTrimmed,
      },
    });
    this.logger.log(
      `Correção de lentidão .ini em [${sectionName}] ${keyName} de "${env.iniPath}" por "${actor}" (restart pendente).`,
    );
    return {
      ok: true,
      serviceName: env.serviceName,
      key: keyName,
      section: sectionName,
      restartRequired: true,
      restartMessage,
      backupPath,
      sidecarBackupPath,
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
  ): Promise<{
    changed: boolean;
    backupPath: string | null;
    sidecarBackupPath: string | null;
  }> {
    return withIniLock(iniPath, async () => {
      const originalBuffer = await readFile(iniPath);
      const original = decodeIniBuffer(originalBuffer);
      const result = surgicalSetKeys(
        original,
        sectionName,
        ops,
        opts.createSection,
      );
      if (!result.sectionFound) {
        throw new BadRequestException(
          `Seção [${sectionName}] não encontrada em "${iniPath}" — verifique o nome do ambiente.`,
        );
      }
      if (!result.changed) {
        return { changed: false, backupPath: null, sidecarBackupPath: null };
      }
      const sidecarPath = await writeIniSidecarBackup(
        iniPath,
        originalBuffer,
        this.logger,
      );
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
      return { changed: true, backupPath, sidecarBackupPath: sidecarPath };
    });
  }

  // ------------------------------------------- amostradores (daemon, Fase 3)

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
          ? sorted[
              Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)
            ]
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

  // ------------------------------------------------- banco de dados (Fase 4)

  /**
   * Status do banco do Protheus (seção 3 do artigo TOTVS — manutenção):
   * detecta o SGBD pelo ini do DBAccess (ou [DBACCESS]/[ORACLE] embutida no
   * appserver.ini), checa a ferramenta cliente (sqlcmd/sqlplus/psql) e roda
   * consultas somente-leitura de versão/fragmentação/estatísticas. Nunca
   * rejeita o relatório — falha vira item warn; credenciais são write-only.
   */
  async getDbStatus(creds: DbCreds = {}): Promise<DbStatusReport> {
    const target = await this.resolveDbTarget();
    const generatedAt = new Date().toISOString();
    if (!target) {
      return {
        ok: true,
        generatedAt,
        db: null,
        items: [
          {
            id: 'db-not-detected',
            title: 'SGBD não detectado',
            status: 'ok',
            detail:
              'Configure o DBAccess do PACA (página Configurações) para o PACA ler o dbaccess.ini, ' +
              'ou garanta a seção [DBACCESS] com CLIENTLIBRARY/DBMSSERVER (ou seção [ORACLE]) no appserver.ini. ' +
              'A detecção usa TYPE/CLIENTLIBRARY (MSSQL7/MSSQL2012/PPOSTGRES/ORACLE…), sem distinção de maiúsculas.',
            docsUrl: DBACCESS_DB_DOCS_URL,
          },
        ],
        tool: { available: false, name: null, hint: null },
      };
    }
    const tool = await this.checkDbTool(target.type);
    const items: DbStatusItem[] = [];
    const push = (item: DbStatusItem) => items.push(item);
    if (!tool.available) {
      push({
        id: 'db-tool',
        title: `Ferramenta de consulta (${dbToolLabel(target.type)}) indisponível`,
        status: 'warn',
        detail: `${tool.hint ?? ''} Instale/atualize manualmente e recarregue — o restante do card fica somente-leitura.`,
        docsUrl: DBACCESS_DB_DOCS_URL,
      });
      return { ok: true, generatedAt, db: target, items, tool };
    }
    if (target.type === 'mssql') {
      const queries = await this.mssqlStatusItems(target, creds);
      queries.forEach(push);
    } else if (target.type === 'oracle') {
      const queries = await this.oracleStatusItems(target, creds);
      queries.forEach(push);
    } else {
      const queries = await this.pgStatusItems(target, creds);
      queries.forEach(push);
    }
    return { ok: true, generatedAt, db: target, items, tool };
  }

  /**
   * Manutenção SQL Server: `EXEC sp_updatestats` (estatísticas de todas as
   * tabelas) e, opcionalmente, `ALTER DATABASE` ligando AUTO_UPDATE_STATISTICS
   * e AUTO_CREATE_STATISTICS (artigo TOTVS, seção 3).
   */
  async runMssqlStats(
    input: {
      database?: unknown;
      user?: unknown;
      password?: unknown;
      setAuto?: unknown;
    },
    actor = 'web-ui',
  ): Promise<DbActionResult> {
    const startedAt = Date.now();
    const database = validateMssqlIdentifier(input.database, 'database');
    const creds = this.dbCredsFrom(input);
    const setAuto = input.setAuto === true;
    const target = await this.requireDbTarget('mssql');
    let statsOutput = '';
    try {
      statsOutput = await this.sqlcmdExec(
        target,
        database,
        'EXEC sp_updatestats;',
        creds,
        DB_ACTION_TIMEOUT_MS,
      );
      if (setAuto) {
        await this.sqlcmdExec(
          target,
          database,
          `ALTER DATABASE ${bracketQuoteIdent(database)} SET AUTO_UPDATE_STATISTICS ON, AUTO_CREATE_STATISTICS ON;`,
          creds,
          DB_ACTION_TIMEOUT_MS,
        );
      }
    } catch (error) {
      this.auditDbFailure(
        'Estatísticas SQL Server',
        `BANCO:${database}`,
        actor,
        {
          database,
          setAuto,
          erro: dbErrorTail(error, creds.password),
        },
      );
      throw new BadRequestException(
        `Falha ao atualizar as estatísticas do banco ${database}: ${dbErrorTail(error, creds.password)}`,
      );
    }
    const updatedStats =
      outputRows(statsOutput).filter((line) => line.includes('[')).length ||
      null;
    const durationMs = Date.now() - startedAt;
    this.audit.record({
      actor,
      action: 'Estatísticas SQL Server',
      target: `BANCO:${database}`,
      result: 'success',
      detail: { database, setAuto, updatedStats, elapsedMs: durationMs },
    });
    this.logger.log(
      `Estatísticas SQL Server atualizadas em "${database}" por "${actor}" (${updatedStats ?? '?'} objeto(s), ${durationMs} ms).`,
    );
    return {
      ok: true,
      action: 'Estatísticas SQL Server',
      database,
      detail: { setAuto, updatedStats, elapsedMs: durationMs },
      durationMs,
    };
  }

  /**
   * Manutenção SQL Server: REBUILD dos índices com fragmentação acima de
   * 30% (fallback REORGANIZE por tabela), no máximo 20 tabelas por execução
   * — devolve a lista executada e quantas restaram para próximas rodadas.
   */
  async runMssqlReindex(
    input: { database?: unknown; user?: unknown; password?: unknown },
    actor = 'web-ui',
  ): Promise<Omit<DbActionResult, 'ok'> & { ok: boolean }> {
    const startedAt = Date.now();
    const database = validateMssqlIdentifier(input.database, 'database');
    const creds = this.dbCredsFrom(input);
    const target = await this.requireDbTarget('mssql');
    const fragFrom =
      "FROM sys.dm_db_index_physical_stats(DB_ID(), NULL, NULL, NULL, 'SAMPLED') AS ips " +
      `WHERE ips.index_id > 0 AND ips.object_id > 0 AND ips.avg_fragmentation_in_percent > ${DB_MSSQL_FRAGMENTATION_WARN_PCT} ` +
      'GROUP BY ips.object_id';
    let rows: Array<{ schemaName: string; tableName: string; fragPct: number }>;
    let remaining = 0;
    try {
      const listOut = await this.sqlcmdExec(
        target,
        database,
        `SELECT TOP ${DB_MSSQL_REINDEX_TABLE_CAP} OBJECT_SCHEMA_NAME(ips.object_id) AS schema_name, ` +
          `OBJECT_NAME(ips.object_id) AS table_name, MAX(ips.avg_fragmentation_in_percent) AS frag_pct ` +
          `${fragFrom} ORDER BY frag_pct DESC`,
        creds,
        DB_ACTION_TIMEOUT_MS,
      );
      rows = outputRows(listOut)
        .map((line) => {
          const [schemaName, tableName, frag] = line.split('|');
          return {
            schemaName: (schemaName ?? '').trim(),
            tableName: (tableName ?? '').trim(),
            fragPct: parseNumberTolerant(frag ?? ''),
          };
        })
        .filter(
          (row) =>
            row.schemaName.length > 0 &&
            row.tableName.length > 0 &&
            Number.isFinite(row.fragPct),
        );
      const countOut = await this.sqlcmdExec(
        target,
        database,
        `SELECT COUNT(*) AS total FROM (SELECT ips.object_id ${fragFrom}) AS frag_tables`,
        creds,
        DB_ACTION_TIMEOUT_MS,
      );
      const total = parseNumberTolerant(outputRows(countOut)[0] ?? '0') || 0;
      remaining = Math.max(0, total - rows.length);
    } catch (error) {
      this.auditDbFailure(
        'Rebuild de índices SQL Server',
        `BANCO:${database}`,
        actor,
        {
          database,
          erro: dbErrorTail(error, creds.password),
        },
      );
      throw new BadRequestException(
        `Falha ao listar os índices fragmentados do banco ${database}: ${dbErrorTail(error, creds.password)}`,
      );
    }
    const processed: Array<{
      table: string;
      fragPct: number | null;
      acao: 'rebuild' | 'reorganize';
    }> = [];
    const failed: Array<{ table: string; erro: string }> = [];
    for (const row of rows) {
      const table = `${row.schemaName}.${row.tableName}`;
      const ident = `${bracketQuoteIdent(row.schemaName)}.${bracketQuoteIdent(row.tableName)}`;
      try {
        await this.sqlcmdExec(
          target,
          database,
          `ALTER INDEX ALL ON ${ident} REBUILD;`,
          creds,
          DB_ACTION_TIMEOUT_MS,
        );
        processed.push({ table, fragPct: row.fragPct, acao: 'rebuild' });
      } catch {
        try {
          await this.sqlcmdExec(
            target,
            database,
            `ALTER INDEX ALL ON ${ident} REORGANIZE;`,
            creds,
            DB_ACTION_TIMEOUT_MS,
          );
          processed.push({ table, fragPct: row.fragPct, acao: 'reorganize' });
        } catch (error) {
          failed.push({ table, erro: dbErrorTail(error, creds.password) });
        }
      }
    }
    const durationMs = Date.now() - startedAt;
    const ok = failed.length === 0;
    this.audit.record({
      actor,
      action: 'Rebuild de índices SQL Server',
      target: `BANCO:${database}`,
      result: ok ? 'success' : 'failure',
      detail: {
        database,
        processed: processed.length,
        tables: processed,
        failed,
        remaining,
        elapsedMs: durationMs,
      },
    });
    this.logger.log(
      `Rebuild de índices SQL Server em "${database}" por "${actor}": ${processed.length} tabela(s) (${failed.length} falha(s), ${remaining} restante(s), ${durationMs} ms).`,
    );
    return {
      ok,
      action: 'Rebuild de índices SQL Server',
      database,
      detail: { processed, failed, remaining, elapsedMs: durationMs },
      durationMs,
    };
  }

  /**
   * Manutenção Oracle: `dbms_stats.gather_dictionary_stats` +
   * `gather_schema_stats` com CASCADE/METHOD_OPT do artigo TOTVS (seção 3).
   * O script roda via sqlplus num arquivo temporário apagado ao final.
   */
  async runOracleAnalyze(
    input: {
      schema?: unknown;
      user?: unknown;
      password?: unknown;
      tns?: unknown;
    },
    actor = 'web-ui',
  ): Promise<DbActionResult> {
    const startedAt = Date.now();
    const schema = validateOracleSchema(input.schema);
    const user = String(input.user ?? '').trim();
    const password = String(input.password ?? '');
    const tns = String(input.tns ?? '').trim();
    if (!user || !password) {
      throw new BadRequestException(
        'Informe "user" e "password" do Oracle para esta operação.',
      );
    }
    const target = await this.requireDbTarget('oracle');
    const sqlBody =
      'SET HEADING OFF FEEDBACK OFF PAGESIZE 0 LINESIZE 300\n' +
      'WHENEVER SQLERROR EXIT SQL.SQLCODE\n' +
      'exec sys.dbms_stats.gather_dictionary_stats\n' +
      `exec sys.dbms_stats.gather_schema_stats('${schema}', CASCADE=>TRUE, METHOD_OPT=>'FOR ALL INDEXED COLUMNS')\n` +
      'EXIT\n';
    try {
      await this.runSqlplusScript(target, sqlBody, { user, password, tns });
    } catch (error) {
      this.auditDbFailure(
        'Estatísticas Oracle (dbms_stats)',
        `BANCO:${schema}`,
        actor,
        {
          schema,
          tns: tns || '(local)',
          erro: dbErrorTail(error, password),
        },
      );
      throw new BadRequestException(
        `Falha ao atualizar as estatísticas do schema ${schema}: ${dbErrorTail(error, password)}`,
      );
    }
    const durationMs = Date.now() - startedAt;
    this.audit.record({
      actor,
      action: 'Estatísticas Oracle (dbms_stats)',
      target: `BANCO:${schema}`,
      result: 'success',
      detail: { schema, tns: tns || '(local)', elapsedMs: durationMs },
    });
    this.logger.log(
      `Estatísticas Oracle (dbms_stats) atualizadas no schema "${schema}" por "${actor}" (${durationMs} ms).`,
    );
    return {
      ok: true,
      action: 'Estatísticas Oracle (dbms_stats)',
      schema,
      detail: { tns: tns || '(local)', elapsedMs: durationMs },
      durationMs,
    };
  }

  /**
   * Manutenção PostgreSQL: `VACUUM (ANALYZE)` e, opcionalmente,
   * `REINDEX DATABASE` — via psql embarcado do PACA (resolução versionada
   * por major do servidor). A senha trafega SÓ via env `PGPASSWORD`.
   */
  async runPgVacuum(
    input: {
      database?: unknown;
      user?: unknown;
      password?: unknown;
      reindex?: unknown;
    },
    actor = 'web-ui',
  ): Promise<DbActionResult> {
    const startedAt = Date.now();
    const database = validatePgDatabaseName(input.database);
    const user = String(input.user ?? '').trim();
    const password = String(input.password ?? '');
    if (!user || !password) {
      throw new BadRequestException(
        'Informe "user" e "password" do PostgreSQL para esta operação.',
      );
    }
    const reindex = input.reindex === true;
    const target = await this.requireDbTarget('postgres');
    const creds: Required<PgCloneCreds> = {
      host: target.host,
      port: target.port,
      user,
      password,
    };
    try {
      const { bin } = await this.resolvePsqlForDb(
        target,
        { user, password },
        database,
      );
      // psqlExec já prependa -h/-p/-U/-d; aqui só o SQL (senha via env PGPASSWORD).
      await this.psqlExec(
        bin,
        target,
        database,
        ['-v', 'ON_ERROR_STOP=1', '-c', 'VACUUM (ANALYZE);'],
        creds,
        DB_ACTION_TIMEOUT_MS,
      );
      if (reindex) {
        await this.psqlExec(
          bin,
          target,
          database,
          [
            '-v',
            'ON_ERROR_STOP=1',
            '-c',
            `REINDEX DATABASE ${escapePgIdent(database)};`,
          ],
          creds,
          DB_ACTION_TIMEOUT_MS,
        );
      }
    } catch (error) {
      this.auditDbFailure('VACUUM PostgreSQL', `BANCO:${database}`, actor, {
        database,
        reindex,
        erro: dbErrorTail(error, password),
      });
      throw new BadRequestException(
        `Falha no VACUUM do banco ${database}: ${dbErrorTail(error, password)}`,
      );
    }
    const durationMs = Date.now() - startedAt;
    this.audit.record({
      actor,
      action: 'VACUUM PostgreSQL',
      target: `BANCO:${database}`,
      result: 'success',
      detail: { database, reindex, elapsedMs: durationMs },
    });
    this.logger.log(
      `VACUUM PostgreSQL em "${database}" por "${actor}" (reindex=${reindex}, ${durationMs} ms).`,
    );
    return {
      ok: true,
      action: 'VACUUM PostgreSQL',
      database,
      detail: { reindex, elapsedMs: durationMs },
      durationMs,
    };
  }

  /**
   * Consulta Parâmetros (SX6): lê X6_VAR em todas as tabelas SX6* do banco,
   * em todas as filiais. Engine e banco resolvidos sozinhos: o SGBD
   * selecionado em Configurações (com acesso completo), senão o primeiro
   * com acesso; banco = origem desse SGBD. Conexão salva (nunca pede senha).
   * Só leitura: sem auditoria, sem retomada.
   */
  async querySx6(variable: string): Promise<Sx6Result> {
    const variableName = String(variable ?? '')
      .trim()
      .toUpperCase();
    if (!variableName) {
      throw new BadRequestException(
        'Informe "variable" (nome do parâmetro, ex.: MV_ESPECIE).',
      );
    }
    if (!/^[A-Z0-9_.$#]+$/.test(variableName)) {
      throw new BadRequestException(
        `"variable" usa caracteres não suportados (use letras, números, _, . ou $): "${variableName}".`,
      );
    }
    const ordered: Sx6Engine[] = ['mssql', 'postgres', 'oracle'];
    const savedEngine = String(
      this.settings.get('dbclone.engine') ?? '',
    ).trim() as Sx6Engine;
    const candidates = (
      ordered.includes(savedEngine) ? [savedEngine] : []
    ).concat(ordered.filter((e) => e !== savedEngine));
    let picked: { eng: Sx6Engine; prefix: string } | null = null;
    for (const eng of candidates) {
      const prefix =
        eng === 'mssql'
          ? 'dbclone'
          : eng === 'postgres'
            ? 'pgclone'
            : 'oracleclone';
      const host = (this.settings.get(`${prefix}.host`) ?? '').trim();
      const user = (this.settings.get(`${prefix}.user`) ?? '').trim();
      const password = this.settings.get(`${prefix}.password`) ?? '';
      if (host && user && password) {
        picked = { eng, prefix };
        break;
      }
    }
    if (!picked) {
      throw new BadRequestException(
        'Nenhum acesso a banco configurado — ajuste em Configurações (Banco de dados).',
      );
    }
    const { eng, prefix } = picked;
    const database = (this.settings.get(`${prefix}.sourceDb`) ?? '').trim();
    if (!database && eng !== 'oracle') {
      throw new BadRequestException(
        'Escolha o banco de origem em Configurações (Banco de dados).',
      );
    }
    const host = (this.settings.get(`${prefix}.host`) ?? '').trim();
    const user = (this.settings.get(`${prefix}.user`) ?? '').trim();
    const password = this.settings.get(`${prefix}.password`) ?? '';
    const portRaw = (this.settings.get(`${prefix}.port`) ?? '').trim();
    const portNum = Number.parseInt(portRaw, 10);
    const target: DbTarget = {
      type: eng,
      host,
      port:
        Number.isInteger(portNum) && portNum > 0 ? portNum : defaultDbPort(eng),
      name: null,
      source: 'config',
    };
    try {
      if (eng === 'mssql') {
        return await this.querySx6Mssql(target, database, variableName, {
          user,
          password,
        });
      }
      if (eng === 'postgres') {
        return await this.querySx6Postgres(target, database, variableName, {
          user,
          password,
        });
      }
      return await this.querySx6Oracle(target, database, variableName, {
        user,
        password,
      });
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      throw new BadRequestException(
        `Falha na consulta SX6: ${dbErrorTail(error, password)}`,
      );
    }
  }

  /** Divide linha `a|b|c` preservando `|` no penúltimo campo (descrição). */
  private splitSx6Line(line: string): string[] {
    const parts = line.split('|');
    if (parts.length <= 5) return parts;
    const head = parts.slice(0, 3);
    const content = parts[parts.length - 1];
    const description = parts.slice(3, parts.length - 1).join('|');
    return [...head, description, content];
  }

  private async querySx6Mssql(
    target: DbTarget,
    database: string,
    variable: string,
    creds: { user: string; password: string },
  ): Promise<Sx6Result> {
    const db = validateMssqlIdentifier(database, 'database');
    const listOut = await this.sqlcmdExec(
      target,
      db,
      `SELECT name FROM sys.tables WHERE UPPER(name) LIKE 'SX6%'`,
      creds,
      DB_ACTION_TIMEOUT_MS,
    );
    const tables = outputRows(listOut)
      .map((line) => line.trim())
      .filter((line) => /^SX6/i.test(line) && !/rows? affected/i.test(line));
    const rows: Sx6Row[] = [];
    for (const table of tables) {
      const colsOut = await this.sqlcmdExec(
        target,
        db,
        `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = '${table.replace(/'/g, "''")}'`,
        creds,
        DB_ACTION_TIMEOUT_MS,
      );
      const cols = resolveSx6Columns(
        outputRows(colsOut).filter((line) => !/rows? affected/i.test(line)),
      );
      if (!cols) continue;
      const t = bracketQuoteIdent(table);
      const c = (name: string) => bracketQuoteIdent(name);
      const out = await this.sqlcmdExec(
        target,
        db,
        `SELECT ${c(cols.filial)}, ${c(cols.variable)}, ${c(cols.type)}, ${c(cols.description)}, ${c(cols.content)} FROM ${t} WHERE ${c(cols.variable)} = '${variable}' AND (${c(cols.deleted)} = ' ' OR ${c(cols.deleted)} IS NULL)`,
        creds,
        DB_ACTION_TIMEOUT_MS,
      );
      for (const line of outputRows(out)) {
        if (/rows? affected/i.test(line)) continue;
        const parts = this.splitSx6Line(line);
        if (parts.length < 5) continue;
        rows.push({
          table,
          filial: parts[0].trim(),
          variable: parts[1].trim(),
          type: parts[2].trim(),
          description: parts[3].trim(),
          content: parts[4],
        });
      }
    }
    rows.sort(
      (a, b) =>
        a.table.localeCompare(b.table) || a.filial.localeCompare(b.filial),
    );
    return { ok: true, engine: 'mssql', database: db, variable, tables, rows };
  }

  private async querySx6Postgres(
    target: DbTarget,
    database: string,
    variable: string,
    creds: { user: string; password: string },
  ): Promise<Sx6Result> {
    const db = validatePgDatabaseName(database);
    const pgCreds: Required<PgCloneCreds> = {
      host: target.host,
      port: target.port,
      user: creds.user,
      password: creds.password,
    };
    const { bin } = await this.resolvePsqlForDb(target, pgCreds, db);
    const serverEnc = await this.pgServerEncoding(bin, target, db, pgCreds);
    const run = async (sql: string): Promise<string> => {
      const buf = await this.psqlExecBuf(
        bin,
        target,
        db,
        ['-v', 'ON_ERROR_STOP=1', '-tA', '-F|', '-c', sql],
        pgCreds,
        DB_ACTION_TIMEOUT_MS,
      );
      return decodeDbText(buf, serverEnc);
    };
    const listOut = await run(
      `SELECT schemaname, tablename FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema') AND tablename ILIKE 'sx6%'`,
    );
    const qualified = outputRows(listOut)
      .map((line) => line.trim().split('|'))
      .filter((parts) => parts.length >= 2 && /^sx6/i.test(parts[1].trim()))
      .map((parts) => ({
        schema: parts[0].trim(),
        table: parts[1].trim(),
      }));
    const tables = qualified.map((t) => t.table);
    const rows: Sx6Row[] = [];
    for (const { schema, table } of qualified) {
      const colsOut = await run(
        `SELECT column_name FROM information_schema.columns WHERE table_schema = '${schema.replace(/'/g, "''")}' AND table_name = '${table.replace(/'/g, "''")}'`,
      );
      const cols = resolveSx6Columns(outputRows(colsOut));
      if (!cols) continue;
      const q = (name: string) => escapePgIdent(name);
      const out = await run(
        `SELECT ${q(cols.filial)}, ${q(cols.variable)}, ${q(cols.type)}, ${q(cols.description)}, ${q(cols.content)} FROM ${q(schema)}.${q(table)} WHERE ${q(cols.variable)} = '${variable}' AND (${q(cols.deleted)} = ' ' OR ${q(cols.deleted)} IS NULL)`,
      );
      for (const line of outputRows(out)) {
        const parts = this.splitSx6Line(line);
        if (parts.length < 5) continue;
        rows.push({
          table,
          filial: parts[0].trim(),
          variable: parts[1].trim(),
          type: parts[2].trim(),
          description: parts[3].trim(),
          content: parts[4],
        });
      }
    }
    rows.sort(
      (a, b) =>
        a.table.localeCompare(b.table) || a.filial.localeCompare(b.filial),
    );
    return {
      ok: true,
      engine: 'postgres',
      database: db,
      variable,
      tables,
      rows,
    };
  }

  private async querySx6Oracle(
    target: DbTarget,
    database: string,
    variable: string,
    creds: { user: string; password: string },
  ): Promise<Sx6Result> {
    const svc = (this.settings.get('oracleclone.service') ?? '').trim();
    if (!svc) {
      throw new BadRequestException(
        'Service/SID do Oracle não configurado — ajuste em Configurações (Banco de dados).',
      );
    }
    const svcKind = normalizeOracleServiceKind(
      this.settings.get('oracleclone.serviceKind'),
    );
    const connect = {
      user: creds.user,
      password: creds.password,
      tns:
        svcKind === 'sid'
          ? `${target.host}:${target.port}:${svc}`
          : `${target.host}:${target.port}/${svc}`,
    };
    const scriptHeader =
      'SET HEADING OFF FEEDBACK OFF PAGESIZE 0 LINESIZE 4000 TRIMSPOOL ON TAB OFF\n' +
      'WHENEVER SQLERROR EXIT SQL.SQLCODE\n';
    const listOut = await this.runSqlplusScript(
      target,
      `${scriptHeader}SELECT table_name FROM user_tables WHERE UPPER(table_name) LIKE 'SX6%';\nEXIT\n`,
      connect,
    );
    const tables = outputRows(listOut)
      .map((line) => line.trim())
      .filter((line) => /^SX6/i.test(line));
    const rows: Sx6Row[] = [];
    for (const table of tables) {
      if (!/^[A-Z0-9_$#]+$/i.test(table)) continue;
      const colsOut = await this.runSqlplusScript(
        target,
        `${scriptHeader}SELECT column_name FROM user_tab_columns WHERE table_name = '${table.toUpperCase()}';\nEXIT\n`,
        connect,
      );
      const cols = resolveSx6Columns(outputRows(colsOut));
      if (!cols) continue;
      const q = (name: string) => `"${name.replace(/"/g, '')}"`;
      const out = await this.runSqlplusScript(
        target,
        `${scriptHeader}SELECT NVL(${q(cols.filial)},' ')||'|'||${q(cols.variable)}||'|'||NVL(${q(cols.type)},' ')||'|'||NVL(${q(cols.description)},' ')||'|'||NVL(${q(cols.content)},' ') FROM ${q(table.toUpperCase())} WHERE ${q(cols.variable)} = '${variable}' AND (${q(cols.deleted)} = ' ' OR ${q(cols.deleted)} IS NULL);\nEXIT\n`,
        connect,
      );
      for (const line of outputRows(out)) {
        const parts = this.splitSx6Line(line);
        if (parts.length < 5) continue;
        rows.push({
          table,
          filial: parts[0].trim(),
          variable: parts[1].trim(),
          type: parts[2].trim(),
          description: parts[3].trim(),
          content: parts[4],
        });
      }
    }
    rows.sort(
      (a, b) =>
        a.table.localeCompare(b.table) || a.filial.localeCompare(b.filial),
    );
    return { ok: true, engine: 'oracle', database, variable, tables, rows };
  }

  /**
   * SGBD do dbaccess.ini salvo (formato antigo TYPE/SERVER ou formato novo
   * [POSTGRES/alias] + ambiente do appserver.ini), senão [DBACCESS]/[ORACLE]
   * do appserver.ini.
   */
  private async resolveDbTarget(): Promise<DbTarget | null> {
    const dbaccessIni = await this.loadSpecialIni('dbaccess');
    const envs = await this.discoveredEnvironments();
    if (dbaccessIni) {
      const target = detectDbTargetFromIni(
        dbaccessIni.document,
        dbaccessIni.path,
        envs,
      );
      if (target) return target;
    }
    for (const env of envs) {
      if (env.kind !== 'appserver') continue;
      const target = detectDbTargetFromAppserver(env);
      if (target) return target;
    }
    return null;
  }

  /** SGBD detectado obrigatoriamente do tipo pedido (400 PT-BR quando não). */
  private async requireDbTarget(type: DbmsType): Promise<DbTarget> {
    const target = await this.resolveDbTarget();
    if (!target) {
      throw new BadRequestException(
        'SGBD não detectado — configure o DBAccess do PACA (dbaccess.ini na página Configurações) e tente novamente.',
      );
    }
    if (target.type !== type) {
      throw new BadRequestException(
        `SGBD detectado é ${dbToolLabel(target.type)}, não ${dbToolLabel(type)} — verifique o dbaccess.ini.`,
      );
    }
    return target;
  }

  /** Credenciais write-only da requisição (nunca gravadas, nunca logadas). */
  private dbCredsFrom(input: { user?: unknown; password?: unknown }): DbCreds {
    const user = String(input.user ?? '').trim();
    const password = String(input.password ?? '');
    return { user: user || undefined, password: password || undefined };
  }

  /** Falha de ação de banco: auditoria com resultado failure (sem senha). */
  private auditDbFailure(
    action: string,
    target: string,
    actor: string,
    detail: Record<string, unknown>,
  ): void {
    this.audit.record({ actor, action, target, result: 'failure', detail });
  }

  /** Checa a ferramenta cliente do SGBD (nunca instala nada). */
  private async checkDbTool(
    type: DbmsType,
  ): Promise<{ available: boolean; name: string | null; hint: string | null }> {
    if (type === 'postgres') {
      const resolved = resolvePgBin('psql');
      if (resolved !== 'psql') {
        return { available: true, name: resolved, hint: null };
      }
      try {
        await execFileAsync('where', ['psql'], {
          timeout: DB_TOOL_CHECK_TIMEOUT_MS,
          windowsHide: true,
        });
        return { available: true, name: 'psql', hint: null };
      } catch {
        return {
          available: false,
          name: 'psql',
          hint: 'Ferramentas cliente Postgres não encontradas (psql) — reinstale o PACA (psql embarcado em app\\bin\\pgsql) ou coloque o psql no PATH do serviço.',
        };
      }
    }
    const tool = type === 'mssql' ? 'sqlcmd' : 'sqlplus';
    try {
      const { stdout } = await execFileAsync('where', [tool], {
        timeout: DB_TOOL_CHECK_TIMEOUT_MS,
        windowsHide: true,
      });
      const first =
        stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find(Boolean) ?? tool;
      return { available: true, name: first, hint: null };
    } catch {
      return {
        available: false,
        name: tool,
        hint:
          type === 'mssql'
            ? 'Instale o sqlcmd (SQL Server Command Line Utilities da Microsoft) no servidor do PACA e coloque no PATH do serviço.'
            : 'Instale o cliente Oracle (sqlplus) no servidor do PACA e coloque no PATH do serviço.',
      };
    }
  }

  /** Consultas de status SQL Server (fragmentação/estatísticas/flags). */
  private async mssqlStatusItems(
    target: DbTarget,
    creds: DbCreds,
  ): Promise<DbStatusItem[]> {
    const database = target.name;
    const run = (sql: string, timeoutMs = DB_STATUS_TIMEOUT_MS) =>
      this.sqlcmdExec(target, database, sql, creds, timeoutMs);
    const items: DbStatusItem[] = [];
    items.push(
      await this.safeDbItem(
        'db-version',
        'Versão do SQL Server e base',
        TOTVS_DOCS_URL,
        async () => {
          const out = await run(
            "SELECT DB_NAME() + '|' + CAST(@@VERSION AS NVARCHAR(MAX)) AS info",
          );
          const lines = out.split(/\r?\n/);
          const first = lines[0] ?? '';
          const bar = first.indexOf('|');
          const dbName = bar >= 0 ? first.slice(0, bar).trim() : '';
          const version =
            [bar >= 0 ? first.slice(bar + 1) : first, ...lines.slice(1)]
              .join(' ')
              .replace(/\s+/g, ' ')
              .trim() || 'versão não informada';
          return {
            id: 'db-version',
            title: 'Versão do SQL Server e base',
            status: 'ok' as const,
            detail: `Base "${dbName || '(padrão do login)'}" em ${target.host}:${target.port} — ${version.slice(0, 200)}`,
            docsUrl: TOTVS_DOCS_URL,
          };
        },
      ),
    );
    items.push(
      await this.safeDbItem(
        'db-fragmentation',
        'Fragmentação de índices',
        TOTVS_DOCS_URL,
        async () => {
          const out = await run(
            "SELECT TOP 5 OBJECT_SCHEMA_NAME(ips.object_id) + '.' + OBJECT_NAME(ips.object_id) AS table_name, " +
              'MAX(ips.avg_fragmentation_in_percent) AS frag_pct ' +
              "FROM sys.dm_db_index_physical_stats(DB_ID(), NULL, NULL, NULL, 'SAMPLED') AS ips " +
              'WHERE ips.index_id > 0 AND ips.object_id > 0 AND ips.avg_fragmentation_in_percent > 0 ' +
              'GROUP BY ips.object_id ORDER BY frag_pct DESC',
            90_000,
          );
          const rows = outputRows(out)
            .map((line) => {
              const [table, frag] = line.split('|');
              return {
                table: (table ?? '').trim(),
                fragPct: parseNumberTolerant(frag ?? ''),
              };
            })
            .filter(
              (row) => row.table.length > 0 && Number.isFinite(row.fragPct),
            );
          if (rows.length === 0) {
            return {
              id: 'db-fragmentation',
              title: 'Fragmentação de índices',
              status: 'ok' as const,
              detail: 'Nenhum índice com fragmentação medida acima de 0%.',
              docsUrl: TOTVS_DOCS_URL,
            };
          }
          const worst = rows.reduce(
            (acc, row) => Math.max(acc, row.fragPct),
            0,
          );
          const lines = rows
            .map((row) => `${row.table}: ${row.fragPct.toFixed(1)}%`)
            .join(' | ');
          return {
            id: 'db-fragmentation',
            title: 'Fragmentação de índices',
            status:
              worst > DB_MSSQL_FRAGMENTATION_WARN_PCT
                ? ('warn' as const)
                : ('ok' as const),
            detail:
              (worst > DB_MSSQL_FRAGMENTATION_WARN_PCT
                ? `${rows.filter((r) => r.fragPct > DB_MSSQL_FRAGMENTATION_WARN_PCT).length} tabela(s) acima de ${DB_MSSQL_FRAGMENTATION_WARN_PCT}% — use "Reconstruir índices" (rebuild/reorganize). `
                : 'Dentro do aceitável. ') + `Top: ${lines}`,
            docsUrl: TOTVS_DOCS_URL,
          };
        },
      ),
    );
    items.push(
      await this.safeDbItem(
        'db-statistics',
        'Idade das estatísticas',
        TOTVS_DOCS_URL,
        async () => {
          const out = await run(
            "SELECT TOP 5 OBJECT_SCHEMA_NAME(i.object_id) + '.' + OBJECT_NAME(i.object_id) + '.' + i.name AS index_name, " +
              "COALESCE(CONVERT(varchar(19), STATS_DATE(i.object_id, i.index_id), 120), 'nunca') AS last_stats " +
              'FROM sys.indexes AS i WHERE i.is_primary_key = 1 AND i.object_id > 0 ' +
              'ORDER BY STATS_DATE(i.object_id, i.index_id) ASC',
          );
          const rows = outputRows(out)
            .map((line) => {
              const bar = line.lastIndexOf('|');
              return {
                index: (bar >= 0 ? line.slice(0, bar) : line).trim(),
                last: bar >= 0 ? line.slice(bar + 1).trim() : 'nunca',
              };
            })
            .filter((row) => row.index.length > 0);
          if (rows.length === 0) {
            return {
              id: 'db-statistics',
              title: 'Idade das estatísticas',
              status: 'ok' as const,
              detail:
                'Nenhum índice de chave primária para avaliar nesta base.',
              docsUrl: TOTVS_DOCS_URL,
            };
          }
          const oldest = rows.reduce(
            (acc, row) => {
              const date = parseDbDate(row.last);
              if (!date) return acc;
              return !acc || date.getTime() < acc.getTime() ? date : acc;
            },
            null as Date | null,
          );
          const hasNever = rows.some((row) => /^nunca$/i.test(row.last));
          const days = oldest
            ? Math.floor((Date.now() - oldest.getTime()) / 86_400_000)
            : null;
          const warn = hasNever || (days !== null && days > DB_STATS_WARN_DAYS);
          return {
            id: 'db-statistics',
            title: 'Idade das estatísticas',
            status: warn ? ('warn' as const) : ('ok' as const),
            detail:
              (warn
                ? `Estatísticas antigas — use "Atualizar estatísticas" (sp_updatestats). `
                : 'Dentro do aceitável. ') +
              `Mais antigas: ${rows
                .slice(0, 5)
                .map((row) => `${row.index} (${row.last})`)
                .join(' | ')}`,
            docsUrl: TOTVS_DOCS_URL,
          };
        },
      ),
    );
    items.push(
      await this.safeDbItem(
        'db-autostats',
        'Auto-estatísticas do banco',
        TOTVS_DOCS_URL,
        async () => {
          const out = await run(
            "SELECT name + '|' + CAST(is_auto_update_stats_on AS varchar(1)) + '|' + CAST(is_auto_create_stats_on AS varchar(1)) FROM sys.databases WHERE name = DB_NAME()",
          );
          const line = outputRows(out)[0] ?? '';
          const [dbName, autoUpdate, autoCreate] = line
            .split('|')
            .map((p) => (p ?? '').trim());
          const on = (v: string) => v === '1';
          const both = on(autoUpdate) && on(autoCreate);
          return {
            id: 'db-autostats',
            title: 'Auto-estatísticas do banco',
            status: both ? ('ok' as const) : ('warn' as const),
            detail: both
              ? `AUTO_UPDATE_STATISTICS e AUTO_CREATE_STATISTICS ligados em "${dbName}" (recomendado TOTVS).`
              : `AUTO_UPDATE_STATISTICS=${autoUpdate || '?'} e AUTO_CREATE_STATISTICS=${autoCreate || '?'} em "${dbName}" — a TOTVS recomenda ambos ligados; "Atualizar estatísticas" com a opção de ativar corrige.`,
            docsUrl: TOTVS_DOCS_URL,
          };
        },
      ),
    );
    return items;
  }

  /** Consultas de status Oracle (versão + última análise das tabelas). */
  private async oracleStatusItems(
    target: DbTarget,
    creds: DbCreds,
  ): Promise<DbStatusItem[]> {
    const items: DbStatusItem[] = [];
    items.push(
      await this.safeDbItem(
        'db-version',
        'Versão do Oracle',
        TOTVS_DOCS_URL,
        async () => {
          const out = await this.runSqlplusScript(
            target,
            'SET HEADING OFF FEEDBACK OFF PAGESIZE 0 LINESIZE 300\n' +
              'SELECT banner FROM v$version WHERE ROWNUM <= 2;\n' +
              'EXIT\n',
            creds.user && creds.password
              ? {
                  user: creds.user,
                  password: creds.password,
                  tns: target.name ?? '',
                }
              : { user: '/', password: '', tns: '' },
          );
          const banner = outputRows(out).join(' ').replace(/\s+/g, ' ').trim();
          return {
            id: 'db-version',
            title: 'Versão do Oracle',
            status: 'ok' as const,
            detail: banner
              ? `${banner.slice(0, 200)} — conectado como ${creds.user ?? '/ AS SYSDBA (local)'}.`
              : 'Conectado, mas a versão não foi retornada.',
            docsUrl: TOTVS_DOCS_URL,
          };
        },
      ),
    );
    items.push(
      await this.safeDbItem(
        'db-statistics',
        'Última análise das tabelas (dbms_stats)',
        TOTVS_DOCS_URL,
        async () => {
          const out = await this.runSqlplusScript(
            target,
            'SET HEADING OFF FEEDBACK OFF PAGESIZE 0 LINESIZE 300\n' +
              "SELECT owner || '|' || num_rows || '|' || NVL(TO_CHAR(last_analyzed, 'YYYY-MM-DD HH24:MI:SS'), 'nunca')\n" +
              "FROM dba_tables WHERE owner NOT IN ('SYS','SYSTEM')\n" +
              'ORDER BY last_analyzed NULLS FIRST FETCH FIRST 5 ROWS ONLY;\n' +
              'EXIT\n',
            creds.user && creds.password
              ? {
                  user: creds.user,
                  password: creds.password,
                  tns: target.name ?? '',
                }
              : { user: '/', password: '', tns: '' },
          );
          const rows = outputRows(out)
            .map((line) => {
              const [owner, numRows, last] = line.split('|');
              return {
                owner: (owner ?? '').trim(),
                numRows: (numRows ?? '').trim(),
                last: (last ?? '').trim(),
              };
            })
            .filter((row) => row.owner.length > 0);
          if (rows.length === 0) {
            return {
              id: 'db-statistics',
              title: 'Última análise das tabelas (dbms_stats)',
              status: 'ok' as const,
              detail:
                'Nenhuma tabela de schema de aplicação encontrada (ou sem acesso à dba_tables).',
              docsUrl: TOTVS_DOCS_URL,
            };
          }
          const hasNever = rows.some((row) => /^nunca$/i.test(row.last));
          const oldest = rows.reduce(
            (acc, row) => {
              const date = parseDbDate(row.last);
              if (!date) return acc;
              return acc === null || date.getTime() < acc.getTime()
                ? date
                : acc;
            },
            null as Date | null,
          );
          const days = oldest
            ? Math.floor((Date.now() - oldest.getTime()) / 86_400_000)
            : null;
          const warn = hasNever || (days !== null && days > DB_STATS_WARN_DAYS);
          return {
            id: 'db-statistics',
            title: 'Última análise das tabelas (dbms_stats)',
            status: warn ? ('warn' as const) : ('ok' as const),
            detail:
              (warn
                ? 'Estatísticas antigas/nunca analisadas — use "Atualizar estatísticas Oracle" (dbms_stats). '
                : 'Dentro do aceitável. ') +
              rows
                .map(
                  (row) =>
                    `${row.owner}: ${row.numRows || '?'} rows (${row.last})`,
                )
                .join(' | '),
            docsUrl: TOTVS_DOCS_URL,
          };
        },
      ),
    );
    return items;
  }

  /** Consultas de status PostgreSQL (versão + dead tuples por tabela). */
  private async pgStatusItems(
    target: DbTarget,
    creds: DbCreds,
  ): Promise<DbStatusItem[]> {
    const database = target.name ?? 'postgres';
    const user = creds.user ?? 'postgres';
    const password = creds.password ?? '';
    let psql: { bin: string; major: number | null } | null = null;
    let resolveError: unknown = null;
    try {
      psql = await this.resolvePsqlForDb(target, { user, password }, database);
    } catch (error) {
      resolveError = error;
    }
    if (!psql) {
      return [
        {
          id: 'db-connect',
          title: 'Conexão com o PostgreSQL',
          status: 'warn',
          detail:
            'Não foi possível conectar para as consultas de status: ' +
            dbErrorTail(resolveError, password) +
            (password
              ? ''
              : ' — sem senha informada, informe usuário e senha no card e clique em "Verificar agora".'),
          docsUrl: DB_HOMOLOGADOS_DOCS_URL,
        },
      ];
    }
    const { bin, major } = psql;
    const items: DbStatusItem[] = [];
    const pgCreds: Required<PgCloneCreds> = {
      host: target.host,
      port: target.port,
      user,
      password,
    };
    items.push(
      await this.safeDbItem(
        'db-version',
        'Versão do PostgreSQL',
        DB_HOMOLOGADOS_DOCS_URL,
        async () => {
          const out = await this.psqlExec(
            bin,
            target,
            database,
            ['-w', '-tAc', 'SELECT version()'],
            pgCreds,
            DB_STATUS_TIMEOUT_MS,
          );
          const version =
            out
              .split(/\r?\n/)
              .map((l) => l.trim())
              .find(Boolean) ?? '';
          return {
            id: 'db-version',
            title: 'Versão do PostgreSQL',
            status: 'ok' as const,
            detail: `${version.slice(0, 200) || 'versão não retornada'} — psql ${major ? `embarcado ${major}` : 'do PATH'}, base "${database}".`,
            docsUrl: DB_HOMOLOGADOS_DOCS_URL,
          };
        },
      ),
    );
    items.push(
      await this.safeDbItem(
        'db-deadtuples',
        'Tuplas mortas por tabela (VACUUM)',
        TOTVS_DOCS_URL,
        async () => {
          const out = await this.psqlExec(
            bin,
            target,
            database,
            [
              '-w',
              '-tAc',
              "SELECT schemaname || '|' || relname || '|' || n_dead_tup || '|' || n_live_tup || '|' || COALESCE(last_vacuum::text, 'nunca') || '|' || COALESCE(last_autovacuum::text, 'nunca') " +
                'FROM pg_stat_user_tables ORDER BY n_dead_tup DESC LIMIT 5',
            ],
            pgCreds,
            DB_STATUS_TIMEOUT_MS,
          );
          const rows = outputRows(out)
            .map((line) => {
              const [schemaName, rel, dead, live, lastVacuum, lastAuto] =
                line.split('|');
              return {
                table: `${(schemaName ?? '').trim()}.${(rel ?? '').trim()}`,
                dead: parseNumberTolerant(dead ?? '0'),
                live: parseNumberTolerant(live ?? '0'),
                lastVacuum: (lastVacuum ?? '').trim(),
                lastAuto: (lastAuto ?? '').trim(),
              };
            })
            .filter((row) => row.table !== '.');
          if (rows.length === 0) {
            return {
              id: 'db-deadtuples',
              title: 'Tuplas mortas por tabela (VACUUM)',
              status: 'ok' as const,
              detail: `Nenhuma tabela de usuário na base "${database}".`,
              docsUrl: TOTVS_DOCS_URL,
            };
          }
          const worst = rows.reduce(
            (acc, row) =>
              !acc || row.dead / Math.max(1, row.live) > acc
                ? row.dead / Math.max(1, row.live)
                : acc,
            0,
          );
          const warn = worst > 0.2;
          return {
            id: 'db-deadtuples',
            title: 'Tuplas mortas por tabela (VACUUM)',
            status: warn ? ('warn' as const) : ('ok' as const),
            detail:
              (warn
                ? 'Acúmulo de tuplas mortas — use "VACUUM (ANALYZE)" fora do horário de pico. '
                : 'Dentro do aceitável. ') +
              rows
                .map(
                  (row) =>
                    `${row.table}: ${row.dead} mortas/${row.live} vivas (vacuum ${row.lastVacuum}, auto ${row.lastAuto})`,
                )
                .join(' | '),
            docsUrl: TOTVS_DOCS_URL,
          };
        },
      ),
    );
    return items;
  }

  /** Item de status sem nunca rejeitar (falha vira item warn com tail). */
  private async safeDbItem(
    id: string,
    title: string,
    docsUrl: string,
    run: () => Promise<DbStatusItem>,
  ): Promise<DbStatusItem> {
    try {
      return await run();
    } catch (error) {
      return {
        id,
        title,
        status: 'warn',
        detail: `não foi possível consultar: ${dbErrorTail(error)}`,
        docsUrl,
      };
    }
  }

  /**
   * sqlcmd (SQL Server). Usuário/senha via env SQLCMDUSER/SQLCMDPASSWORD —
   * nunca em argv; sem usuário usa autenticação Windows confiável (-E).
   * `-h -1 -W -s|` devolve linhas simples e fáceis de parsear.
   */
  private async sqlcmdExec(
    target: DbTarget,
    database: string | null,
    sql: string,
    creds: DbCreds,
    timeoutMs: number,
  ): Promise<string> {
    const server =
      target.port !== 1433 && !/\\/.test(target.host)
        ? `${target.host},${target.port}`
        : target.host;
    const args = ['-S', server, '-h', '-1', '-W', '-s|', '-b'];
    if (database) args.push('-d', database);
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (creds.user) {
      env.SQLCMDUSER = creds.user;
      env.SQLCMDPASSWORD = creds.password ?? '';
    } else {
      args.push('-E');
    }
    args.push('-Q', sql);
    const { stdout, stderr } = await execFileAsync('sqlcmd', args, {
      env,
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    });
    return `${stdout ?? ''}${stderr && String(stderr).trim() ? `\n${stderr}` : ''}`;
  }

  /**
   * psql (PostgreSQL) — binário explícito (embarcado versionado ou PATH),
   * senha SÓ via env `PGPASSWORD` (nunca em argv). `-w` nunca pede senha
   * interativa (falha rápido quando não há credencial/trust).
   */
  private async psqlExec(
    bin: string,
    target: DbTarget,
    database: string,
    args: string[],
    creds: Required<PgCloneCreds>,
    timeoutMs: number,
  ): Promise<string> {
    const fullArgs = [
      '-h',
      target.host,
      '-p',
      String(target.port),
      '-U',
      creds.user,
      '-d',
      database,
      ...args,
    ];
    const { stdout } = await execFileAsync(bin, fullArgs, {
      env: { ...process.env, PGPASSWORD: creds.password },
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    });
    return String(stdout ?? '');
  }

  /**
   * Variante do psqlExec que devolve bytes crus: o servidor Protheus fala
   * WIN1252/LATIN1 e decodificar o stdout como UTF-8 direto gera �.
   * Quem chama decodifica com decodeDbText() na codificação do servidor.
   */
  private async psqlExecBuf(
    bin: string,
    target: DbTarget,
    database: string,
    args: string[],
    creds: Required<PgCloneCreds>,
    timeoutMs: number,
  ): Promise<Buffer> {
    const fullArgs = [
      '-h',
      target.host,
      '-p',
      String(target.port),
      '-U',
      creds.user,
      '-d',
      database,
      ...args,
    ];
    const { stdout } = await execFileAsync(bin, fullArgs, {
      env: { ...process.env, PGPASSWORD: creds.password },
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
      encoding: 'buffer',
    });
    return Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout ?? ''));
  }

  /** Codificação do servidor Postgres (SHOW server_encoding; ASCII-seguro). */
  private async pgServerEncoding(
    bin: string,
    target: DbTarget,
    database: string,
    creds: Required<PgCloneCreds>,
  ): Promise<string> {
    try {
      const out = await this.psqlExec(
        bin,
        target,
        database,
        ['-v', 'ON_ERROR_STOP=1', '-tA', '-c', 'SHOW server_encoding'],
        creds,
        DB_ACTION_TIMEOUT_MS,
      );
      const enc = outputRows(out)[0]?.trim() ?? '';
      return enc || 'UTF8';
    } catch {
      return 'UTF8';
    }
  }

  /**
   * Resolve o psql para o servidor Postgres detectado: major via
   * `SHOW server_version_num` com o binário baseline (embarcado legado,
   * 17, 16, 15, senão PATH) e retry por cada major embarcado quando a
   * tentativa falha. Com major detectado, prefere o embarcado versionado.
   * Nunca instala nada — sem psql disponível, lança (vira warn no status).
   */
  private async resolvePsqlForDb(
    target: DbTarget,
    creds: { user: string; password: string },
    database: string,
  ): Promise<{ bin: string; major: number | null }> {
    const pgCreds: Required<PgCloneCreds> = {
      host: target.host,
      port: target.port,
      user: creds.user,
      password: creds.password,
    };
    const candidates: string[] = [];
    const baseline = resolvePgBin('psql');
    if (!candidates.includes(baseline)) candidates.push(baseline);
    for (const major of [17, 16, 15]) {
      const embedded = pgBinEmbeddedPath('psql', major);
      if (embedded && !candidates.includes(embedded)) candidates.push(embedded);
    }
    let lastError: unknown = null;
    for (const bin of candidates) {
      try {
        const out = await this.psqlExec(
          bin,
          target,
          database,
          ['-w', '-tAc', 'SHOW server_version_num'],
          pgCreds,
          DB_TOOL_CHECK_TIMEOUT_MS,
        );
        const major = parsePgServerMajorVersion(out);
        const versioned =
          major !== null ? pgBinEmbeddedPath('psql', major) : null;
        return { bin: versioned ?? bin, major };
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error('psql não encontrado no servidor do PACA.');
  }

  /**
   * Roda um script sqlplus num arquivo temporário (UTF-8) na pasta de dados
   * do PACA e apaga ao final. Sem usuário/senha (status), conecta local
   * como `/ AS SYSDBA`; a senha nunca é gravada no arquivo — só na string
   * de conexão do sqlplus.
   */
  private async runSqlplusScript(
    target: DbTarget,
    sqlBody: string,
    connect: { user: string; password: string; tns: string },
    timeoutMs = DB_ACTION_TIMEOUT_MS,
  ): Promise<string> {
    const dir = join(pacaConfig.dataDir, 'utils-db');
    await mkdir(dir, { recursive: true });
    const scriptPath = join(
      dir,
      `oracle-${Date.now()}-${randomUUID().slice(0, 8)}.sql`,
    );
    await writeFile(scriptPath, sqlBody, { encoding: 'utf-8' });
    const connectString = connect.user.startsWith('/')
      ? '/ AS SYSDBA'
      : `${connect.user}/${connect.password}${connect.tns ? `@${connect.tns}` : ''}`;
    try {
      const { stdout } = await execFileAsync(
        'sqlplus',
        ['-L', '-S', connectString, `@${scriptPath}`],
        {
          timeout: timeoutMs,
          windowsHide: true,
          maxBuffer: 16 * 1024 * 1024,
        },
      );
      const out = String(stdout ?? '');
      if (/^(ORA-|SP2-|TNS-)/m.test(out)) {
        throw new Error(
          out.split(/\r?\n/).find((l) => /^(ORA-|SP2-|TNS-)/.test(l.trim())) ??
            'erro sqlplus',
        );
      }
      return out;
    } finally {
      await rm(scriptPath, { force: true }).catch(() => undefined);
    }
  }

  // ------------------------------------------------------------- helpers internos

  /** Ambientes descobertos da última pasta bin salva (varredura silenciosa). */
  private async discoveredEnvironments(): Promise<ProtheusEnvironment[]> {
    const binPath = (this.settings.binPath() ?? '').trim();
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
  ): Promise<IniFile | null> {
    // Pasta da etiqueta ativa (DBAccess: o master, primeiro da lista).
    const raw = (
      kind === 'license'
        ? this.settings.licensePath()
        : (this.settings.dbaPaths()[0] ?? '')
    ).trim();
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

  /** Nome amigável do plano de energia ativo (texto entre parênteses do powercfg). */
  private async getActivePowerPlan(): Promise<string> {
    const { stdout } = await execFileAsync('powercfg', ['/getactivescheme'], {
      timeout: 10_000,
      windowsHide: true,
    });
    const match = stdout.match(/\(([^)]+)\)/);
    return (match ? match[1] : stdout).trim() || 'desconhecido';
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
}

/** Plano de energia é "Alto Desempenho"? (Windows pt-BR e en-US). */
export function isHighPerformancePlan(name: string): boolean {
  return /alto desempenho|high performance/i.test(name);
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
