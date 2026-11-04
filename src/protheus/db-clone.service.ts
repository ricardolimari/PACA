import { Injectable, Logger } from '@nestjs/common';
import { appendFile, mkdir, readdir, readFile } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import { Connection, Request } from 'tedious';
import { AuditLogService } from '../persistence';
import { pacaConfig } from '../config/paca.config';
import { friendlyDbAuthMessage } from './db-error-message';
import { pruneCloneArtifacts } from './clone-artifacts';

export { friendlyDbAuthMessage as friendlyAuthMessage };

/** Credenciais SQL Server informadas por chamada (nunca persistidas). */
export interface DbCloneCreds {
  host: string;
  port?: number;
  user: string;
  password: string;
}

export interface DbCloneOptions {
  sourceDb: string;
  destDb: string;
  creds: DbCloneCreds;
  /** Pasta de staging do .bak (default: `<PACA_DATA_DIR>/dbclone-staging`). */
  stagingDir?: string;
  /** Backups a manter na staging (default: 3; inválido vira 3). */
  stagingKeep?: number;
  /** Responsável registrado na auditoria (default: "web-ui"). */
  actor?: string;
  progress?: DbCloneProgressFn;
}

export interface DbCloneResult {
  ok: boolean;
  error?: string;
  log?: string;
  stamp?: string;
  backupPath?: string;
}

export type DbCloneProgressFn = (message: string) => void | Promise<void>;

/**
 * Sessão TDS mínima usada pelo serviço. A implementação default usa tedious;
 * testes injetam um fake via `connectionFactory` (nunca toca no banco real).
 */
export interface DbCloneSession {
  exec(sql: string): Promise<Array<Record<string, unknown>>>;
  close(): void | Promise<void>;
}

export type DbCloneConnectionFactory = (
  creds: DbCloneCreds,
) => Promise<DbCloneSession>;

/** Timeout de conexão (longo: rede/servidor podem demorar a responder). */
export const DB_CLONE_CONNECT_TIMEOUT_MS = 60_000;
/** Timeout por comando (longo: BACKUP/RESTORE de bases grandes levam horas). */
export const DB_CLONE_REQUEST_TIMEOUT_MS = 6 * 60 * 60 * 1000;

export const DB_CLONE_LOG_DIR = 'dbclone-logs';
export const DB_CLONE_DEFAULT_STAGING_DIR = 'dbclone-staging';

/** Monta a config do tedious com timeouts longos (BACKUP/RESTORE demoram). */
export function buildTediousConfig(creds: DbCloneCreds): {
  server: string;
  authentication: {
    type: 'default';
    options: { userName: string; password: string };
  };
  options: {
    port: number;
    encrypt: boolean;
    trustServerCertificate: boolean;
    connectTimeout: number;
    requestTimeout: number;
  };
} {
  return {
    server: creds.host,
    authentication: {
      type: 'default',
      options: { userName: creds.user, password: creds.password },
    },
    options: {
      port: creds.port ?? 1433,
      encrypt: false,
      trustServerCertificate: true,
      connectTimeout: DB_CLONE_CONNECT_TIMEOUT_MS,
      requestTimeout: DB_CLONE_REQUEST_TIMEOUT_MS,
    },
  };
}

/** Execução real via tedious (eventos connect/row/request-completed). */
async function tediousSession(creds: DbCloneCreds): Promise<DbCloneSession> {
  const connection = new Connection(buildTediousConfig(creds));
  await new Promise<void>((resolve, reject) => {
    connection.on('connect', (err) => (err ? reject(err) : resolve()));
    connection.connect();
  });
  return {
    exec(sql: string): Promise<Array<Record<string, unknown>>> {
      return new Promise((resolve, reject) => {
        const rows: Array<Record<string, unknown>> = [];
        const request = new Request(sql, (err) => {
          if (err) reject(err);
          else resolve(rows);
        });
        request.on('row', (columns) => {
          const row: Record<string, unknown> = {};
          for (const col of columns) {
            row[String(col.metadata.colName)] = col.value;
          }
          rows.push(row);
        });
        connection.execSql(request);
      });
    },
    close(): void {
      try {
        connection.close();
      } catch {
        /* best-effort */
      }
    },
  };
}

