/**
 * Escrita atômica de arquivos `.ini` do Protheus (sempre CP1252).
 *
 * A escrita de `.ini` é A QUENTE — o appserver NÃO precisa estar parado
 * (a troca a quente de RPO reescreve o SourcePath e reinicia o serviço
 * depois). Este helper blinda TODA escrita contra:
 *
 * - corrida entre escritores concorrentes (`withIniLock` por caminho);
 * - escrita parcial por crash/falta de luz (tmp único + fsync + rename);
 * - arquivo inválido no disco (read-back verify com `expectExact` ou
 *   `expectKeys`, com reversão automática ao `originalBuffer`);
 * - perda do formato original (`dominantEol` preserva CRLF).
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import * as iconv from 'iconv-lite';
import * as ini from 'ini';
import { pacaConfig } from '../config/paca.config';

/** Janela para considerar um `.paca-*.tmp` órfão (24h). */
const STALE_TMP_MS = 24 * 60 * 60 * 1000;

export interface IniLogger {
  warn(m: string): void;
  error(m: string): void;
}

export interface IniExpectedKey {
  section: string;
  key: string;
  value: string;
}

export interface IniWriteAtomicOptions {
  fullPath: string;
  content: string;
  originalBuffer?: Buffer;
  expectExact?: boolean;
  expectKeys?: IniExpectedKey[];
  logger?: IniLogger;
}

/**
 * Erro lançado quando a conferência pós-escrita (read-back verify) falha.
 * Quando `originalBuffer` foi informado, o arquivo já foi revertido ao
 * estado original antes do lançamento.
 */
export class IniVerifyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IniVerifyError';
  }
}

/** Decodifica o buffer do `.ini` (CP1252, com tolerância a BOM UTF-8). */
export function decodeIniBuffer(buffer: Buffer): string {
  if (
    buffer.length >= 3 &&
    buffer[0] === 0xef &&
    buffer[1] === 0xbb &&
    buffer[2] === 0xbf
  ) {
    return buffer.subarray(3).toString('utf8');
  }
  let text = iconv.decode(buffer, 'cp1252');
  if (text.startsWith('ï»¿')) {
    text = text.slice(3);
  }
  if (text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1);
  }
  return text;
}

/**
 * EOL dominante do texto original: CRLF quando o original usa
 * predominantemente `\r\n`, senão `\n`. Texto vazio/sem quebra → `\n`.
 */
export function dominantEol(text: string): '\r\n' | '\n' {
  let crlf = 0;
  let lf = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') {
      if (i > 0 && text[i - 1] === '\r') {
        crlf += 1;
      } else {
        lf += 1;
      }
    }
  }
  return crlf > 0 && crlf >= lf ? '\r\n' : '\n';
}

// ------------------------------------------------------------------ lock

const lockTails = new Map<string, Promise<void>>();
const activeKeys = new Set<string>();

function normalizeLockKey(fullPath: string): string {
  return resolve(fullPath).toLowerCase();
}

/**
 * Serializa operações ao MESMO caminho (chave normalizada). O lock deve
 * envolver o ciclo COMPLETO (ler original → calcular novo conteúdo →
 * criar backup → escrever), não só a escrita, para evitar lost update.
 * Reentrante: quem já detém o lock do caminho executa direto (evita
 * deadlock quando `writeIniAtomic` é chamado dentro de um lock externo).
 */
export function withIniLock<T>(
  fullPath: string,
  fn: () => Promise<T>,
): Promise<T> {
  const key = normalizeLockKey(fullPath);
  if (activeKeys.has(key)) {
    return fn();
  }
  const prev = lockTails.get(key) ?? Promise.resolve();
  const task = prev.then(async () => {
    activeKeys.add(key);
    try {
      return await fn();
    } finally {
      activeKeys.delete(key);
    }
  });
  const tail = task.then(
    () => undefined,
    () => undefined,
  );
  lockTails.set(key, tail);
  const cleanup = (): void => {
    if (lockTails.get(key) === tail) {
      lockTails.delete(key);
    }
  };
  task.then(cleanup, cleanup);
  return task;
}

// ------------------------------------------------------- escrita atômica

function uniqueTmpPath(fullPath: string): string {
  const rand = randomBytes(3).toString('hex');
  return `${fullPath}.paca-${process.pid}-${Date.now().toString(36)}-${rand}.tmp`;
}

