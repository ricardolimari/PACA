import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { AuditLogService } from '../persistence';
import { pacaConfig } from '../config/paca.config';
import { friendlyDbAuthMessage } from './db-error-message';
import { pruneCloneArtifacts } from './clone-artifacts';

export { friendlyDbAuthMessage as friendlyAuthMessage };

const execFileAsync = promisify(execFile);

/** Credenciais Postgres informadas por chamada (nunca persistidas). */
export interface PgCloneCreds {
  host: string;
  port?: number;
  user: string;
  password: string;
}

export interface PgCloneOptions {
  sourceDb: string;
  destDb: string;
  creds: PgCloneCreds;
  /** Pasta de staging do .dump (default: `<PACA_DATA_DIR>/pgclone-staging`). */
  stagingDir?: string;
  /** Dumps a manter na staging (default: 3; inválido vira 3). */
  stagingKeep?: number;
  /** Responsável registrado na auditoria (default: "web-ui"). */
  actor?: string;
  progress?: PgCloneProgressFn;
}

export interface PgCloneResult {
  ok: boolean;
  error?: string;
  log?: string;
  stamp?: string;
  dumpPath?: string;
}

export type PgCloneProgressFn = (message: string) => void | Promise<void>;

/** Invocação de um binário cliente Postgres (pg_dump/pg_restore/psql). */
export interface PgCloneRunResult {
  stdout: string;
  stderr: string;
}