/** `[nome]` com `]` escapado — protege identificadores (nomes de banco). */
export function escapeDbIdent(name: string): string {
  return `[${name.replace(/\]/g, ']]')}]`;
}

/** `N'...'` com `'` escapada — protege literais (caminho do .bak). */
export function escapeDbLiteral(value: string): string {
  return `N'${value.replace(/'/g, "''")}'`;
}

function stampNow(): string {
  return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
}

function sanitizeId(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80) || 'default';
}

function cell(row: Record<string, unknown>, key: string): string {
  for (const k of Object.keys(row)) {
    if (k.toLowerCase() === key.toLowerCase()) {
      const v = row[k];
      return v === null || v === undefined ? '' : String(v);
    }
  }
  return '';
}

function requireDbName(raw: unknown, label: string): string {
  const name = String(raw ?? '').trim();
  if (!name) throw new Error(`Informe "${label}" (nome do banco).`);
  if (name.length > 128) throw new Error(`"${label}" excede 128 caracteres.`);
  return name;
}

function requireCreds(raw: unknown): Required<DbCloneCreds> {
  const c = (raw ?? {}) as Partial<DbCloneCreds>;
  const host = String(c.host ?? '').trim();
  const user = String(c.user ?? '').trim();
  const password = String(c.password ?? '');
  if (!host) throw new Error('Informe "host" do SQL Server.');
  if (!user) throw new Error('Informe "user" do SQL Server.');
  if (!password) throw new Error('Informe "password" do SQL Server.');
  const rawPort: unknown = c.port;
  const port =
    rawPort === undefined || rawPort === null || rawPort === ''
      ? 1433
      : Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Porta inválida (1-65535).');
  }
  return { host, port, user, password };
}

interface CloneFileEntry {
  logical: string;
  type: string;
  physical: string;
}

@Injectable()
export class DbCloneService {
  private readonly logger = new Logger(DbCloneService.name);
  private readonly busy = new Set<string>();
  private readonly lastResult = new Map<
    string,
    { result: DbCloneResult; at: string; stamp: string | null }
  >();

  /**
   * Ponto de injeção/mock: a implementação default executa TDS real via
   * tedious; specs substituem por um fake (sem banco, sem `jest.mock`).
   */
  connectionFactory: DbCloneConnectionFactory = tediousSession;

