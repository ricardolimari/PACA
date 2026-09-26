import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { hostname } from 'node:os';
import { createConnection } from 'node:net';
import { mkdir, readdir, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { ProtheusDiscoveryService } from './discovery.service';
import { IniFile, type IniDocument } from './ini-file';
import {
  escapePgIdent,
  parsePgServerMajorVersion,
  pgBinEmbeddedPath,
  resolvePgBin,
  type PgCloneCreds,
} from './pg-clone.service';
import { pacaConfig } from '../config/paca.config';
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
export function classifyDbmsType(raw: string | undefined | null): DbmsType | null {
  const value = String(raw ?? '').trim().toUpperCase();
  if (!value) return null;
  if (value.startsWith('MSSQL') || value.includes('MSSQLSRV') || value === 'FFSODBC') {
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
    (classifyDbmsType(
      sectionNames.find((name) => /^(mssql|ppostgres|postgres|oracle)/i.test(name.trim())),
    ) ??
      null);
  if (!sectionType) return null;
  const sec = typeSection ?? '';
  const from = (key: string) =>
    sec ? iniDocGet(doc, sec, key) : iniDocGetAny(doc, key);
  const hostRaw = from('SERVER') ?? from('DBMSSERVER') ?? iniDocGetAny(doc, 'DBMSSERVER') ?? iniDocGetAny(doc, 'SERVER');
  if (!hostRaw || !hostRaw.trim()) {
    return detectDbTargetFromVendorAliases(doc, source, envs, sectionType);
  }
  const { host, port: hostPort } = splitHostPort(hostRaw);
  if (!host) return null;
  const portRaw = from('PORT') ?? from('DBMSPORT') ?? iniDocGetAny(doc, 'DBMSPORT');
  const port = hostPort ?? (portRaw ? Number(portRaw.trim()) : Number.NaN);
  const finalPort =
    Number.isInteger(port) && port > 0 && port < 65536 ? port : defaultDbPort(sectionType);
  const nameRaw = from('DATABASE') ?? from('DB') ?? iniDocGetAny(doc, 'DATABASE');
  const name = nameRaw ? stripOuterQuotes(nameRaw).trim() : '';
  return { type: sectionType, host, port: finalPort, name: name || null, source };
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
    const defaultEnv = (
      env.getConfigValue('General', 'App_Environment') ?? ''
    ).trim().toLowerCase();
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
  const portRaw = Number((env.getConfigValue('DBACCESS', 'DBMSPORT') ?? '').trim());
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
    throw new BadRequestException('Informe "schema" (owner) com um valor válido.');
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
    throw new BadRequestException('Informe "database" (nome do banco) com um valor válido.');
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
  const parsed = new Date(normalized ? `${normalized[1]}T${normalized[2]}Z` : text);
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
    const indexing = out.match(/^INDEXING=(True|False)\s*$/mi)?.[1];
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
      this.auditDbFailure('Estatísticas SQL Server', `BANCO:${database}`, actor, {
        database,
        setAuto,
        erro: dbErrorTail(error, creds.password),
      });
      throw new BadRequestException(
        `Falha ao atualizar as estatísticas do banco ${database}: ${dbErrorTail(error, creds.password)}`,
      );
    }
    const updatedStats =
      outputRows(statsOutput).filter((line) => line.includes('[')).length || null;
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
      this.auditDbFailure('Rebuild de índices SQL Server', `BANCO:${database}`, actor, {
        database,
        erro: dbErrorTail(error, creds.password),
      });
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
    input: { schema?: unknown; user?: unknown; password?: unknown; tns?: unknown },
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
      this.auditDbFailure('Estatísticas Oracle (dbms_stats)', `BANCO:${schema}`, actor, {
        schema,
        tns: tns || '(local)',
        erro: dbErrorTail(error, password),
      });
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
      const { bin } = await this.resolvePsqlForDb(target, { user, password }, database);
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
   * SGBD do dbaccess.ini salvo (formato antigo TYPE/SERVER ou formato novo
   * [POSTGRES/alias] + ambiente do appserver.ini), senão [DBACCESS]/[ORACLE]
   * do appserver.ini.
   */
  private async resolveDbTarget(): Promise<DbTarget | null> {
    const dbaccessIni = await this.loadSpecialIni('dbaccess', 'lastDbaPath');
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
      const first = stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? tool;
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
      await this.safeDbItem('db-version', 'Versão do SQL Server e base', TOTVS_DOCS_URL, async () => {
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
      }),
    );
    items.push(
      await this.safeDbItem('db-fragmentation', 'Fragmentação de índices', TOTVS_DOCS_URL, async () => {
        const out = await run(
          'SELECT TOP 5 OBJECT_SCHEMA_NAME(ips.object_id) + \'.\' + OBJECT_NAME(ips.object_id) AS table_name, ' +
            'MAX(ips.avg_fragmentation_in_percent) AS frag_pct ' +
            'FROM sys.dm_db_index_physical_stats(DB_ID(), NULL, NULL, NULL, \'SAMPLED\') AS ips ' +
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
          .filter((row) => row.table.length > 0 && Number.isFinite(row.fragPct));
        if (rows.length === 0) {
          return {
            id: 'db-fragmentation',
            title: 'Fragmentação de índices',
            status: 'ok' as const,
            detail: 'Nenhum índice com fragmentação medida acima de 0%.',
            docsUrl: TOTVS_DOCS_URL,
          };
        }
        const worst = rows.reduce((acc, row) => Math.max(acc, row.fragPct), 0);
        const lines = rows
          .map((row) => `${row.table}: ${row.fragPct.toFixed(1)}%`)
          .join(' | ');
        return {
          id: 'db-fragmentation',
          title: 'Fragmentação de índices',
          status: worst > DB_MSSQL_FRAGMENTATION_WARN_PCT ? ('warn' as const) : ('ok' as const),
          detail:
            (worst > DB_MSSQL_FRAGMENTATION_WARN_PCT
              ? `${rows.filter((r) => r.fragPct > DB_MSSQL_FRAGMENTATION_WARN_PCT).length} tabela(s) acima de ${DB_MSSQL_FRAGMENTATION_WARN_PCT}% — use "Reconstruir índices" (rebuild/reorganize). `
              : 'Dentro do aceitável. ') + `Top: ${lines}`,
          docsUrl: TOTVS_DOCS_URL,
        };
      }),
    );
    items.push(
      await this.safeDbItem('db-statistics', 'Idade das estatísticas', TOTVS_DOCS_URL, async () => {
        const out = await run(
          'SELECT TOP 5 OBJECT_SCHEMA_NAME(i.object_id) + \'.\' + OBJECT_NAME(i.object_id) + \'.\' + i.name AS index_name, ' +
            'COALESCE(CONVERT(varchar(19), STATS_DATE(i.object_id, i.index_id), 120), \'nunca\') AS last_stats ' +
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
            detail: 'Nenhum índice de chave primária para avaliar nesta base.',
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
        const warn =
          hasNever ||
          (days !== null && days > DB_STATS_WARN_DAYS);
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
      }),
    );
    items.push(
      await this.safeDbItem('db-autostats', 'Auto-estatísticas do banco', TOTVS_DOCS_URL, async () => {
        const out = await run(
          'SELECT name + \'|\' + CAST(is_auto_update_stats_on AS varchar(1)) + \'|\' + CAST(is_auto_create_stats_on AS varchar(1)) FROM sys.databases WHERE name = DB_NAME()',
        );
        const line = outputRows(out)[0] ?? '';
        const [dbName, autoUpdate, autoCreate] = line.split('|').map((p) => (p ?? '').trim());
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
      }),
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
      await this.safeDbItem('db-version', 'Versão do Oracle', TOTVS_DOCS_URL, async () => {
        const out = await this.runSqlplusScript(
          target,
          'SET HEADING OFF FEEDBACK OFF PAGESIZE 0 LINESIZE 300\n' +
            'SELECT banner FROM v$version WHERE ROWNUM <= 2;\n' +
            'EXIT\n',
          creds.user && creds.password
            ? { user: creds.user, password: creds.password, tns: target.name ?? '' }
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
      }),
    );
    items.push(
      await this.safeDbItem('db-statistics', 'Última análise das tabelas (dbms_stats)', TOTVS_DOCS_URL, async () => {
        const out = await this.runSqlplusScript(
          target,
          'SET HEADING OFF FEEDBACK OFF PAGESIZE 0 LINESIZE 300\n' +
            "SELECT owner || '|' || num_rows || '|' || NVL(TO_CHAR(last_analyzed, 'YYYY-MM-DD HH24:MI:SS'), 'nunca')\n" +
            "FROM dba_tables WHERE owner NOT IN ('SYS','SYSTEM')\n" +
            'ORDER BY last_analyzed NULLS FIRST FETCH FIRST 5 ROWS ONLY;\n' +
            'EXIT\n',
          creds.user && creds.password
            ? { user: creds.user, password: creds.password, tns: target.name ?? '' }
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
            detail: 'Nenhuma tabela de schema de aplicação encontrada (ou sem acesso à dba_tables).',
            docsUrl: TOTVS_DOCS_URL,
          };
        }
        const hasNever = rows.some((row) => /^nunca$/i.test(row.last));
        const oldest = rows.reduce((acc, row) => {
          const date = parseDbDate(row.last);
          if (!date) return acc;
          return acc === null || date.getTime() < acc.getTime() ? date : acc;
        }, null as Date | null);
        const days = oldest ? Math.floor((Date.now() - oldest.getTime()) / 86_400_000) : null;
        const warn = hasNever || (days !== null && days > DB_STATS_WARN_DAYS);
        return {
          id: 'db-statistics',
          title: 'Última análise das tabelas (dbms_stats)',
          status: warn ? ('warn' as const) : ('ok' as const),
          detail:
            (warn
              ? 'Estatísticas antigas/nunca analisadas — use "Atualizar estatísticas Oracle" (dbms_stats). '
              : 'Dentro do aceitável. ') +
            rows.map((row) => `${row.owner}: ${row.numRows || '?'} rows (${row.last})`).join(' | '),
          docsUrl: TOTVS_DOCS_URL,
        };
      }),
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
            (password ? '' : ' — sem senha informada, informe usuário e senha no card e clique em "Verificar agora".'),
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
      await this.safeDbItem('db-version', 'Versão do PostgreSQL', DB_HOMOLOGADOS_DOCS_URL, async () => {
        const out = await this.psqlExec(
          bin,
          target,
          database,
          ['-w', '-tAc', 'SELECT version()'],
          pgCreds,
          DB_STATUS_TIMEOUT_MS,
        );
        const version = out.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? '';
        return {
          id: 'db-version',
          title: 'Versão do PostgreSQL',
          status: 'ok' as const,
          detail: `${version.slice(0, 200) || 'versão não retornada'} — psql ${major ? `embarcado ${major}` : 'do PATH'}, base "${database}".`,
          docsUrl: DB_HOMOLOGADOS_DOCS_URL,
        };
      }),
    );
    items.push(
      await this.safeDbItem('db-deadtuples', 'Tuplas mortas por tabela (VACUUM)', TOTVS_DOCS_URL, async () => {
        const out = await this.psqlExec(
          bin,
          target,
          database,
          [
            '-w',
            '-tAc',
            'SELECT schemaname || \'|\' || relname || \'|\' || n_dead_tup || \'|\' || n_live_tup || \'|\' || COALESCE(last_vacuum::text, \'nunca\') || \'|\' || COALESCE(last_autovacuum::text, \'nunca\') ' +
              'FROM pg_stat_user_tables ORDER BY n_dead_tup DESC LIMIT 5',
          ],
          pgCreds,
          DB_STATUS_TIMEOUT_MS,
        );
        const rows = outputRows(out)
          .map((line) => {
            const [schemaName, rel, dead, live, lastVacuum, lastAuto] = line.split('|');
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
      }),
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
        const versioned = major !== null ? pgBinEmbeddedPath('psql', major) : null;
        return { bin: versioned ?? bin, major };
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError ?? new Error('psql não encontrado no servidor do PACA.');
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
  ): Promise<string> {
    const dir = join(pacaConfig.dataDir, 'utils-db');
    await mkdir(dir, { recursive: true });
    const scriptPath = join(dir, `oracle-${Date.now()}-${randomUUID().slice(0, 8)}.sql`);
    await writeFile(scriptPath, sqlBody, { encoding: 'utf-8' });
    const connectString = connect.user.startsWith('/')
      ? '/ AS SYSDBA'
      : `${connect.user}/${connect.password}${connect.tns ? `@${connect.tns}` : ''}`;
    try {
      const { stdout } = await execFileAsync(
        'sqlplus',
        ['-L', '-S', connectString, `@${scriptPath}`],
        {
          timeout: DB_ACTION_TIMEOUT_MS,
          windowsHide: true,
          maxBuffer: 16 * 1024 * 1024,
        },
      );
      const out = String(stdout ?? '');
      if (/^(ORA-|SP2-|TNS-)/m.test(out)) {
        throw new Error(out.split(/\r?\n/).find((l) => /^(ORA-|SP2-|TNS-)/.test(l.trim())) ?? 'erro sqlplus');
      }
      return out;
    } finally {
      await rm(scriptPath, { force: true }).catch(() => undefined);
    }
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
