import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';
import { pacaConfig } from '../config/paca.config';

export type OperationLogLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR';

/**
 * Origens conhecidas do log operacional (prefixo `[origem]` da linha).
 * O tipo aceita qualquer string — a união abaixo é só documentação das
 * origens usadas hoje; novas origens não quebram a compilação.
 */
export type OperationLogOrigin =
  | 'api'
  | 'daemon'
  | 'schedule'
  | 'patch'
  | 'deploy'
  | 'dbclone'
  | 'audit'
  | 'auth'
  | 'system'
  | 'compile'
  | 'git'
  | 'ini'
  | 'maintenance'
  | (string & Record<never, never>);

export const OPERATION_LOG_OPTIONS = 'OPERATION_LOG_OPTIONS';

export interface OperationLogOptions {
  /** Pasta do log (default: `<dataDir>/logs`). Overridable para testes. */
  dir?: string;
  /** Tamanho máximo do `paca.log` antes de rodar (default: 10 MB). */
  maxBytes?: number;
  /** Nº de arquivos rodados mantidos (`paca.log.1`…`.N`, default: 5). */
  maxRotated?: number;
}

export const OPERATION_LOG_DIR_NAME = 'logs';
export const OPERATION_LOG_FILE_NAME = 'paca.log';
export const OPERATION_LOG_MAX_BYTES = 10 * 1024 * 1024;
export const OPERATION_LOG_MAX_ROTATED = 5;
/** Teto do `extra` serializado por linha (evita linha quilométrica). */
export const OPERATION_LOG_MAX_EXTRA_CHARS = 4000;

export const REDACTED_LOG_VALUE = '***';

/**
 * Trechos (case-insensitive) que marcam uma chave como sensível.
 * Mesma regra do `GET /api/settings` (`settings.controller.ts`): inclui
 * `tdsPsw` via `psw`, senhas de SGBD via `password`/`senha`, e tokens.
 * `passwd` entra como extensão defensiva (`psw` não é substring de
 * `passwd`).
 */
const SENSITIVE_LOG_KEY_PARTS = [
  'psw',
  'passwd',
  'password',
  'senha',
  'secret',
  'token',
  'webhook',
];

export function isSensitiveLogKey(key: string): boolean {
  const lower = String(key ?? '').toLowerCase();
  return SENSITIVE_LOG_KEY_PARTS.some((part) => lower.includes(part));
}

const SENSITIVE_KEY_ALTERNATION =
  '(?:psw|passwd|password|senha|secret|token|webhook)';
// `"chave": "valor"` / `'chave': 'valor'` / `"chave": valor` (JSON-ish).
const JSON_SECRET_PATTERN = new RegExp(
  `("[A-Za-z0-9_.$-]*?${SENSITIVE_KEY_ALTERNATION}[A-Za-z0-9_.$-]*"` +
    `|'[A-Za-z0-9_.$-]*?${SENSITIVE_KEY_ALTERNATION}[A-Za-z0-9_.$-]*')` +
    `(\\s*:\\s*)("[^"]*"|'[^']*'|[^\\s,}]+)`,
  'gi',
);
// Envelope `{key,value}` do POST /api/settings: o segredo está em `value`
// quando `key` é sensível (ex.: {"key":"pgclone.password","value":"..."}).
const SETTINGS_ENVELOPE_PATTERN = new RegExp(
  `("key"\\s*:\\s*"[^"]*?${SENSITIVE_KEY_ALTERNATION}[^"]*")` +
    `(\\s*,\\s*"value"\\s*:\\s*)("[^"]*"|'[^']*'|[^\\s,}]+)`,
  'gi',
);
// `chave=valor` / `chave: valor` fora de JSON (query, argv, texto livre).
const KV_SECRET_PATTERN = new RegExp(
  `\\b([A-Za-z0-9_.$-]*?${SENSITIVE_KEY_ALTERNATION}[A-Za-z0-9_.$-]*)` +
    `(\\s*[=:]\\s*)([^\\s,;}&\\]]+)`,
  'gi',
);
// `Bearer <token>` / `Basic <base64>` em texto livre.
const AUTH_SCHEME_PATTERN = /\b(Bearer|Basic)\s+[A-Za-z0-9\-._~+/=]+/gi;

