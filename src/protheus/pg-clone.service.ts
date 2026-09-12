import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { AuditLogService } from '../persistence';
import { pacaConfig } from '../config/paca.config';

const execFileAsync = promisify(execFile);

/** Credenciais Postgres informadas por chamada (nunca persistidas). */
export interface PgCloneCreds {
  host: string;
  port?: number;
  user: string;
  password: string;
  /** Banco de manutenção para conectar/listar (default: `postgres`). */
  maintenanceDb?: string;
}

export interface PgCloneOptions {
  sourceDb: string;
  destDb: string;
  creds: PgCloneCreds;
  /** Pasta de staging do .dump (default: `<PACA_DATA_DIR>/pgclone-staging`). */
  stagingDir?: string;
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
export const PG_CLONE_DEFAULT_MAINTENANCE_DB = 'postgres';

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

/**
 * Caminho absoluto onde o binário embarcado deveria estar
 * (`app/bin/pgsql/<tool>.exe`) — puro, sem checar o disco (para specs
 * criarem/removerem o dummy como no spec do advpls embarcado).
 */
export function pgBinInstallPath(tool: PgClientTool): string {
  const exe = process.platform === 'win32' ? `${tool}.exe` : tool;
  return join(__dirname, '..', '..', 'bin', 'pgsql', exe);
}

/**
 * Caminho absoluto do binário embarcado (`app/bin/pgsql/<tool>.exe`) —
 * mesmo padrão do advpls embarcado (`RpoDeployService`: a partir do
 * `__dirname` em `dist/protheus`, `join(__dirname, '..', '..', 'bin', ...)`
 * sobe até `app/`). Retorna null quando o embarque não existe (ex.: dev sem
 * os binários extraídos).
 */
export function pgBinEmbeddedPath(tool: PgClientTool): string | null {
  const full = pgBinInstallPath(tool);
  return existsSync(full) ? full : null;
}

/**
 * Binário efetivo: o embarcado tem precedência (determinismo — é a versão
 * que o PACA testou e distribui) e o PATH do sistema é fallback. Nunca
 * tenta baixar/instalar nada.
 */
export function resolvePgBin(tool: PgClientTool): string {
  return pgBinEmbeddedPath(tool) ?? tool;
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

/** Args do `psql` para listar bancos (`pg_database`, sem templates). */
export function buildListDatabasesArgs(creds: Required<PgCloneCreds>): string[] {
  return [
    '-h',
    creds.host,
    '-p',
    String(creds.port),
    '-U',
    creds.user,
    '-d',
    creds.maintenanceDb,
    '-tAc',
    'SELECT datname FROM pg_database WHERE datistemplate = false ORDER BY datname',
  ];
}

/** Args do `psql` para executar um SQL de manutenção (DROP/CREATE/etc). */
export function buildPsqlExecArgs(
  creds: Required<PgCloneCreds>,
  sql: string,
): string[] {
  return [
    '-h',
    creds.host,
    '-p',
    String(creds.port),
    '-U',
    creds.user,
    '-d',
    creds.maintenanceDb,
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
  const maintenanceDb = String(
    c.maintenanceDb ?? PG_CLONE_DEFAULT_MAINTENANCE_DB,
  ).trim();
  if (!host) throw new Error('Informe "host" do Postgres.');
  if (!user) throw new Error('Informe "user" do Postgres.');
  if (!password) throw new Error('Informe "password" do Postgres.');
  if (!maintenanceDb) throw new Error('Informe "maintenanceDb" do Postgres.');
  const rawPort: unknown = c.port;
  const port =
    rawPort === undefined || rawPort === null || rawPort === ''
      ? PG_CLONE_DEFAULT_PORT
      : Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Porta inválida (1-65535).');
  }
  return { host, port, user, password, maintenanceDb };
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

  constructor(private readonly audit: AuditLogService) {}

  /**
   * Boot: testa `--version` no pg_dump embarcado (log) para provar que o
   * embarque viajou no instalador. Nunca falha o boot — sem embarcado, cai
   * no PATH do sistema; o erro amigável só aparece se ambos faltarem
   * (em `ensureClientTools`, na hora de usar).
   */
  async onModuleInit(): Promise<void> {
    const embedded = pgBinEmbeddedPath('pg_dump');
    if (!embedded) {
      this.logger.log(
        'Postgres embarcado ausente em app/bin/pgsql — usando o PATH do sistema (fallback).',
      );
      return;
    }
    try {
      const { stdout } = await this.runner(embedded, ['--version'], {
        timeoutMs: PG_CLONE_TOOL_CHECK_TIMEOUT_MS,
      });
      this.logger.log(`Postgres embarcado OK: ${stdout.trim()} (${embedded}).`);
    } catch (err) {
      this.logger.warn(
        `Postgres embarcado falhou (${embedded}): ${safeMessage(err, null)} — usando o PATH do sistema (fallback).`,
      );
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
        if (isMissingBinary(err)) throw new Error(PG_CLIENT_TOOLS_MISSING_ERROR);
        throw new Error(
          `Falha ao verificar "${bin}": ${safeMessage(err, null)}`,
        );
      }
    }
  }

  /** Lista os bancos do servidor (`pg_database`, sem templates). */
  async listDatabases(rawCreds: unknown): Promise<string[]> {
    const creds = requireCreds(rawCreds);
    await this.ensureClientTools(['psql']);
    try {
      const { stdout } = await this.runPsql(creds, buildListDatabasesArgs(creds));
      return stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    } catch (err) {
      if (err instanceof Error && err.message === PG_CLIENT_TOOLS_MISSING_ERROR) {
        throw err;
      }
      // Mensagem de erro nunca carrega a senha.
      throw new Error(`Falha ao listar bancos: ${safeMessage(err, creds.password)}`);
    }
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
        error: 'Origem e destino são o mesmo banco — informe um "destDb" diferente.',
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

  private async cloneLocked(args: {
    sourceDb: string;
    destDb: string;
    creds: Required<PgCloneCreds>;
    opts: PgCloneOptions;
  }): Promise<PgCloneResult> {
    const { sourceDb, destDb, creds, opts } = args;
    const actor = opts.actor?.trim() || 'web-ui';
    const stamp = stampNow();
    const stagingDir = (opts.stagingDir?.trim() ||
      join(pacaConfig.dataDir, PG_CLONE_DEFAULT_STAGING_DIR)).trim();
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
      maintenanceDb: creds.maintenanceDb,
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
        action: 'pgclone.clone',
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
      await this.ensureClientTools(['pg_dump', 'pg_restore']);

      await progress(
        `Etapa 2/6: DUMP do banco ${sourceDb} (pg_dump -Fc) em ${creds.host}:${creds.port} como ${creds.user}.`,
      );
      try {
        await this.runPg(creds, 'pg_dump', buildPgDumpArgs(creds, sourceDb, dumpPath));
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
        await this.runPsql(
          creds,
          buildPsqlExecArgs(
            creds,
            `SELECT pg_terminate_backend(pid) FROM pg_stat_activity ` +
              `WHERE datname = ${escapePgLiteral(destDb)} AND pid <> pg_backend_pid()`,
          ),
        );
      } catch (err) {
        // Destino pode ainda não existir: segue para criá-lo.
        await progress(
          `Destino sem sessões para encerrar (provável banco novo): ${safeMessage(err, creds.password)} — prosseguindo.`,
        );
      }

      await progress(`Etapa 4/6: recriando o destino ${destDb} (DROP + CREATE).`);
      try {
        await this.runPsql(
          creds,
          buildPsqlExecArgs(creds, `DROP DATABASE IF EXISTS ${escapePgIdent(destDb)}`),
        );
        await this.runPsql(
          creds,
          buildPsqlExecArgs(
            creds,
            `CREATE DATABASE ${escapePgIdent(destDb)} TEMPLATE template0`,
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
        await this.runPg(creds, 'pg_restore', buildPgRestoreArgs(creds, destDb, dumpPath));
      } catch (err) {
        return finish({
          ok: false,
          error: `Falha no pg_restore em ${destDb}: ${safeMessage(err, creds.password)}`,
          dumpPath,
        });
      }

      await progress('Etapa 6/6: clone concluído.');
      return finish({ ok: true, dumpPath });
    } catch (err) {
      const message = safeMessage(err, creds.password);
      this.logger.error(`Clone pg ${sourceDb} -> ${destDb} falhou: ${message}`);
      await progress(`Falha: ${message}`);
      return finish({ ok: false, error: message, dumpPath });
    }
  }

  /** Roda `psql` com a senha via env `PGPASSWORD` (nunca em args). */
  private runPsql(
    creds: Required<PgCloneCreds>,
    args: string[],
  ): Promise<PgCloneRunResult> {
    return this.runner(resolvePgBin('psql'), args, {
      env: { ...process.env, PGPASSWORD: creds.password },
      timeoutMs: PG_CLONE_COMMAND_TIMEOUT_MS,
    });
  }

  /** Roda `pg_dump`/`pg_restore` com a senha via env `PGPASSWORD`. */
  private runPg(
    creds: Required<PgCloneCreds>,
    bin: 'pg_dump' | 'pg_restore',
    args: string[],
  ): Promise<PgCloneRunResult> {
    return this.runner(resolvePgBin(bin), args, {
      env: { ...process.env, PGPASSWORD: creds.password },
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

/** Mensagem segura: nunca carrega a senha (redação defensiva). */
function safeMessage(err: unknown, password: string | null): string {
  const raw = err instanceof Error ? err.message || String(err) : String(err ?? 'erro desconhecido');
  if (!password) return raw;
  return raw.split(password).join('***');
}
