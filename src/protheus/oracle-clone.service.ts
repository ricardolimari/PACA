import { Injectable, Logger } from '@nestjs/common';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  appendFile,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { AuditLogService } from '../persistence';
import { pacaConfig } from '../config/paca.config';
import { friendlyDbAuthMessage } from './db-error-message';
import { pruneCloneArtifacts } from './clone-artifacts';

export { friendlyDbAuthMessage as friendlyAuthMessage };

const execFileAsync = promisify(execFile);

/** Credenciais Oracle informadas por chamada (nunca persistidas). */
export type OracleServiceKind = 'service' | 'sid';
export interface OracleCloneCreds {
  host: string;
  port?: number;
  /** Service name do banco (ex.: `ORCL`, `XEPDB1`) ou SID (ver `serviceKind`). */
  service: string;
  /** `service` (Easy Connect `//host:porta/service`) ou `sid` (`host:porta:SID`). */
  serviceKind?: OracleServiceKind;
  user: string;
  password: string;
}

export interface OracleCloneOptions {
  sourceSchema: string;
  destSchema: string;
  creds: OracleCloneCreds;
  /**
   * Pasta de staging do `.dmp` — caminho visto pelo SERVIDOR DO BANCO
   * (o objeto DIRECTORY aponta para ela; default:
   * `<PACA_DATA_DIR>/oracleclone-staging`).
   */
  stagingDir?: string;
  /** Dumps a manter na staging (default: 3; inválido vira 3). */
  stagingKeep?: number;
  /** Nome do objeto DIRECTORY do Oracle (default: `PACA_DP`). */
  dpDirectory?: string;
  /**
   * Senha do usuário destino recriado (default: aleatória, devolvida só no
   * resultado da operação — nunca em log/erro/auditoria).
   */
  destPassword?: string;
  /** Responsável registrado na auditoria (default: "web-ui"). */
  actor?: string;
  progress?: OracleCloneProgressFn;
}

export interface OracleCloneResult {
  ok: boolean;
  error?: string;
  log?: string;
  stamp?: string;
  dumpPath?: string;
  /**
   * Senha do usuário destino recriado — presente só no resultado entregue
   * ao operador que executou (nunca gravada em log em arquivo, erro ou
   * auditoria).
   */
  destPassword?: string;
}

export type OracleCloneProgressFn = (message: string) => void | Promise<void>;

/** Invocação de um binário cliente Oracle (expdp/impdp/sqlplus). */
export interface OracleCloneRunResult {
  stdout: string;
  stderr: string;
}