async function safeUnlink(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch {
    /* best-effort */
  }
}

/** Códigos do Windows para "arquivo em uso / sem permissão agora" — vale tentar de novo. */
const TRANSIENT_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

/** O Windows não deixou gravar o `.ini` (em uso por outro programa ou sem permissão). */
export class IniNotWritableError extends Error {
  readonly code?: string;
  constructor(fullPath: string, cause: unknown) {
    const code = (cause as { code?: string } | null)?.code;
    super(
      `O Windows não deixou gravar "${fullPath}"${code ? ` (${code})` : ''}: o arquivo está em uso por outro programa ` +
        `(antivírus, backup, indexador) ou a conta do PACA não tem permissão de escrita nele ou na pasta. ` +
        `Tente de novo em instantes ou libere o arquivo.`,
    );
    this.name = 'IniNotWritableError';
    this.code = code;
  }
}

export interface RenameRetryOptions {
  attempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  renameFn?: (from: string, to: string) => Promise<void>;
}

/**
 * `rename` com recuo para EPERM/EBUSY/EACCES: no Windows a troca do `.ini` falha enquanto outro processo
 * (antivírus, backup, o próprio appserver) o mantém aberto, e isso costuma passar em instantes.
 * 8 tentativas, 250 ms dobrando até 2 s (~10 s no total). Outros erros sobem na hora.
 */
export async function renameWithRetry(
  from: string,
  to: string,
  opts: RenameRetryOptions = {},
): Promise<void> {
  const attempts = opts.attempts ?? 8;
  const base = opts.baseDelayMs ?? 250;
  const max = opts.maxDelayMs ?? 2000;
  const doRename = opts.renameFn ?? rename;
  let lastError: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      await doRename(from, to);
      return;
    } catch (error) {
      lastError = error;
      const code = (error as { code?: string } | null)?.code ?? '';
      if (!TRANSIENT_FS_CODES.has(code)) throw error;
      if (i < attempts - 1) {
        await new Promise((r) => setTimeout(r, Math.min(max, base * 2 ** i)));
      }
    }
  }
  throw new IniNotWritableError(to, lastError);
}

/**
 * Confere ANTES de mexer em qualquer coisa que dá para gravar no `.ini`: a pasta aceita arquivo novo e o
 * arquivo abre para escrita. Não detecta todo bloqueio de troca (por isso a escrita também tenta de novo),
 * mas pega permissão negada e somente-leitura cedo, com "nada foi alterado".
 */
export async function assertIniWritable(fullPath: string): Promise<void> {
  const probe = uniqueTmpPath(fullPath);
  try {
    await writeFile(probe, 'x');
  } catch (error) {
    throw new IniNotWritableError(fullPath, error);
  } finally {
    await safeUnlink(probe);
  }
  try {
    const handle = await open(fullPath, 'r+');
    await handle.close();
  } catch (error) {
    throw new IniNotWritableError(fullPath, error);
  }
}

/** Remove `.paca-*.tmp` (inclui o legado `.paca-tmp` fixo) com mtime > 24h. */
async function sweepStaleTmps(
  fullPath: string,
  logger?: IniLogger,
): Promise<void> {
  try {
    const dir = dirname(fullPath);
    const base = basename(fullPath);
    const prefix = `${base}.paca-`;
    const legacy = `${base}.paca-tmp`;
    const entries = await readdir(dir);
    const now = Date.now();
    for (const entry of entries) {
      if (!entry.startsWith(prefix)) {
        continue;
      }
      // Tmps únicos terminam em `.tmp`; o legado de sufixo fixo é `.paca-tmp`.
      if (!entry.endsWith('.tmp') && entry !== legacy) {
        continue;
      }
      try {
        const mtime = (await stat(join(dir, entry))).mtimeMs;
        if (now - mtime > STALE_TMP_MS) {
          await unlink(join(dir, entry));
        }
      } catch {
        /* best-effort por arquivo */
      }
    }
  } catch (error) {
    logger?.warn(
      `Limpeza de temporários de "${fullPath}" ignorada: ${String(error)}.`,
    );
  }
}