  constructor(private readonly audit: AuditLogService) {}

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
    result: DbCloneResult;
    at: string;
    stamp: string | null;
  } | null {
    return this.lastResult.get((destDb ?? '').trim()) ?? null;
  }

  private cloneLogDir(destDb: string): string {
    return join(pacaConfig.dataDir, DB_CLONE_LOG_DIR, sanitizeId(destDb));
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

  /** Lista os bancos do servidor (`SELECT name FROM sys.databases`). */
  async listDatabases(rawCreds: unknown): Promise<string[]> {
    const creds = requireCreds(rawCreds);
    let session: DbCloneSession | null = null;
    try {
      session = await this.connectionFactory(creds);
      const rows = await session.exec(
        'SELECT name FROM sys.databases ORDER BY name',
      );
      return rows.map((r) => cell(r, 'name')).filter(Boolean);
    } catch (err) {
      // Mensagem de erro nunca carrega a senha.
      throw new Error(`Falha ao listar bancos: ${safeMessage(err)}`);
    } finally {
      await closeQuietly(session);
    }
  }

  /**
   * Clona um banco no mesmo servidor via BACKUP + RESTORE com MOVE.
   * Destino existente prossegue (é sobrescrito com REPLACE) — a confirmação
   * destrutiva cabe ao frontend, não a este serviço.
   */
  async clone(opts: DbCloneOptions): Promise<DbCloneResult> {
    let sourceDb = '';
    let destDb = '';
    let creds: Required<DbCloneCreds>;
    try {
      sourceDb = requireDbName(opts.sourceDb, 'sourceDb');
      destDb = requireDbName(opts.destDb, 'destDb');
      creds = requireCreds(opts.creds);
    } catch (err) {
      return { ok: false, error: safeMessage(err) };
    }
    if (sourceDb.toLowerCase() === destDb.toLowerCase()) {
      return {
        ok: false,
        error:
          'Origem e destino são o mesmo banco — informe um "destDb" diferente.',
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

  // Poda da staging após sucesso: mantém os N backups mais recentes.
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
          `Descartados ${pruned.removed.length} backup(s) antigo(s) (mantidos os ${pruned.keep} mais recentes).`,
        );
      }
    } catch {
      /* poda é best-effort, nunca falha o clone */
    }
  }

  private async cloneLocked(args: {
    sourceDb: string;
    destDb: string;
    creds: Required<DbCloneCreds>;
    opts: DbCloneOptions;
  }): Promise<DbCloneResult> {
    const { sourceDb, destDb, creds, opts } = args;
    const actor = opts.actor?.trim() || 'web-ui';
    const stamp = stampNow();
    const stagingDir = (
      opts.stagingDir?.trim() ||
      join(pacaConfig.workDir, DB_CLONE_DEFAULT_STAGING_DIR)
    ).trim();
    const backupPath = join(stagingDir, `${sanitizeId(sourceDb)}_${stamp}.bak`);
    const logDir = this.cloneLogDir(destDb);
    await mkdir(stagingDir, { recursive: true });
    await mkdir(logDir, { recursive: true });
    const logPath = join(logDir, `${stamp}.log`);
    const tail: string[] = [];
    const progress: DbCloneProgressFn = async (message: string) => {
      const line = `[${new Date().toISOString().slice(11, 19)}] ${message}`;
      tail.push(line);
      try {
        await appendFile(logPath, `${line}\n`, { encoding: 'utf-8' });
      } catch {
        /* log em arquivo é best-effort */
      }
      if (opts.progress) await opts.progress(message);
    };

    // Detalhe de auditoria/log nunca inclui a senha.
    const safeCreds = { host: creds.host, port: creds.port, user: creds.user };
    const finish = (result: DbCloneResult): DbCloneResult => {
      const full = { ...result, stamp, log: tail.join('\n') };
      this.lastResult.set(destDb, {
        result: full,
        at: new Date().toISOString(),
        stamp,
      });
      this.audit.record({
        actor,
        action: 'Réplica SQL Server',
        target: `${sourceDb} -> ${destDb}`,
        result: full.ok ? 'success' : 'failure',
        detail: {
          ...safeCreds,
          sourceDb,
          destDb,
          stagingDir,
          backupPath,
          error: full.error,
        },
      });
      return full;
    };

    let session: DbCloneSession | null = null;
    try {
      await progress(
        `Etapa 1/6: conectando em ${creds.host}:${creds.port} como ${creds.user}.`,
      );
      session = await this.connectionFactory(creds);

      await progress(`Etapa 2/6: BACKUP do banco ${sourceDb}.`);
      await session.exec(
        `BACKUP DATABASE ${escapeDbIdent(sourceDb)} TO DISK = ${escapeDbLiteral(backupPath)} WITH CHECKSUM, INIT`,
      );

      await progress('Etapa 3/6: lendo arquivos do backup (FILELISTONLY).');
      const fileRows = await session.exec(
        `RESTORE FILELISTONLY FROM DISK = ${escapeDbLiteral(backupPath)}`,
      );
      const files: CloneFileEntry[] = fileRows
        .map((r) => ({
          logical: cell(r, 'logicalname'),
          type: cell(r, 'type').toUpperCase(),
          physical: cell(r, 'physicalname'),
        }))
        .filter((f) => f.logical && f.physical);
      if (files.length === 0) {
        return finish({
          ok: false,
          error:
            'FILELISTONLY não retornou arquivos — backup vazio ou ilegível.',
          backupPath,
        });
      }

      const defaultDir = await this.defaultDataDir(session);
      const moves = buildMoveList(files, destDb, defaultDir);
      const moveSql = moves
        .map(
          (m) =>
            `MOVE ${escapeDbLiteral(m.logical)} TO ${escapeDbLiteral(m.physical)}`,
        )
        .join(', ');
      await progress(
        `Etapa 4/6: isolando destino ${destDb} (SINGLE_USER, derruba conexões).`,
      );
      try {
        await session.exec(
          `ALTER DATABASE ${escapeDbIdent(destDb)} SET SINGLE_USER WITH ROLLBACK IMMEDIATE`,
        );
      } catch (err) {
        // Destino ainda não existe: segue para criá-lo no RESTORE.
        await progress(
          `Destino sem SINGLE_USER (provável banco novo): ${safeMessage(err)} — prosseguindo.`,
        );
      }

      await progress(`Etapa 5/6: RESTORE de ${destDb} com REPLACE + MOVE.`);
      await session.exec(
        `RESTORE DATABASE ${escapeDbIdent(destDb)} FROM DISK = ${escapeDbLiteral(backupPath)} WITH REPLACE, ${moveSql}`,
      );

      await progress('Etapa 6/6: liberando destino (MULTI_USER).');
      try {
        await session.exec(
          `ALTER DATABASE ${escapeDbIdent(destDb)} SET MULTI_USER`,
        );
      } catch (err) {
        return finish({
          ok: false,
          error: `Clone restaurado, mas falhou MULTI_USER em ${destDb}: ${safeMessage(err)}`,
          backupPath,
        });
      }

      await progress('Clone concluído.');
      await this.pruneStagingAfterSuccess(
        stagingDir,
        opts.stagingKeep,
        progress,
      );
      return finish({ ok: true, backupPath });
    } catch (err) {
      const message = safeMessage(err);
      this.logger.error(`Clone ${sourceDb} -> ${destDb} falhou: ${message}`);
      await progress(`Falha: ${message}`);
      return finish({ ok: false, error: message, backupPath });
    } finally {
      await closeQuietly(session);
    }
  }

  /** Diretório default de dados do servidor (para os arquivos do destino). */
  private async defaultDataDir(
    session: DbCloneSession,
  ): Promise<string | null> {
    try {
      const rows = await session.exec(
        `SELECT SERVERPROPERTY('InstanceDefaultDataPath') AS dataPath`,
      );
      const value = rows.length ? cell(rows[0], 'datapath') : '';
      return value.trim() || null;
    } catch {
      return null;
    }
  }
}