/** Redige segredos embutidos em texto livre (query, argv, stack, comando). */
export function redactLogText(text: string): string {
  return String(text ?? '')
    .replace(SETTINGS_ENVELOPE_PATTERN, `$1$2"${REDACTED_LOG_VALUE}"`)
    .replace(JSON_SECRET_PATTERN, `$1$2"${REDACTED_LOG_VALUE}"`)
    .replace(KV_SECRET_PATTERN, `$1$2${REDACTED_LOG_VALUE}`)
    .replace(AUTH_SCHEME_PATTERN, `$1 ${REDACTED_LOG_VALUE}`);
}

const REDACT_MAX_DEPTH = 10;

/**
 * Redige segredos num valor qualquer (query/body/detail): chaves sensíveis
 * viram `"***"` (inclusive aninhadas em objetos/arrays e dentro de JSON em
 * string), demais strings passam por `redactLogText`. Nunca lança.
 */
export function redactLogValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (
      depth < REDACT_MAX_DEPTH &&
      trimmed.startsWith('{') &&
      trimmed.endsWith('}')
    ) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return JSON.stringify(redactLogValue(parsed, depth + 1));
        }
      } catch {
        /* não é JSON: cai na redação de texto */
      }
    }
    return redactLogText(value);
  }
  if (depth >= REDACT_MAX_DEPTH) return '[truncated]';
  if (Array.isArray(value)) {
    return value.map((item) => redactLogValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(
      value as Record<string, unknown>,
    )) {
      out[key] = isSensitiveLogKey(key)
        ? REDACTED_LOG_VALUE
        : redactLogValue(item, depth + 1);
    }
    // Envelope `{key,value}` do POST /api/settings (ex.: chave
    // "pgclone.password" com a senha em `value`).
    if (
      typeof out.key === 'string' &&
      isSensitiveLogKey(out.key) &&
      'value' in out
    ) {
      out.value = REDACTED_LOG_VALUE;
    }
    return out;
  }
  return value;
}