export interface OracleCloneRunOptions {
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

export type OracleCloneRunner = (
  bin: string,
  args: string[],
  opts?: OracleCloneRunOptions,
) => Promise<OracleCloneRunResult>;

/** Timeout curto: checagem de ferramenta (`-help` responde rápido). */
export const ORACLE_CLONE_TOOL_CHECK_TIMEOUT_MS = 30_000;
/** Timeout por comando (longo: EXPDP/IMPDP de schemas grandes levam horas). */
export const ORACLE_CLONE_COMMAND_TIMEOUT_MS = 6 * 60 * 60 * 1000;

export const ORACLE_CLONE_LOG_DIR = 'oracleclone-logs';
export const ORACLE_CLONE_DEFAULT_STAGING_DIR = 'oracleclone-staging';
export const ORACLE_CLONE_DEFAULT_PORT = 1521;
export const ORACLE_CLONE_DEFAULT_SERVICE = 'ORCL';
export const ORACLE_CLONE_DEFAULT_DIRECTORY = 'PACA_DP';

/**
 * Erro amigável quando os binários cliente Oracle não estão no servidor.
 * O PACA nunca tenta baixar/instalar esses binários (licença/origem do
 * cliente) — apenas detecta e orienta.
 */
export const ORACLE_CLIENT_TOOLS_MISSING_ERROR =
  'ferramentas cliente Oracle não encontradas no servidor ' +
  '(expdp/impdp/sqlplus): instale o Oracle Client com as ferramentas Data Pump ' +
  'no servidor do PACA ou ajuste o PATH do serviço para incluí-las, ' +
  'e tente novamente. O PACA não baixa nem instala esses binários.';

/** Execução real via `execFile` (senha em parfile/script apagado, nunca em argv). */
async function defaultRunner(
  bin: string,
  args: string[],
  opts?: OracleCloneRunOptions,
): Promise<OracleCloneRunResult> {
  const { stdout, stderr } = await execFileAsync(bin, args, {
    env: opts?.env ?? process.env,
    timeout: opts?.timeoutMs ?? ORACLE_CLONE_COMMAND_TIMEOUT_MS,
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  return { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') };
}

/** `"nome"` com `"` duplicada — protege identificadores (schemas, DIRECTORY). */
export function escapeOraIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/** `'texto'` com `'` duplicada — protege literais SQL (caminho do DIRECTORY). */
export function escapeOraLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** `"user"`/`"pass"` para a linha `userid=` do parfile Data Pump. */
function quoteParfileValue(value: string): string {
  return `"${value.replace(/"/g, '')}"`;
}

/** Normaliza o tipo de identificador Oracle (default: service name). */
export function normalizeOracleServiceKind(value: unknown): OracleServiceKind {
  return String(value ?? '')
    .trim()
    .toLowerCase() === 'sid'
    ? 'sid'
    : 'service';
}

/** `//host:port/service` (Easy Connect) ou `host:port:SID`. */
export function buildConnectDescriptor(
  creds: Required<OracleCloneCreds>,
): string {
  const kind = normalizeOracleServiceKind(
    (creds as Partial<OracleCloneCreds>).serviceKind,
  );
  return kind === 'sid'
    ? `${creds.host}:${creds.port}:${creds.service}`
    : `//${creds.host}:${creds.port}/${creds.service}`;
}

/** Conteúdo do parfile do `expdp` (schemas=origem → dumpfile). */
export function buildExpdpParfile(args: {
  creds: Required<OracleCloneCreds>;
  sourceSchema: string;
  dpDirectory: string;
  dumpFile: string;
  logFile: string;
}): string {
  const { creds, sourceSchema, dpDirectory, dumpFile, logFile } = args;
  return [
    `userid=${quoteParfileValue(creds.user)}/${quoteParfileValue(creds.password)}@${buildConnectDescriptor(creds)}`,
    `schemas=${sourceSchema}`,
    `directory=${dpDirectory}`,
    `dumpfile=${dumpFile}`,
    `logfile=${logFile}`,
  ].join('\n');
}

/** Conteúdo do parfile do `impdp` (dumpfile → remap_schema=origem:destino). */
export function buildImpdpParfile(args: {
  creds: Required<OracleCloneCreds>;
  sourceSchema: string;
  destSchema: string;
  dpDirectory: string;
  dumpFile: string;
  logFile: string;
}): string {
  const { creds, sourceSchema, destSchema, dpDirectory, dumpFile, logFile } =
    args;
  return [
    `userid=${quoteParfileValue(creds.user)}/${quoteParfileValue(creds.password)}@${buildConnectDescriptor(creds)}`,
    `directory=${dpDirectory}`,
    `dumpfile=${dumpFile}`,
    `logfile=${logFile}`,
    `remap_schema=${sourceSchema}:${destSchema}`,
  ].join('\n');
}

/**
 * Script do `sqlplus -S -L /nolog` (a senha viaja só dentro do script, que é
 * apagado logo após a execução — nunca em argv; limitação documentada:
 * senha com `"` não é suportada pelo quoting do CONNECT, como no parfile).
 */
export function buildSqlplusScript(args: {
  creds: Required<OracleCloneCreds>;
  statements: string[];
}): string {
  const { creds, statements } = args;
  const lines = [
    'SET PAGESIZE 0 FEEDBACK OFF VERIFY OFF HEADING OFF ECHO OFF TAB OFF',
    `CONNECT ${quoteParfileValue(creds.user)}/${quoteParfileValue(creds.password)}@${buildConnectDescriptor(creds)}`,
  ];
  for (const raw of statements) {
    const sql = String(raw ?? '').trim();
    if (!sql) continue;
    lines.push(sql.replace(/;\s*$/, '') + ';');
  }
  lines.push('EXIT');
  return lines.join('\n');
}

function stampNow(): string {
  return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
}

function sanitizeId(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80) || 'default';
}

/**
 * Nomes de schema são normalizados para MAIÚSCULAS (padrão Oracle:
 * identificadores não citados são armazenados em maiúsculas).
 */
function requireSchemaName(raw: unknown, label: string): string {
  const name = String(raw ?? '').trim();
  if (!name) throw new Error(`Informe "${label}" (nome do schema).`);
  const upper = name.toUpperCase();
  if (upper.length > 128) throw new Error(`"${label}" excede 128 caracteres.`);
  if (!/^[A-Z][A-Z0-9_#$]*$/.test(upper)) {
    throw new Error(
      `"${label}" usa caracteres não suportados (comece com letra; use letras, números, _ $ ou #).`,
    );
  }
  return upper;
}

function requireDirectoryName(raw: unknown): string {
  const name = String(raw ?? '').trim() || ORACLE_CLONE_DEFAULT_DIRECTORY;
  const upper = name.toUpperCase();
  if (!/^[A-Z][A-Z0-9_#$]*$/.test(upper) || upper.length > 128) {
    throw new Error(
      '"dpDirectory" usa caracteres não suportados (comece com letra; use letras, números, _ $ ou #).',
    );
  }
  return upper;
}

function requireCreds(raw: unknown): Required<OracleCloneCreds> {
  const c = (raw ?? {}) as Partial<OracleCloneCreds>;
  const host = String(c.host ?? '').trim();
  const user = String(c.user ?? '').trim();
  const password = String(c.password ?? '');
  const service = String(c.service ?? ORACLE_CLONE_DEFAULT_SERVICE).trim();
  if (!host) throw new Error('Informe "host" do Oracle.');
  if (!service) throw new Error('Informe "service" do Oracle.');
  if (!user) throw new Error('Informe "user" do Oracle.');
  if (!password) throw new Error('Informe "password" do Oracle.');
  const rawPort: unknown = c.port;
  const port =
    rawPort === undefined || rawPort === null || rawPort === ''
      ? ORACLE_CLONE_DEFAULT_PORT
      : Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Porta inválida (1-65535).');
  }
  return {
    host,
    port,
    service,
    serviceKind: normalizeOracleServiceKind(c.serviceKind),
    user,
    password,
  };
}

/** Senha alfanumérica começando com letra (exigência do Oracle). */
function generateDestPassword(): string {
  let tail = '';
  while (tail.length < 15) {
    tail += randomBytes(12)
      .toString('base64')
      .replace(/[^a-zA-Z0-9]/g, '');
  }
  return `P${tail.slice(0, 15)}`;
}

@Injectable()
export class OracleCloneService {
  private readonly logger = new Logger(OracleCloneService.name);
  private readonly busy = new Set<string>();
  private readonly lastResult = new Map<
    string,
    { result: OracleCloneResult; at: string; stamp: string | null }
  >();

  /**
   * Ponto de injeção/mock: a implementação default executa os binários
   * cliente reais via `execFile`; specs substituem por um fake (sem banco,
   * sem `jest.mock` de `node:child_process`).
   */
  runner: OracleCloneRunner = defaultRunner;

  constructor(private readonly audit: AuditLogService) {}

  isAnyBusy(): boolean {
    return this.busy.size > 0;
  }

  getBusyEnvironments(): string[] {
    return [...this.busy];
  }

  getCloneStatus(destSchema: string): {
    busy: boolean;
    anyBusy: boolean;
    busyEnvironments: string[];
  } {
    return {
      busy: this.busy.has((destSchema ?? '').trim().toUpperCase()),
      anyBusy: this.busy.size > 0,
      busyEnvironments: [...this.busy],
    };
  }

  getLastResult(destSchema: string): {
    result: OracleCloneResult;
    at: string;
    stamp: string | null;
  } | null {
    return this.lastResult.get((destSchema ?? '').trim().toUpperCase()) ?? null;
  }

  private cloneLogDir(destSchema: string): string {
    return join(
      pacaConfig.dataDir,
      ORACLE_CLONE_LOG_DIR,
      sanitizeId(destSchema),
    );
  }

  async cloneLog(
    destSchema: string,
  ): Promise<{ ok: boolean; log: string; stamp: string | null }> {
    const dir = this.cloneLogDir(destSchema);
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
   * Verifica se os binários cliente existem (`<bin> -help`).
   * Ausência vira o erro amigável — nunca tenta baixar/instalar.
   */
  async ensureClientTools(bins: string[] = ['expdp', 'impdp']): Promise<void> {
    for (const bin of bins) {
      try {
        await this.runner(bin, ['-help'], {
          timeoutMs: ORACLE_CLONE_TOOL_CHECK_TIMEOUT_MS,
        });
      } catch (err) {
        if (isMissingBinary(err))
          throw new Error(ORACLE_CLIENT_TOOLS_MISSING_ERROR);
        throw new Error(`Falha ao verificar "${bin}": ${safeMessage(err, [])}`);
      }
    }
  }

  /**
   * Lista os schemas do banco (`dba_users`, com fallback para `all_users`
   * quando o usuário não tem privilégio de DBA).
   */
  async listDatabases(rawCreds: unknown): Promise<string[]> {
    const creds = requireCreds(rawCreds);
    await this.ensureClientTools(['sqlplus']);
    try {
      const first = await this.runSqlplus(
        creds,
        'SELECT username FROM dba_users ORDER BY 1',
      );
      return parseUsernames(first);
    } catch (err) {
      if (
        err instanceof Error &&
        err.message === ORACLE_CLIENT_TOOLS_MISSING_ERROR
      ) {
        throw err;
      }
      const message = safeMessage(err, [creds.password]);
      // Sem acesso a dba_users: tenta a visão pública all_users.
      if (/ORA-00942|ORA-01031/i.test(message)) {
        try {
          const retry = await this.runSqlplus(
            creds,
            'SELECT username FROM all_users ORDER BY 1',
          );
          return parseUsernames(retry);
        } catch (retryErr) {
          throw new Error(
            `Falha ao listar schemas: ${safeMessage(retryErr, [creds.password])}`,
          );
        }
      }
      // Mensagem de erro nunca carrega a senha.
      throw new Error(`Falha ao listar schemas: ${message}`);
    }
  }

  /**
   * Clona um schema no mesmo banco via Data Pump (`expdp` + `impdp` com
   * `remap_schema`). O destino existente é APAGADO (DROP USER CASCADE) e
   * recriado — a confirmação destrutiva cabe ao frontend, não a este serviço.
   */
  async clone(opts: OracleCloneOptions): Promise<OracleCloneResult> {
    let sourceSchema = '';
    let destSchema = '';
    let creds: Required<OracleCloneCreds>;
    let dpDirectory = ORACLE_CLONE_DEFAULT_DIRECTORY;
    let destPassword = '';
    try {
      sourceSchema = requireSchemaName(opts.sourceSchema, 'sourceSchema');
      destSchema = requireSchemaName(opts.destSchema, 'destSchema');
      creds = requireCreds(opts.creds);
      dpDirectory = requireDirectoryName(opts.dpDirectory);
      destPassword = String(opts.destPassword ?? '').trim();
    } catch (err) {
      return { ok: false, error: safeMessage(err, []) };
    }
    if (sourceSchema === destSchema) {
      return {
        ok: false,
        error:
          'Origem e destino são o mesmo schema — informe um "destSchema" diferente.',
      };
    }
    if (this.busy.size > 0) {
      return {
        ok: false,
        error: `Já existe um clone em andamento (${[...this.busy].join(', ')}). Aguarde a conclusão antes de tentar novamente.`,
      };
    }
    this.busy.add(destSchema);
    try {
      return await this.cloneLocked({
        sourceSchema,
        destSchema,
        creds,
        dpDirectory,
        destPassword: destPassword || generateDestPassword(),
        opts,
      });
    } finally {
      this.busy.delete(destSchema);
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
    sourceSchema: string;
    destSchema: string;
    creds: Required<OracleCloneCreds>;
    dpDirectory: string;
    destPassword: string;
    opts: OracleCloneOptions;
  }): Promise<OracleCloneResult> {
    const { sourceSchema, destSchema, creds, dpDirectory, destPassword, opts } =
      args;
    const actor = opts.actor?.trim() || 'web-ui';
    const stamp = stampNow();
    const stagingDir = (
      opts.stagingDir?.trim() ||
      join(pacaConfig.workDir, ORACLE_CLONE_DEFAULT_STAGING_DIR)
    ).trim();
    const dumpFile = `${sanitizeId(sourceSchema)}_${stamp}.dmp`;
    const dumpPath = join(stagingDir, dumpFile);
    const logDir = this.cloneLogDir(destSchema);
    await mkdir(stagingDir, { recursive: true });
    await mkdir(logDir, { recursive: true });
    const logPath = join(logDir, `${stamp}.log`);
    const tail: string[] = [];
    // Nenhuma senha entra no log em arquivo (redação defensiva dupla).
    const redact = (text: string): string => {
      let out = text;
      for (const secret of [creds.password, destPassword]) {
        if (secret) out = out.split(secret).join('***');
      }
      return out;
    };
    const progress: OracleCloneProgressFn = async (message: string) => {
      const line = `[${new Date().toISOString().slice(11, 19)}] ${redact(message)}`;
      tail.push(line);
      try {
        await appendFile(logPath, `${line}\n`, { encoding: 'utf-8' });
      } catch {
        /* log em arquivo é best-effort */
      }
      if (opts.progress) await opts.progress(message);
    };

    // Detalhe de auditoria/log nunca inclui senha alguma.
    const safeCreds = {
      host: creds.host,
      port: creds.port,
      service: creds.service,
      user: creds.user,
    };
    const finish = (result: OracleCloneResult): OracleCloneResult => {
      const full = { ...result, stamp, log: tail.join('\n') };
      this.lastResult.set(destSchema, {
        result: full,
        at: new Date().toISOString(),
        stamp,
      });
      this.audit.record({
        actor,
        action: 'Réplica Oracle',
        target: `${sourceSchema} -> ${destSchema}`,
        result: full.ok ? 'success' : 'failure',
        detail: {
          ...safeCreds,
          sourceSchema,
          destSchema,
          stagingDir,
          dpDirectory,
          dumpPath,
          error: full.error,
        },
      });
      return full;
    };

    try {
      await progress(
        `Etapa 1/6: verificando ferramentas cliente Oracle (expdp/impdp/sqlplus) no servidor.`,
      );
      await this.ensureClientTools(['expdp', 'impdp', 'sqlplus']);

      await progress(
        `Etapa 2/6: garantindo o DIRECTORY ${dpDirectory} (aponta para a staging).`,
      );
      try {
        await this.runSqlplus(
          creds,
          `CREATE OR REPLACE DIRECTORY ${escapeOraIdent(dpDirectory)} AS ${escapeOraLiteral(stagingDir)}`,
        );
      } catch (err) {
        return finish({
          ok: false,
          error:
            `Falha ao criar o DIRECTORY ${dpDirectory}: ${safeMessage(err, [creds.password, destPassword])} ` +
            `— o usuário precisa do privilégio CREATE ANY DIRECTORY ` +
            `(ou peça ao DBA para criar o DIRECTORY apontando para a staging).`,
          dumpPath,
        });
      }

      await progress(
        `Etapa 3/6: EXPORT do schema ${sourceSchema} (expdp schemas=${sourceSchema}) em ${creds.host}:${creds.port}/${creds.service} como ${creds.user}.`,
      );
      try {
        await this.runDataPump(creds, 'expdp', stagingDir, stamp, {
          sourceSchema,
          destSchema,
          dpDirectory,
          dumpFile,
          logFile: `exp_${sanitizeId(sourceSchema)}_${stamp}.log`,
        });
      } catch (err) {
        return finish({
          ok: false,
          error: `Falha no expdp de ${sourceSchema}: ${safeMessage(err, [creds.password, destPassword])}`,
          dumpPath,
        });
      }

      await progress(
        `Etapa 4/6: recriando o usuário destino ${destSchema} (DROP CASCADE + CREATE).`,
      );
      try {
        try {
          await this.runSqlplus(
            creds,
            `DROP USER ${escapeOraIdent(destSchema)} CASCADE`,
          );
        } catch (dropErr) {
          // Destino ainda não existe (ORA-01918): segue para criá-lo.
          if (!/ORA-01918/i.test(safeMessage(dropErr, []))) throw dropErr;
          await progress(
            `Destino ${destSchema} ainda não existe — criando direto.`,
          );
        }
        await this.runSqlplus(
          creds,
          `CREATE USER ${escapeOraIdent(destSchema)} IDENTIFIED BY "${destPassword}"`,
        );
        try {
          await this.runSqlplus(
            creds,
            `GRANT CONNECT, RESOURCE TO ${escapeOraIdent(destSchema)}`,
          );
          await this.runSqlplus(
            creds,
            `GRANT READ, WRITE ON DIRECTORY ${escapeOraIdent(dpDirectory)} TO ${escapeOraIdent(destSchema)}`,
          );
        } catch (grantErr) {
          // Grants complementares: avisa e prossegue (o impdp roda como o
          // usuário da conexão, que já enxerga o DIRECTORY criado por ele).
          await progress(
            `Aviso: GRANT complementar falhou — prosseguindo: ${safeMessage(grantErr, [creds.password, destPassword])}`,
          );
        }
      } catch (err) {
        return finish({
          ok: false,
          error: `Falha ao recriar ${destSchema} (DROP/CREATE): ${safeMessage(err, [creds.password, destPassword])}`,
          dumpPath,
        });
      }

      await progress(
        `Etapa 5/6: IMPORT em ${destSchema} (impdp remap_schema=${sourceSchema}:${destSchema}).`,
      );
      try {
        await this.runDataPump(creds, 'impdp', stagingDir, stamp, {
          sourceSchema,
          destSchema,
          dpDirectory,
          dumpFile,
          logFile: `imp_${sanitizeId(destSchema)}_${stamp}.log`,
        });
      } catch (err) {
        return finish({
          ok: false,
          error: `Falha no impdp em ${destSchema}: ${safeMessage(err, [creds.password, destPassword])}`,
          dumpPath,
        });
      }

      await progress('Etapa 6/6: clone concluído.');
      await this.pruneStagingAfterSuccess(
        stagingDir,
        opts.stagingKeep,
        progress,
      );
      return finish({ ok: true, dumpPath, destPassword });
    } catch (err) {
      const message = safeMessage(err, [creds.password, destPassword]);
      this.logger.error(
        `Clone oracle ${sourceSchema} -> ${destSchema} falhou: ${message}`,
      );
      await progress(`Falha: ${message}`);
      return finish({ ok: false, error: message, dumpPath });
    }
  }

  /**
   * Roda `sqlplus -S -L /nolog @script.sql` (a senha vive só dentro do
   * script, apagado em seguida — nunca em argv). O script nunca entra no log.
   */
  private async runSqlplus(
    creds: Required<OracleCloneCreds>,
    statements: string,
  ): Promise<OracleCloneRunResult> {
    const scriptPath = join(
      pacaConfig.workDir,
      ORACLE_CLONE_DEFAULT_STAGING_DIR,
      `paca_sqlplus_${Date.now()}_${Math.floor(Math.random() * 1e6)}.sql`,
    );
    await mkdir(join(pacaConfig.workDir, ORACLE_CLONE_DEFAULT_STAGING_DIR), {
      recursive: true,
    });
    await writeFile(
      scriptPath,
      buildSqlplusScript({ creds, statements: [statements] }),
      { encoding: 'utf-8' },
    );
    try {
      const out = await this.runner(
        'sqlplus',
        ['-S', '-L', '/nolog', `@${scriptPath}`],
        {
          env: { ...process.env, PACA_ORACLE_PASSWORD: creds.password },
          timeoutMs: ORACLE_CLONE_COMMAND_TIMEOUT_MS,
        },
      );
      throwIfOraError(out, null);
      return out;
    } finally {
      try {
        await rm(scriptPath, { force: true });
      } catch {
        /* best-effort: não deixa a conexão escrita em disco */
      }
    }
  }

  /**
   * Roda `expdp`/`impdp` via parfile (a senha vive só no parfile, apagado
   * em seguida — nunca em argv/log). O parfile nunca entra no log.
   */
  private async runDataPump(
    creds: Required<OracleCloneCreds>,
    bin: 'expdp' | 'impdp',
    stagingDir: string,
    stamp: string,
    args: {
      sourceSchema: string;
      destSchema: string;
      dpDirectory: string;
      dumpFile: string;
      logFile: string;
    },
  ): Promise<OracleCloneRunResult> {
    const parPath = join(stagingDir, `paca_${bin}_${stamp}.par`);
    const content =
      bin === 'expdp'
        ? buildExpdpParfile({ creds, ...args })
        : buildImpdpParfile({ creds, ...args });
    await writeFile(parPath, content, { encoding: 'utf-8' });
    try {
      const out = await this.runner(bin, [`parfile=${parPath}`], {
        env: { ...process.env, PACA_ORACLE_PASSWORD: creds.password },
        timeoutMs: ORACLE_CLONE_COMMAND_TIMEOUT_MS,
      });
      throwIfOraError(out, [creds.password]);
      return out;
    } finally {
      try {
        await rm(parPath, { force: true });
      } catch {
        /* best-effort: não deixa a senha escrita em disco */
      }
    }
  }
}

/** Extrai usernames da saída do sqlplus (ignora banners/linhas vazias). */
function parseUsernames(out: OracleCloneRunResult): string[] {
  return `${out.stdout}\n${out.stderr}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => !/^connected\b/i.test(line))
    .filter((line) => !/^sql>/i.test(line))
    .filter((line) => !/ORA-\d{5}/i.test(line))
    .filter((line) => /^[A-Za-z0-9_#$]+$/.test(line));
}

/** Saída com `ORA-xxxxx` vira erro (com a senha redigida). */
function throwIfOraError(
  out: OracleCloneRunResult,
  passwords: string[] | null,
): void {
  const combined = `${out.stdout}\n${out.stderr}`;
  const match = combined.match(/ORA-\d{5}:[^\r\n]*/i);
  if (match) {
    throw new Error(safeMessage(match[0], passwords));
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

/** Mensagem segura: nunca carrega senha (redação defensiva). */
function safeMessage(err: unknown, passwords: string[] | null): string {
  const raw =
    err instanceof Error
      ? err.message || String(err)
      : String(err ?? 'erro desconhecido');
  const friendly = friendlyDbAuthMessage(raw);
  if (friendly) return friendly;
  if (!passwords) return raw;
  let out = raw;
  for (const secret of passwords) {
    if (secret) out = out.split(secret).join('***');
  }
  return out;
}