/** Grava o buffer via tmp único → fsync → rename (sem verificação). */
async function writeBufferAtomic(
  fullPath: string,
  data: Buffer,
): Promise<void> {
  const tmp = uniqueTmpPath(fullPath);
  try {
    const handle = await open(tmp, 'w');
    try {
      let offset = 0;
      while (offset < data.length) {
        const { bytesWritten } = await handle.write(
          data,
          offset,
          data.length - offset,
        );
        if (bytesWritten <= 0) {
          break;
        }
        offset += bytesWritten;
      }
      // fsync: sem isso um power loss pode journalar o rename antes dos dados.
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    await safeUnlink(tmp);
    throw error;
  }
  try {
    await renameWithRetry(tmp, fullPath);
  } catch (error) {
    await safeUnlink(tmp);
    throw error;
  }
}

function findIniValue(
  parsed: unknown,
  section: string,
  key: string,
): string | undefined {
  if (!parsed || typeof parsed !== 'object') {
    return undefined;
  }
  const doc = parsed as Record<string, unknown>;
  const secName = Object.keys(doc).find(
    (name) => name.toLowerCase() === section.toLowerCase(),
  );
  if (!secName) {
    return undefined;
  }
  const sec = doc[secName];
  if (!sec || typeof sec !== 'object') {
    return undefined;
  }
  const record = sec as Record<string, unknown>;
  const keyName = Object.keys(record).find(
    (name) => name.toLowerCase() === key.toLowerCase(),
  );
  if (!keyName) {
    return undefined;
  }
  const value = record[keyName];
  return value === undefined || value === null ? undefined : String(value);
}

async function failVerify(
  fullPath: string,
  originalBuffer: Buffer | undefined,
  reason: string,
  logger?: IniLogger,
): Promise<never> {
  if (originalBuffer) {
    try {
      await writeBufferAtomic(fullPath, originalBuffer);
    } catch (restoreError) {
      const msg =
        `${reason} A tentativa de reverter ao estado original também falhou ` +
        `(${String(restoreError)}). Restaure manualmente um backup de ` +
        `"${iniBackupsDir()}" para "${fullPath}" e confira o arquivo antes de continuar.`;
      logger?.error(msg);
      throw new IniVerifyError(msg);
    }
    const msg =
      `${reason} O arquivo foi revertido automaticamente ao estado ` +
      `anterior à escrita. Confira o arquivo e tente novamente; se o ` +
      `problema persistir, restaure um backup de "${iniBackupsDir()}".`;
    logger?.error(msg);
    throw new IniVerifyError(msg);
  }
  const msg =
    `${reason} Não havia cópia do conteúdo original para reversão ` +
    `automática — o arquivo pode estar inconsistente. Restaure manualmente ` +
    `um backup de "${iniBackupsDir()}" para "${fullPath}" e confira o ` +
    `arquivo antes de continuar.`;
  logger?.error(msg);
  throw new IniVerifyError(msg);
}

async function writeIniAtomicInner(opts: IniWriteAtomicOptions): Promise<void> {
  const { fullPath, content, originalBuffer, expectExact, expectKeys, logger } =
    opts;
  // Rede de segurança (catch-all): garante o sidecar mesmo quando o call
  // site esqueceu o helper explícito. Best-effort, nunca bloqueia a escrita.
  // Quando o caller já gravou o sidecar com o mesmo buffer, o dedup por
  // conteúdo evita a segunda cópia.
  if (originalBuffer) {
    await writeIniSidecarBackup(fullPath, originalBuffer, logger);
  }
  const encoded = iconv.encode(content, 'cp1252');
  await sweepStaleTmps(fullPath, logger);
  await writeBufferAtomic(fullPath, encoded);

  // READ-BACK VERIFY: relê e confere o que realmente ficou no disco.
  let reRead: Buffer;
  try {
    reRead = await readFile(fullPath);
  } catch (error) {
    await failVerify(
      fullPath,
      originalBuffer,
      `Falha ao reler "${fullPath}" para conferência após a escrita (${String(error)}). ` +
        `Verifique o disco e as permissões da pasta.`,
      logger,
    );
  }
  let parsed: unknown;
  try {
    parsed = ini.parse(decodeIniBuffer(reRead!));
  } catch (error) {
    await failVerify(
      fullPath,
      originalBuffer,
      `O conteúdo gravado em "${fullPath}" não é um .ini válido na leitura de ` +
        `conferência (${String(error)}). Nada foi aplicado de forma confiável.`,
      logger,
    );
  }
  if (expectExact && !reRead!.equals(encoded)) {
    await failVerify(
      fullPath,
      originalBuffer,
      `A conferência do conteúdo gravado em "${fullPath}" divergiu do ` +
        `esperado (bytes relidos diferentes dos escritos).`,
      logger,
    );
  }
  if (expectKeys) {
    for (const expected of expectKeys) {
      const found = findIniValue(parsed, expected.section, expected.key);
      if (found !== expected.value) {
        await failVerify(
          fullPath,
          originalBuffer,
          `A conferência do conteúdo gravado em "${fullPath}" divergiu do ` +
            `esperado: [${expected.section}] ${expected.key} relido como ` +
            `"${found ?? '<ausente>'}" em vez de "${expected.value}".`,
          logger,
        );
      }
    }
  }
}

/**
 * Escrita atômica de `.ini` com verificação de leitura.
 * Roda dentro de `withIniLock` do caminho.
 */
export async function writeIniAtomic(
  opts: IniWriteAtomicOptions,
): Promise<void> {
  return withIniLock(opts.fullPath, () => writeIniAtomicInner(opts));
}

// -------------------------------------------------------- backups de ini

/** Pasta onde vivem os backups versionados de `.ini` (`*.bak`). */
export function iniBackupsDir(): string {
  return join(pacaConfig.dataDir, 'backups', 'ini');
}

function backupIndexPath(): string {
  return join(iniBackupsDir(), 'index.json');
}

/**
 * Lê o índice backupPath → originalPath (objeto plano). Arquivo ausente
 * ou corrompido resulta em mapa vazio — nunca lança.
 */
export function readIniBackupIndex(): Record<string, string> {
  try {
    const raw = readFileSync(backupIndexPath(), { encoding: 'utf-8' });
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(
      parsed as Record<string, unknown>,
    )) {
      if (typeof value === 'string') {
        out[key] = value;
      }
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * Registra backupPath → originalPath no índice (`best-effort`, nunca
 * lança; idempotente). Escrita do índice via tmp + rename.
 */
export async function recordIniBackupIndex(
  backupPath: string,
  originalPath: string,
): Promise<void> {
  try {
    await mkdir(iniBackupsDir(), { recursive: true });
    const current = readIniBackupIndex();
    if (current[backupPath] === originalPath) {
      return;
    }
    current[backupPath] = originalPath;
    const tmp = `${backupIndexPath()}.${process.pid}-${Date.now().toString(36)}.tmp`;
    try {
      await writeFile(tmp, JSON.stringify(current, null, 2), {
        encoding: 'utf-8',
      });
      await rename(tmp, backupIndexPath());
    } catch {
      await safeUnlink(tmp);
    }
  } catch {
    /* best-effort */
  }
}

const BACKUP_STAMP_RE = /-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}$/;
const BACKUP_INDEX_PREFIX_RE = /^(\d+-)+/;

/** Deriva o nome do arquivo original a partir do nome do `.bak`. */
export function backupGroupKey(fileName: string): string {
  const withoutExt = fileName.replace(/\.bak$/i, '');
  const withoutIndex = withoutExt.replace(BACKUP_INDEX_PREFIX_RE, '');
  return withoutIndex.replace(BACKUP_STAMP_RE, '');
}

async function mtimeOrZero(fullPath: string): Promise<number> {
  try {
    return (await stat(fullPath)).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * Mantém os `keepPerFile` backups mais recentes (por mtime) de cada
 * arquivo original e apaga o resto. Best-effort, nunca lança.
 */
export async function pruneIniBackups(keepPerFile = 30): Promise<void> {
  try {
    const dir = iniBackupsDir();
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch {
      return;
    }
    const groups = new Map<string, string[]>();
    for (const entry of entries) {
      if (!entry.toLowerCase().endsWith('.bak')) {
        continue;
      }
      const key = backupGroupKey(entry);
      const list = groups.get(key) ?? [];
      list.push(join(dir, entry));
      groups.set(key, list);
    }
    for (const [, files] of groups) {
      if (files.length <= keepPerFile) {
        continue;
      }
      const withMtime = await Promise.all(
        files.map(async (file) => ({ file, mtime: await mtimeOrZero(file) })),
      );
      withMtime.sort((a, b) => b.mtime - a.mtime);
      for (const stale of withMtime.slice(keepPerFile)) {
        await safeUnlink(stale.file);
      }
    }
  } catch {
    /* best-effort */
  }
}

/** Quantidade máxima de sidecars mantidos por arquivo original (inclui o novo). */
const SIDECAR_KEEP = 3;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function sidecarStamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
}

/**
 * Backup local (sidecar) ao lado do `.ini` original: <ini>.paca-bak-<stamp>.bak
 * Diferente do backup central (`backups/ini/`), este é VISÍVEL ao operador
 * que abre a pasta do appserver. Best-effort: falha NUNCA aborta a escrita
 * (o backup central continua sendo a garantia). Retorna o caminho gravado
 * ou null.
 */
export async function writeIniSidecarBackup(
  fullPath: string,
  originalBuffer: Buffer,
  logger?: IniLogger,
): Promise<string | null> {
  try {
    // Arquivo novo (ainda não existe no disco): sem o que copiar, sem sidecar.
    if (!originalBuffer || originalBuffer.length === 0) {
      return null;
    }
    const dir = dirname(fullPath);
    const base = basename(fullPath);
    const pattern = new RegExp(`^${escapeRegExp(base)}\\.paca-bak-.*\\.bak$`);
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch (error) {
      logger?.warn(
        `Backup local (sidecar) de "${fullPath}" ignorado: ${String(error)}.`,
      );
      return null;
    }
    const matches = entries.filter((entry) => pattern.test(entry));
    if (matches.length > 0) {
      const withMtime = await Promise.all(
        matches.map(async (entry) => ({
          entry,
          mtime: await mtimeOrZero(join(dir, entry)),
        })),
      );
      withMtime.sort((a, b) => b.mtime - a.mtime);
      // Dedup por conteúdo: byte-idêntico ao sidecar mais recente → pula
      // a gravação (evita encher a pasta com cópias idênticas quando o
      // helper explícito e o catch-all disparam na mesma edição).
      try {
        const newest = await readFile(join(dir, withMtime[0].entry));
        if (newest.equals(originalBuffer)) {
          return join(dir, withMtime[0].entry);
        }
      } catch {
        /* ilegível: segue para gravar um novo */
      }
      // Rotação local: manter no máximo SIDECAR_KEEP incluindo a nova.
      for (const stale of withMtime.slice(SIDECAR_KEEP - 1)) {
        await safeUnlink(join(dir, stale.entry));
      }
    }
    const stamp = sidecarStamp();
    let candidate = join(dir, `${base}.paca-bak-${stamp}.bak`);
    let suffix = 1;
    while (matches.includes(basename(candidate))) {
      candidate = join(dir, `${base}.paca-bak-${stamp}-${suffix}.bak`);
      suffix += 1;
    }
    await writeFile(candidate, originalBuffer);
    return candidate;
  } catch (error) {
    logger?.warn(
      `Backup local (sidecar) de "${fullPath}" ignorado: ${String(error)}.`,
    );
    return null;
  }
}

/**
 * Backup central versionado de `.ini` (`backups/ini/`, fonte de verdade
 * para restore + retenção) + sidecar local visível ao lado do original.
 * Substitui os blocos duplicados de mkdir/stamp/writeFile/index/prune
 * espalhados pelos writers. Retorna o caminho central e o do sidecar
 * (null quando o sidecar foi pulado — best-effort).
 */
export async function backupIniFile(
  fullPath: string,
  originalBuffer: Buffer,
  opts: { logger?: IniLogger } = {},
): Promise<{ backupPath: string; sidecarBackupPath: string | null }> {
  const backupDir = iniBackupsDir();
  await mkdir(backupDir, { recursive: true });
  const stamp = sidecarStamp();
  const backupPath = join(backupDir, `${basename(fullPath)}-${stamp}.bak`);
  await writeFile(backupPath, originalBuffer);
  await recordIniBackupIndex(backupPath, fullPath);
  await pruneIniBackups();
  const sidecarBackupPath = await writeIniSidecarBackup(
    fullPath,
    originalBuffer,
    opts.logger,
  );
  return { backupPath, sidecarBackupPath };
}