/**
 * Mapeia cada arquivo lógico do backup para um arquivo físico do destino:
 * mesma pasta do original (ou a default do servidor), com nome derivado do
 * banco de destino (dados `.mdf`/`.ndf`, log `*_log.ldf`).
 */
export function buildMoveList(
  files: CloneFileEntry[],
  destDb: string,
  defaultDir: string | null,
): Array<{ logical: string; physical: string }> {
  let dataCount = 0;
  let logCount = 0;
  let otherCount = 0;
  return files.map((f) => {
    const dir = (defaultDir?.trim() || dirname(f.physical)).replace(
      /[\\/]+$/,
      '',
    );
    const sep = dir.includes('/') && !dir.includes('\\') ? '/' : '\\';
    const srcExt = extname(f.physical) || (f.type === 'L' ? '.ldf' : '.mdf');
    let fileName: string;
    if (f.type === 'L') {
      logCount += 1;
      fileName =
        logCount === 1
          ? `${destDb}_log${srcExt}`
          : `${destDb}_log${logCount}${srcExt}`;
    } else if (f.type === 'D') {
      dataCount += 1;
      fileName =
        dataCount === 1
          ? `${destDb}${srcExt}`
          : `${destDb}_${dataCount}${srcExt === '.mdf' ? '.ndf' : srcExt}`;
    } else {
      otherCount += 1;
      fileName = `${destDb}_f${otherCount}${srcExt}`;
    }
    return { logical: f.logical, physical: `${dir}${sep}${fileName}` };
  });
}

function safeMessage(err: unknown): string {
  if (err instanceof Error) {
    const friendly = friendlyDbAuthMessage(err.message || String(err));
    if (friendly) return friendly;
    return err.message || String(err);
  }
  const friendly = friendlyDbAuthMessage(String(err ?? ''));
  return friendly ?? String(err ?? 'erro desconhecido');
}

async function closeQuietly(session: DbCloneSession | null): Promise<void> {
  if (!session) return;
  try {
    await session.close();
  } catch {
    /* best-effort */
  }
}