/** Timestamp ISO-8601 no fuso local do servidor, com offset (`-03:00`). */
export function formatOperationTimestamp(date: Date = new Date()): string {
  const pad = (n: number, width = 2): string => String(n).padStart(width, '0');
  const aheadMin = -date.getTimezoneOffset();
  const sign = aheadMin >= 0 ? '+' : '-';
  const abs = Math.abs(aheadMin);
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
    `.${pad(date.getMilliseconds(), 3)}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

function oneLine(text: string): string {
  return String(text ?? '').replace(/\r?\n/g, ' | ');
}

function stringifyExtra(extra: unknown): string {
  let text: string;
  try {
    const redacted = redactLogValue(extra);
    text = typeof redacted === 'string' ? redacted : JSON.stringify(redacted);
  } catch {
    text = '[unserializable]';
  }
  if (text.length > OPERATION_LOG_MAX_EXTRA_CHARS) {
    text = `${text.slice(0, OPERATION_LOG_MAX_EXTRA_CHARS)}…(truncado)`;
  }
  return oneLine(text);
}

/**
 * Monta uma linha do log operacional:
 * `2026-09-20T12:00:00.000-03:00 [INFO ] [api     ] mensagem extra…`
 */
export function buildOperationLogLine(
  level: OperationLogLevel,
  origin: OperationLogOrigin,
  message: string,
  extra?: unknown,
  now: Date = new Date(),
): string {
  const parts = [
    formatOperationTimestamp(now),
    `[${level.padEnd(5, ' ')}]`,
    `[${String(origin ?? 'system').padEnd(8, ' ')}]`,
    oneLine(message),
  ];
  if (extra !== undefined) {
    parts.push(stringifyExtra(extra));
  }
  return parts.join(' ');
}

/** Entrada de auditoria espelhada no log (mesmo shape de `AuditEntry`). */
export interface OperationAuditLine {
  actor: string;
  action: string;
  target?: string;
  result: string;
  detail?: unknown;
}

/**
 * Log operacional interno (dev-only, em disco, invisível na interface web).
 *
 * Arquivo contínuo em `<dataDir>/logs/paca.log`, uma linha por evento, com
 * rotação **por tamanho** (10 MB → `paca.log.1`…`.5`, recomeça): rotação por
 * data geraria um arquivo quase vazio por dia no volume baixo e irregular do
 * PACA, enquanto o limite por tamanho bota um teto rígido no uso de disco
 * (~60 MB). Escrita síncrona + best-effort: o volume é baixo (requisições de
 * um painel admin + eventos de negócio) e o log nunca pode derrubar nem
 * atrasar visivelmente uma operação — qualquer falha de I/O desabilita o
 * serviço silenciosamente. Sem dependência nova: só `node:fs`.
 */
@Injectable()
export class OperationLogService {
  private readonly dir: string;
  private readonly file: string;
  private readonly maxBytes: number;
  private readonly maxRotated: number;
  private disabled = false;

  constructor(
    @Optional()
    @Inject(OPERATION_LOG_OPTIONS)
    opts?: OperationLogOptions,
  ) {
    this.dir =
      opts?.dir?.trim() || join(pacaConfig.dataDir, OPERATION_LOG_DIR_NAME);
    this.file = join(this.dir, OPERATION_LOG_FILE_NAME);
    this.maxBytes = opts?.maxBytes ?? OPERATION_LOG_MAX_BYTES;
    this.maxRotated = opts?.maxRotated ?? OPERATION_LOG_MAX_ROTATED;
    try {
      mkdirSync(this.dir, { recursive: true });
    } catch {
      this.disabled = true;
    }
  }

  /** Caminho do arquivo atual (diagnóstico; sem endpoint HTTP que o exponha). */
  get logPath(): string {
    return this.file;
  }

  log(
    level: OperationLogLevel,
    origin: OperationLogOrigin,
    message: string,
    extra?: unknown,
  ): void {
    if (this.disabled) return;
    try {
      const line = `${buildOperationLogLine(level, origin, message, extra)}\n`;
      this.rotateIfNeeded(Buffer.byteLength(line, 'utf-8'));
      appendFileSync(this.file, line, { encoding: 'utf-8' });
    } catch {
      /* log operacional nunca quebra a operação */
    }
  }

  debug(origin: OperationLogOrigin, message: string, extra?: unknown): void {
    this.log('DEBUG', origin, message, extra);
  }

  info(origin: OperationLogOrigin, message: string, extra?: unknown): void {
    this.log('INFO', origin, message, extra);
  }

  warn(origin: OperationLogOrigin, message: string, extra?: unknown): void {
    this.log('WARN', origin, message, extra);
  }

  error(origin: OperationLogOrigin, message: string, extra?: unknown): void {
    this.log('ERROR', origin, message, extra);
  }

  /**
   * Espelho em arquivo de cada `audit.record`: mesma informação da tabela
   * SQLite, em linha rica legível (`action | actor=… | target=… | result=…`
   * + `detail` redigido). A auditoria continua na SQLite; este é o arquivo
   * paralelo dev-only — sem duplicar escrita na tabela.
   */
  auditLine(entry: OperationAuditLine): void {
    const message =
      `${entry.action} | actor=${entry.actor} | ` +
      `target=${entry.target ?? '-'} | result=${entry.result}`;
    this.info('audit', message, entry.detail);
  }

  /**
   * Rotação por tamanho: ao estourar `maxBytes`, `paca.log` vira `.1`
   * (`.1`→`.2`…), o mais antigo além de `maxRotated` é descartado.
   */
  private rotateIfNeeded(nextBytes: number): void {
    let size = 0;
    try {
      size = statSync(this.file).size;
    } catch {
      return; // arquivo ainda não existe: nada a rodar
    }
    if (size + nextBytes <= this.maxBytes) return;
    try {
      const oldest = `${this.file}.${this.maxRotated}`;
      if (existsSync(oldest)) rmSync(oldest);
      for (let i = this.maxRotated - 1; i >= 1; i -= 1) {
        const from = `${this.file}.${i}`;
        if (existsSync(from)) renameSync(from, `${this.file}.${i + 1}`);
      }
      renameSync(this.file, `${this.file}.1`);
    } catch {
      /* rotação é best-effort; o append abaixo ainda tenta */
    }
  }
}