export interface PgCloneRunOptions {
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

export type PgCloneRunner = (
  bin: string,
  args: string[],
  opts?: PgCloneRunOptions,
) => Promise<PgCloneRunResult>;

/** Timeout curto: checagem de ferramenta (--version responde rápido). */
export const PG_CLONE_TOOL_CHECK_TIMEOUT_MS = 30_000;
/** Timeout por comando (longo: DUMP/RESTORE de bases grandes levam horas). */
export const PG_CLONE_COMMAND_TIMEOUT_MS = 6 * 60 * 60 * 1000;

export const PG_CLONE_LOG_DIR = 'pgclone-logs';
export const PG_CLONE_DEFAULT_STAGING_DIR = 'pgclone-staging';
export const PG_CLONE_DEFAULT_PORT = 5432;

/**
 * Erro amigável quando os binários cliente Postgres não estão no servidor
 * (nem embarcados, nem no PATH). O PACA embarca o client oficial no
 * instalador (`app/bin/pgsql`) e nunca tenta baixar/instalar nada por conta
 * própria — apenas detecta e orienta.
 */
export const PG_CLIENT_TOOLS_MISSING_ERROR =
  'ferramentas cliente Postgres não encontradas no servidor ' +
  '(nem os binários embarcados em app\\bin\\pgsql, nem pg_dump/pg_restore/psql no PATH do serviço): ' +
  'reinstale o PACA ou ajuste o PATH do serviço para incluí-los, e tente novamente. ' +
  'O PACA não baixa nem instala esses binários.';

/** Ferramentas cliente Postgres usadas pelo PACA (embarcadas no instalador). */
export type PgClientTool = 'psql' | 'pg_dump' | 'pg_restore';

/** Majors Postgres homologados no PACA (embarcados no instalador). */
export const SUPPORTED_PG_MAJORS = [15, 16, 17] as const;
export type SupportedPgMajor = (typeof SUPPORTED_PG_MAJORS)[number];

/**
 * Erro amigável (PT-BR) quando o major do servidor não é homologado.
 * Formato exigido: "Versão do servidor PostgreSQL (X) não homologada
 * no PACA (suportados: 15, 16, 17)."
 */
export function pgUnsupportedServerMajorError(serverMajor: number): string {
  return (
    `Versão do servidor PostgreSQL (${serverMajor}) não homologada no PACA ` +
    `(suportados: ${SUPPORTED_PG_MAJORS.join(', ')}).`
  );
}

/**
 * Caminho absoluto onde o binário embarcado deveria estar.
 * Sem major: legado (`app/bin/pgsql/<tool>.exe`) — puro, sem checar o
 * disco (para specs criarem/removerem o dummy como no spec do advpls
 * embarcado). Com major: versionado
 * (`app/bin/pgsql/<major>/<tool>.exe`).
 */
export function pgBinInstallPath(tool: PgClientTool, major?: number): string {
  const exe = process.platform === 'win32' ? `${tool}.exe` : tool;
  if (major !== undefined && major !== null) {
    return join(__dirname, '..', '..', 'bin', 'pgsql', String(major), exe);
  }
  return join(__dirname, '..', '..', 'bin', 'pgsql', exe);
}

/**
 * Caminho absoluto do binário embarcado — mesmo padrão do advpls
 * embarcado (`RpoDeployService`: a partir do `__dirname` em
 * `dist/protheus`, `join(__dirname, '..', '..', 'bin', ...)` sobe até
 * `app/`). Sem major: legado (`app/bin/pgsql/<tool>.exe`); com major:
 * versionado (`app/bin/pgsql/<major>/<tool>.exe`). Retorna null quando
 * o embarque não existe (ex.: dev sem os binários extraídos).
 */
export function pgBinEmbeddedPath(
  tool: PgClientTool,
  major?: number,
): string | null {
  const full = pgBinInstallPath(tool, major);
  return existsSync(full) ? full : null;
}

/**
 * Binário efetivo: o embarcado tem precedência (determinismo — é a versão
 * que o PACA testou e distribui) e o PATH do sistema é fallback. Nunca
 * tenta baixar/instalar nada. Com major: embarcado desse major; sem
 * major: legado, senão o embarcado versionado mais novo disponível,
 * senão o nome puro (PATH).
 */
export function resolvePgBin(tool: PgClientTool, major?: number): string {
  if (major !== undefined && major !== null) {
    return pgBinEmbeddedPath(tool, major) ?? tool;
  }
  return (
    pgBinEmbeddedPath(tool) ??
    pgBinEmbeddedPath(tool, 17) ??
    pgBinEmbeddedPath(tool, 16) ??
    pgBinEmbeddedPath(tool, 15) ??
    tool
  );
}

/**
 * Major de um binário cliente a partir da saída de `<tool> --version`
 * (ex.: `pg_restore (PostgreSQL) 17.11` -> 17). Função pura e testável —
 * retorna null quando a saída não tem número legível.
 */
export function parsePgToolMajorVersion(output: string): number | null {
  const text = String(output ?? '');
  const dotted = text.match(/(\d+)\.(\d+)/);
  if (dotted) {
    const major = Number(dotted[1]);
    return Number.isInteger(major) && major > 0 ? major : null;
  }
  const single = text.match(/(\d+)/);
  if (single) {
    const major = Number(single[1]);
    return Number.isInteger(major) && major > 0 ? major : null;
  }
  return null;
}

/**
 * Major do servidor a partir da saída de `SHOW server_version_num`
 * (ex.: `170011` -> 17, `160003` -> 16, `90601` -> 9).
 * Aceita saída bruta do psql com cabeçalho/rodapé:
 *   server_version_num
 *   --------------------
 *   160015
 *   (1 row)
 * Função pura e testável — retorna null quando não encontra número válido.
 */
export function parsePgServerMajorVersion(
  versionNumOutput: string,
): number | null {
  const text = String(versionNumOutput ?? '');
  // Extrai o primeiro número inteiro positivo da saída (ignora cabeçalho/rodapé)
  const match = text.match(/\b(\d+)\b/);
  if (!match) return null;
  const num = Number(match[1]);
  if (!Number.isInteger(num) || num <= 0) return null;
  const major = Math.floor(num / 10000);
  return major > 0 ? major : null;
}

/**
 * Caminho da instalação oficial do PostgreSQL para um major específico
 * (`C:\Program Files\PostgreSQL\<major>\bin\<tool>.exe` no Windows).
 * Puro (sem checar o disco) — a existência é verificada na resolução.
 */
export function pgServerVersionedPath(
  tool: PgClientTool,
  major: number,
): string {
  if (process.platform === 'win32') {
    return `C:\\Program Files\\PostgreSQL\\${major}\\bin\\${tool}.exe`;
  }
  return `/usr/lib/postgresql/${major}/bin/${tool}`;
}

/**
 * Erro amigável (PT-BR) para mismatch inevitável entre o binário cliente
 * disponível e o major do servidor. Cita os dois majors e orienta a
 * instalar as client tools do major correspondente no servidor — nunca
 * baixa/instala nada por conta própria.
 */
export function pgMajorMismatchError(
  tool: PgClientTool,
  clientMajor: number | null,
  serverMajor: number,
): string {
  const clientLabel =
    clientMajor === null ? 'desconhecida' : String(clientMajor);
  return (
    `Binários cliente Postgres incompatíveis com o servidor ` +
    `(${tool}: cliente ${clientLabel} x servidor ${serverMajor}): ` +
    `o pg_restore 17 contra servidor 16, por exemplo, emite comandos que o servidor não conhece ` +
    `(como SET transaction_timeout) e falha mesmo com os dados restaurados. ` +
    `Instale as client tools do PostgreSQL ${serverMajor} neste servidor ` +
    `(pasta C:\\Program Files\\PostgreSQL\\${serverMajor}\\bin ou no PATH do serviço) ` +
    `e tente novamente. O PACA não baixa nem instala esses binários.`
  );
}

/** Execução real via `execFile` (senha só via env `PGPASSWORD`). */
async function defaultRunner(
  bin: string,
  args: string[],
  opts?: PgCloneRunOptions,
): Promise<PgCloneRunResult> {
  const { stdout, stderr } = await execFileAsync(bin, args, {
    env: opts?.env ?? process.env,
    timeout: opts?.timeoutMs ?? PG_CLONE_COMMAND_TIMEOUT_MS,
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  return { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') };
}

/** `"nome"` com `"` duplicada — protege identificadores (nomes de banco). */
export function escapePgIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/** `'texto'` com `'` duplicada — protege literais SQL. */
export function escapePgLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** Args do `pg_dump -Fc` (formato custom) do banco de origem. */
export function buildPgDumpArgs(
  creds: Required<PgCloneCreds>,
  sourceDb: string,
  dumpPath: string,
): string[] {
  return [
    '-h',
    creds.host,
    '-p',
    String(creds.port),
    '-U',
    creds.user,
    '-d',
    sourceDb,
    '-Fc',
    '-f',
    dumpPath,
  ];
}

/** Args do `pg_restore` do dump para o banco de destino. */
export function buildPgRestoreArgs(
  creds: Required<PgCloneCreds>,
  destDb: string,
  dumpPath: string,
): string[] {
  return [
    '-h',
    creds.host,
    '-p',
    String(creds.port),
    '-U',
    creds.user,
    '-d',
    destDb,
    dumpPath,
  ];
}

/**
 * Args do `psql` para listar bancos (`pg_database`, sem templates).
 * Conecta no banco de origem (mesmo servidor) — sem banco de manutenção
 * separado, sem fallback para `postgres`/`template1`.
 */
export function buildListDatabasesArgs(
  creds: Required<PgCloneCreds>,
  sourceDb: string,
): string[] {
  return [
    '-h',
    creds.host,
    '-p',
    String(creds.port),
    '-U',
    creds.user,
    '-d',
    sourceDb,
    '-tAc',
    'SELECT datname FROM pg_database WHERE datistemplate = false ORDER BY datname',
  ];
}

/**
 * Args do `psql` para executar um SQL de manutenção (DROP/CREATE/etc).
 * Conecta no banco de origem (mesmo servidor) — sem banco de manutenção
 * separado, sem fallback para `postgres`/`template1`.
 */
export function buildPsqlExecArgs(
  creds: Required<PgCloneCreds>,
  sql: string,
  sourceDb: string,
): string[] {
  return [
    '-h',
    creds.host,
    '-p',
    String(creds.port),
    '-U',
    creds.user,
    '-d',
    sourceDb,
    '-v',
    'ON_ERROR_STOP=1',
    '-c',
    sql,
  ];
}

function stampNow(): string {
  return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
}

function sanitizeId(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80) || 'default';
}

function requireDbName(raw: unknown, label: string): string {
  const name = String(raw ?? '').trim();
  if (!name) throw new Error(`Informe "${label}" (nome do banco).`);
  if (name.length > 63)
    throw new Error(`"${label}" excede 63 caracteres (limite do Postgres).`);
  if (!/^[a-zA-Z0-9_$-]+$/.test(name)) {
    throw new Error(
      `"${label}" usa caracteres não suportados (use letras, números, _ ou $).`,
    );
  }
  return name;
}

function requireCreds(raw: unknown): Required<PgCloneCreds> {
  const c = (raw ?? {}) as Partial<PgCloneCreds>;
  const host = String(c.host ?? '').trim();
  const user = String(c.user ?? '').trim();
  const password = String(c.password ?? '');
  if (!host) throw new Error('Informe "host" do Postgres.');
  if (!user) throw new Error('Informe "user" do Postgres.');
  if (!password) throw new Error('Informe "password" do Postgres.');
  const rawPort: unknown = c.port;
  const port =
    rawPort === undefined || rawPort === null || rawPort === ''
      ? PG_CLONE_DEFAULT_PORT
      : Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Porta inválida (1-65535).');
  }
  return { host, port, user, password };
}

@Injectable()
export class PgCloneService implements OnModuleInit {
  private readonly logger = new Logger(PgCloneService.name);
  private readonly busy = new Set<string>();
  private readonly lastResult = new Map<
    string,
    { result: PgCloneResult; at: string; stamp: string | null }
  >();

  /**
   * Ponto de injeção/mock: a implementação default executa os binários
   * cliente reais via `execFile`; specs substituem por um fake (sem banco,
   * sem `jest.mock` de `node:child_process`).
   */
  runner: PgCloneRunner = defaultRunner;

  /**
   * Costuras para specs (resolução version-aware): existência de binários
   * versionados no disco e caminho versionado por major. Defaults usam o
   * disco real e a instalação oficial; specs sobrescrevem com fakes sem
   * tocar em `C:\Program Files`.
   */
  fileExists: (path: string) => boolean = (p) => existsSync(p);
  versionedBinPath: (tool: PgClientTool, major: number) => string =
    pgServerVersionedPath;

  constructor(private readonly audit: AuditLogService) {}

  /**
   * Boot: testa `--version` nos pg_dump embarcados (log) para provar que o
   * embarque viajou no instalador (um por major homologado + legado).
   * Nunca falha o boot — sem embarcado, cai no PATH do sistema; o erro
   * amigável só aparece se ambos faltarem (em `ensureClientTools`, na
   * hora de usar).
   */
  async onModuleInit(): Promise<void> {
    const candidates: string[] = [];
    for (const major of SUPPORTED_PG_MAJORS) {
      const embedded = pgBinEmbeddedPath('pg_dump', major);
      if (embedded) candidates.push(embedded);
    }
    const legacy = pgBinEmbeddedPath('pg_dump');
    if (legacy && !candidates.includes(legacy)) candidates.push(legacy);
    if (candidates.length === 0) {
      this.logger.log(
        'Postgres embarcado ausente em app/bin/pgsql — usando o PATH do sistema (fallback).',
      );
      return;
    }
    for (const embedded of candidates) {
      try {
        const { stdout } = await this.runner(embedded, ['--version'], {
          timeoutMs: PG_CLONE_TOOL_CHECK_TIMEOUT_MS,
        });
        this.logger.log(
          `Postgres embarcado OK: ${stdout.trim()} (${embedded}).`,
        );
      } catch (err) {
        this.logger.warn(
          `Postgres embarcado falhou (${embedded}): ${safeMessage(err, null)} — usando o PATH do sistema (fallback).`,
        );
      }
    }
  }

  isAnyBusy(): boolean {
    return this.busy.size > 0;
  }

  getBusyEnvironments(): string[] {
    return [...this.busy];
  }

  getCloneStatus(destDb: string): {
    busy: boolean;
    anyBusy: boolean;
    busyEnvironments: string[];
  } {
    return {
      busy: this.busy.has((destDb ?? '').trim()),
      anyBusy: this.busy.size > 0,
      busyEnvironments: [...this.busy],
    };
  }

  getLastResult(destDb: string): {
    result: PgCloneResult;
    at: string;
    stamp: string | null;
  } | null {
    return this.lastResult.get((destDb ?? '').trim()) ?? null;
  }

  private cloneLogDir(destDb: string): string {
    return join(pacaConfig.dataDir, PG_CLONE_LOG_DIR, sanitizeId(destDb));
  }

  async cloneLog(
    destDb: string,
  ): Promise<{ ok: boolean; log: string; stamp: string | null }> {
    const dir = this.cloneLogDir(destDb);
    let files: string[];
    try {
      files = (await readdir(dir))
        .filter((f) => f.endsWith('.log'))
        .sort()
        .reverse();
    } catch {
      return { ok: true, log: '', stamp: null };
    }
    if (files.length === 0) {
      return { ok: true, log: '', stamp: null };
    }
    const file = files[0];
    try {
      const content = await readFile(join(dir, file), { encoding: 'utf-8' });
      return { ok: true, log: content, stamp: file.replace(/\.log$/, '') };
    } catch {
      return { ok: true, log: '', stamp: null };
    }
  }

  /**
   * Verifica se os binários cliente existem (`<bin> --version`), preferindo
   * o embarcado (`app/bin/pgsql`) com fallback para o PATH do sistema.
   * Ausência nos dois vira o erro amigável — nunca tenta baixar/instalar.
   */
  async ensureClientTools(
    bins: PgClientTool[] = ['pg_dump', 'pg_restore'],
  ): Promise<void> {
    for (const bin of bins) {
      const resolved = resolvePgBin(bin);
      try {
        await this.runner(resolved, ['--version'], {
          timeoutMs: PG_CLONE_TOOL_CHECK_TIMEOUT_MS,
        });
      } catch (err) {
        if (isMissingBinary(err))
          throw new Error(PG_CLIENT_TOOLS_MISSING_ERROR);
        throw new Error(
          `Falha ao verificar "${bin}": ${safeMessage(err, null)}`,
        );
      }
    }
  }

  /**
   * Lista os bancos do servidor (`pg_database`, sem templates).
   * Com origem informada, conecta nela (mesmo servidor). Sem origem
   * (vazio/undefined), tenta automaticamente `postgres` e depois
   * `template1` (`psql -d postgres/template1`); se ambos falharem, lança
   * erro amigável pedindo o nome de um banco existente.
   */
  async listDatabases(
    rawCreds: unknown,
    sourceDbRaw?: unknown,
  ): Promise<string[]> {
    const creds = requireCreds(rawCreds);
    const trimmed = String(sourceDbRaw ?? '').trim();
    if (trimmed) {
      const sourceDb = requireDbName(trimmed, 'sourceDb');
      try {
        return await this.listDatabasesOnDb(creds, sourceDb);
      } catch (err) {
        if (isFriendlyPgError(err)) throw err;
        // Mensagem de erro nunca carrega a senha.
        throw new Error(
          `Falha ao listar bancos: ${safeMessage(err, creds.password)}`,
        );
      }
    }
    const candidates = ['postgres', 'template1'];
    let lastErr: unknown = null;
    for (const candidate of candidates) {
      try {
        return await this.listDatabasesOnDb(creds, candidate);
      } catch (err) {
        if (isFriendlyPgError(err)) throw err;
        lastErr = err;
      }
    }
    const detail = lastErr ? `: ${safeMessage(lastErr, creds.password)}` : '';
    throw new Error(
      'Não foi possível listar os bancos com "postgres" nem "template1" — ' +
        'informe o nome de um banco existente em "Banco de origem" para listar' +
        detail,
    );
  }

  /** Listagem numa base específica (detecção de major + `psql -tAc`). */
  private async listDatabasesOnDb(
    creds: Required<PgCloneCreds>,
    sourceDb: string,
  ): Promise<string[]> {
    // O psql de listagem usa o mesmo major do servidor (seleção
    // versão-consciente, como dump/restore/manutenção).
    const serverMajor = await this.getServerMajorVersion(creds, sourceDb);
    const bins = await this.ensureCompatibleBins(serverMajor, ['psql']);
    const bin = bins.get('psql') ?? resolvePgBin('psql');
    const { stdout } = await this.runPsqlBin(
      bin,
      creds,
      buildListDatabasesArgs(creds, sourceDb),
    );
    return stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  }

  /**
   * Clona um banco no mesmo servidor via `pg_dump -Fc` + `pg_restore`.
   * Destino existente prossegue (DROP + CREATE + RESTORE o sobrescreve) —
   * a confirmação destrutiva cabe ao frontend, não a este serviço.
   */
  async clone(opts: PgCloneOptions): Promise<PgCloneResult> {
    let sourceDb = '';
    let destDb = '';
    let creds: Required<PgCloneCreds>;
    try {
      sourceDb = requireDbName(opts.sourceDb, 'sourceDb');
      destDb = requireDbName(opts.destDb, 'destDb');
      creds = requireCreds(opts.creds);
    } catch (err) {
      return { ok: false, error: safeMessage(err, null) };
    }
    if (sourceDb.toLowerCase() === destDb.toLowerCase()) {
      return {
        ok: false,
        error:
          'Banco de origem e destino não podem ser iguais — informe um destino diferente.',
      };
    }
    if (this.busy.size > 0) {
      return {
        ok: false,
        error: `Já existe um clone em andamento (${[...this.busy].join(', ')}). Aguarde a conclusão antes de tentar novamente.`,
      };
    }
    this.busy.add(destDb);
    try {
      return await this.cloneLocked({ sourceDb, destDb, creds, opts });
    } finally {
      this.busy.delete(destDb);
    }
  }

  // Poda da staging após sucesso: mantém os N dumps mais recentes.
  // Best-effort: nunca falha o clone.
  private async pruneStagingAfterSuccess(
    stagingDir: string,
    keep: unknown,
    progress: (message: string) => void | Promise<void>,
  ): Promise<void> {
    try {
      const pruned = await pruneCloneArtifacts(stagingDir, keep);
      if (pruned.removed.length > 0) {
        await progress(
          `Descartados ${pruned.removed.length} dump(s) antigo(s) (mantidos os ${pruned.keep} mais recentes).`,
        );
      }
    } catch {
      /* poda é best-effort, nunca falha o clone */
    }
  }

  private async cloneLocked(args: {
    sourceDb: string;
    destDb: string;
    creds: Required<PgCloneCreds>;
    opts: PgCloneOptions;
  }): Promise<PgCloneResult> {
    const { sourceDb, destDb, creds, opts } = args;
    const actor = opts.actor?.trim() || 'web-ui';
    const stamp = stampNow();
    const stagingDir = (
      opts.stagingDir?.trim() ||
      join(pacaConfig.dataDir, PG_CLONE_DEFAULT_STAGING_DIR)
    ).trim();
    const dumpPath = join(stagingDir, `${sanitizeId(sourceDb)}_${stamp}.dump`);
    const logDir = this.cloneLogDir(destDb);
    await mkdir(stagingDir, { recursive: true });
    await mkdir(logDir, { recursive: true });
    const logPath = join(logDir, `${stamp}.log`);
    const tail: string[] = [];
    // A senha nunca entra no log em arquivo (redação defensiva).
    const redact = (text: string): string =>
      creds.password ? text.split(creds.password).join('***') : text;
    const progress: PgCloneProgressFn = async (message: string) => {
      const line = `[${new Date().toISOString().slice(11, 19)}] ${redact(message)}`;
      tail.push(line);
      try {
        await appendFile(logPath, `${line}\n`, { encoding: 'utf-8' });
      } catch {
        /* log em arquivo é best-effort */
      }
      if (opts.progress) await opts.progress(message);
    };

    // Detalhe de auditoria/log nunca inclui a senha.
    const safeCreds = {
      host: creds.host,
      port: creds.port,
      user: creds.user,
    };
    const finish = (result: PgCloneResult): PgCloneResult => {
      const full = { ...result, stamp, log: tail.join('\n') };
      this.lastResult.set(destDb, {
        result: full,
        at: new Date().toISOString(),
        stamp,
      });
      this.audit.record({
        actor,
        action: 'Réplica PostgreSQL',
        target: `${sourceDb} -> ${destDb}`,
        result: full.ok ? 'success' : 'failure',
        detail: {
          ...safeCreds,
          sourceDb,
          destDb,
          stagingDir,
          dumpPath,
          error: full.error,
        },
      });
      return full;
    };

    try {
      await progress(
        `Etapa 1/6: verificando ferramentas cliente Postgres (pg_dump/pg_restore) no servidor.`,
      );
      // Seleção versão-consciente: o major do embarcado (17) nem sempre é
      // o do servidor (ex.: 16) — e o pg_restore 17 contra servidor 16
      // falha com `SET transaction_timeout = 0` (GUC do PG17) mesmo
      // restaurando os dados. Detecta o major do servidor e resolve cada
      // ferramenta para um binário compatível (nunca baixa/instala nada).
      const serverMajor = await this.getServerMajorVersion(creds, sourceDb);
      const bins = await this.ensureCompatibleBins(serverMajor, [
        'pg_dump',
        'pg_restore',
        'psql',
      ]);
      const pgDumpBin = bins.get('pg_dump') ?? resolvePgBin('pg_dump');
      const pgRestoreBin = bins.get('pg_restore') ?? resolvePgBin('pg_restore');
      const psqlBin = bins.get('psql') ?? resolvePgBin('psql');
      await progress(
        `Ferramentas cliente Postgres ${serverMajor} localizadas (compatíveis com o servidor).`,
      );

      await progress(
        `Etapa 2/6: DUMP do banco ${sourceDb} (pg_dump -Fc) em ${creds.host}:${creds.port} como ${creds.user}.`,
      );
      try {
        await this.runPgBin(
          pgDumpBin,
          creds,
          buildPgDumpArgs(creds, sourceDb, dumpPath),
        );
      } catch (err) {
        return finish({
          ok: false,
          error: `Falha no pg_dump de ${sourceDb}: ${safeMessage(err, creds.password)}`,
          dumpPath,
        });
      }

      await progress(
        `Etapa 3/6: desconectando sessões ativas do destino ${destDb} (pg_terminate_backend).`,
      );
      try {
        await this.runPsqlBin(
          psqlBin,
          creds,
          buildPsqlExecArgs(
            creds,
            `SELECT pg_terminate_backend(pid) FROM pg_stat_activity ` +
              `WHERE datname = ${escapePgLiteral(destDb)} AND pid <> pg_backend_pid()`,
            sourceDb,
          ),
        );
      } catch (err) {
        // Destino pode ainda não existir: segue para criá-lo.
        await progress(
          `Destino sem sessões para encerrar (provável banco novo): ${safeMessage(err, creds.password)} — prosseguindo.`,
        );
      }

      await progress(
        `Etapa 4/6: recriando o destino ${destDb} (DROP + CREATE).`,
      );
      try {
        await this.runPsqlBin(
          psqlBin,
          creds,
          buildPsqlExecArgs(
            creds,
            `DROP DATABASE IF EXISTS ${escapePgIdent(destDb)}`,
            sourceDb,
          ),
        );
        await this.runPsqlBin(
          psqlBin,
          creds,
          buildPsqlExecArgs(
            creds,
            `CREATE DATABASE ${escapePgIdent(destDb)} TEMPLATE template0`,
            sourceDb,
          ),
        );
      } catch (err) {
        return finish({
          ok: false,
          error: `Falha ao recriar ${destDb} (DROP/CREATE): ${safeMessage(err, creds.password)}`,
          dumpPath,
        });
      }

      await progress(`Etapa 5/6: RESTORE em ${destDb} (pg_restore).`);
      try {
        await this.runPgBin(
          pgRestoreBin,
          creds,
          buildPgRestoreArgs(creds, destDb, dumpPath),
        );
      } catch (err) {
        return finish({
          ok: false,
          error: `Falha no pg_restore em ${destDb}: ${safeMessage(err, creds.password)}`,
          dumpPath,
        });
      }

      await progress('Etapa 6/6: clone concluído.');
      await this.pruneStagingAfterSuccess(
        stagingDir,
        opts.stagingKeep,
        progress,
      );
      return finish({ ok: true, dumpPath });
    } catch (err) {
      const message = safeMessage(err, creds.password);
      this.logger.error(`Clone pg ${sourceDb} -> ${destDb} falhou: ${message}`);
      await progress(`Falha: ${message}`);
      return finish({ ok: false, error: message, dumpPath });
    }
  }

  /**
   * Major do servidor Postgres via `psql SHOW server_version_num`
   * (funciona em qualquer versão; a senha vai só via env `PGPASSWORD`,
   * nunca em args/log/auditoria). Conecta no banco de origem (mesmo
   * servidor) — sem banco de manutenção separado, sem fallback para
   * `postgres`/`template1`. Usa o psql baseline (embarcado ou PATH)
   * porque a consulta é trivial e tolera mismatch de versão — a seleção
   * versão-consciente das ferramentas vem depois, com esse major.
   */
  async getServerMajorVersion(
    creds: Required<PgCloneCreds>,
    sourceDb: string,
  ): Promise<number> {
    try {
      const { stdout } = await this.runPsql(
        creds,
        buildPsqlExecArgs(creds, 'SHOW server_version_num', sourceDb),
        PG_CLONE_TOOL_CHECK_TIMEOUT_MS,
      );
      const major = parsePgServerMajorVersion(stdout);
      if (major === null) {
        throw new Error(
          `resposta inesperada do servidor (${
            String(stdout ?? '')
              .trim()
              .slice(0, 80) || 'vazia'
          }).`,
        );
      }
      return major;
    } catch (err) {
      if (isFriendlyPgError(err)) throw err;
      if (isMissingBinary(err)) throw new Error(PG_CLIENT_TOOLS_MISSING_ERROR);
      throw new Error(
        `Falha ao detectar a versão do servidor Postgres: ${safeMessage(err, creds.password)}`,
      );
    }
  }

  /** Major de um binário cliente via `<bin> --version` (null se ilegível). */
  async getToolMajor(bin: string): Promise<number | null> {
    const { stdout } = await this.runner(bin, ['--version'], {
      timeoutMs: PG_CLONE_TOOL_CHECK_TIMEOUT_MS,
    });
    return parsePgToolMajorVersion(stdout);
  }

  /**
   * Binário compatível com o major do servidor para uma ferramenta
   * (`psql`/`pg_dump`/`pg_restore`): se o major não é homologado
   * ({15, 16, 17}), lança o erro amigável de versão não homologada. Se o
   * embarcado desse major existe (`app/bin/pgsql/<major>/<tool>.exe`),
   * usa ele com determinismo total (sem nem sondar alternativas). Senão
   * procura o binário do major do servidor na instalação oficial
   * (`C:\Program Files\PostgreSQL\<major>\bin`) e no PATH, usando o
   * primeiro cujo `--version` tenha o major igual. Sem alternativa
   * compatível, segue com o embarcado (fallback) — quem chama
   * (`ensureCompatibleBins`) transforma o mismatch inevitável no erro
   * amigável. Nunca baixa/instala nada.
   */
  async resolveCompatiblePgBin(
    tool: PgClientTool,
    serverMajor: number,
  ): Promise<string> {
    if (
      !Number.isInteger(serverMajor) ||
      !(SUPPORTED_PG_MAJORS as readonly number[]).includes(serverMajor)
    ) {
      throw new Error(pgUnsupportedServerMajorError(serverMajor));
    }
    const embeddedVersioned = pgBinEmbeddedPath(tool, serverMajor);
    if (embeddedVersioned) return embeddedVersioned;
    // Compat legada (instalador antigo com layout plano
    // `app/bin/pgsql/<tool>.exe`): usa se o major coincidir.
    const legacyEmbedded = pgBinEmbeddedPath(tool);
    if (legacyEmbedded) {
      try {
        if ((await this.getToolMajor(legacyEmbedded)) === serverMajor) {
          return legacyEmbedded;
        }
      } catch {
        /* legado ilegível: tenta as alternativas */
      }
    }
    const versioned = this.versionedBinPath(tool, serverMajor);
    if (versioned !== embeddedVersioned && this.fileExists(versioned)) {
      try {
        if ((await this.getToolMajor(versioned)) === serverMajor)
          return versioned;
      } catch {
        /* segue para o PATH */
      }
    }
    try {
      if ((await this.getToolMajor(tool)) === serverMajor) return tool;
    } catch {
      /* PATH sem a ferramenta: cai no fallback abaixo */
    }
    return embeddedVersioned ?? legacyEmbedded ?? tool;
  }

  /**
   * Resolve e valida os binários compatíveis com o major do servidor.
   * Binário ausente vira o erro amigável de ferramentas ausentes; major
   * diferente do servidor (sem alternativa compatível) vira o erro
   * amigável de mismatch (cita os majors, orienta a instalar as client
   * tools do major correspondente, sem baixar nada).
   */
  async ensureCompatibleBins(
    serverMajor: number,
    bins: PgClientTool[],
  ): Promise<Map<PgClientTool, string>> {
    const resolved = new Map<PgClientTool, string>();
    for (const tool of bins) {
      const bin = await this.resolveCompatiblePgBin(tool, serverMajor);
      let major: number | null;
      try {
        major = await this.getToolMajor(bin);
      } catch (err) {
        if (isMissingBinary(err))
          throw new Error(PG_CLIENT_TOOLS_MISSING_ERROR);
        throw new Error(
          `Falha ao verificar "${tool}": ${safeMessage(err, null)}`,
        );
      }
      if (major === null) {
        throw new Error(
          `Falha ao verificar "${tool}": versão ilegível (${bin}).`,
        );
      }
      if (major !== serverMajor) {
        throw new Error(pgMajorMismatchError(tool, major, serverMajor));
      }
      resolved.set(tool, bin);
    }
    return resolved;
  }

  /** Roda `psql` (baseline: embarcado ou PATH) com a senha via env `PGPASSWORD`. */
  private runPsql(
    creds: Required<PgCloneCreds>,
    args: string[],
    timeoutMs = PG_CLONE_COMMAND_TIMEOUT_MS,
  ): Promise<PgCloneRunResult> {
    return this.runPsqlBin(resolvePgBin('psql'), creds, args, timeoutMs);
  }

  /** Roda `psql` num binário explícito, com a senha via env `PGPASSWORD` (nunca em args). */
  private runPsqlBin(
    bin: string,
    creds: Required<PgCloneCreds>,
    args: string[],
    timeoutMs = PG_CLONE_COMMAND_TIMEOUT_MS,
  ): Promise<PgCloneRunResult> {
    return this.runner(bin, args, {
      // Saída sempre em UTF-8 (psql do Windows fala CP1252 e gerava mojibake
      // como "autentica��o" nas mensagens de erro).
      env: {
        ...process.env,
        PGPASSWORD: creds.password,
        PGCLIENTENCODING: 'UTF8',
      },
      timeoutMs,
    });
  }

  /** Roda `pg_dump`/`pg_restore` num binário explícito, com a senha via env `PGPASSWORD`. */
  private runPgBin(
    bin: string,
    creds: Required<PgCloneCreds>,
    args: string[],
  ): Promise<PgCloneRunResult> {
    return this.runner(bin, args, {
      env: {
        ...process.env,
        PGPASSWORD: creds.password,
        PGCLIENTENCODING: 'UTF8',
      },
      timeoutMs: PG_CLONE_COMMAND_TIMEOUT_MS,
    });
  }
}

/** `ENOENT`/spawn desconhecido = binário ausente no servidor. */
function isMissingBinary(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  if (code === 'ENOENT' || code === 127) return true;
  const message = String(
    (err as { message?: unknown } | null)?.message ?? err ?? '',
  );
  return /ENOENT|not recognized|not found|não é reconhecido/i.test(message);
}

/**
 * Erros já amigáveis e sem senha (ausência de ferramentas, mismatch de
 * major, falha de detecção/verificação): repassa sem embrulhar de novo.
 */
function isFriendlyPgError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    err.message === PG_CLIENT_TOOLS_MISSING_ERROR ||
    err.message.startsWith(
      'Binários cliente Postgres incompatíveis com o servidor',
    ) ||
    err.message.startsWith('Versão do servidor PostgreSQL (') ||
    err.message.startsWith('Falha ao detectar a versão do servidor Postgres') ||
    err.message.startsWith('Falha ao verificar "')
  );
}

/** Mensagem segura: nunca carrega a senha (redação defensiva). */
function safeMessage(err: unknown, password: string | null): string {
  const raw =
    err instanceof Error
      ? err.message || String(err)
      : String(err ?? 'erro desconhecido');
  const friendly = friendlyDbAuthMessage(raw);
  if (friendly) return friendly;
  if (!password) return raw;
  return raw.split(password).join('***');
}
