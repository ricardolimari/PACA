import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { pacaConfig } from '../config/paca.config';
import { RpoDeployService } from './rpo-deploy.service';

/** Um objeto do RPO como o "Inspetor de Objetos" do VS Code mostra. */
export interface RpoObject {
  name: string;
  /** Data/hora de compilação, como o AppServer devolve (dd/mm/aaaa hh:mm:ss). */
  date: string;
  /** Primeira letra do status (coluna "Status" do VS Code), como o advpls devolve. */
  srcStatus: string;
  /** Segunda letra do status (coluna "RPO" do VS Code), como o advpls devolve. */
  rpoStatus: string;
}

export interface RpoObjectList {
  environmentId: string;
  fetchedAt: string;
  fromCache: boolean;
  includeTres: boolean;
  total: number;
  objects: RpoObject[];
}

/** "MATA010.PRW (19/05/2024 01:38:56) PD" -> campos. Linha fora do padrão = null. */
export function parseInspectorObject(line: string): RpoObject | null {
  const m = /^(.*)\s\((.*)\)\s(.)(.)$/.exec(line.trim());
  if (!m) return null;
  return { name: m[1], date: m[2], srcStatus: m[3], rpoStatus: m[4] };
}

/** Uma função do RPO como o "Inspetor de Funções" do VS Code mostra. */
export interface RpoFunction {
  /** Nome da função/método (ex.: U_MEUPRG, MATA010). */
  name: string;
  /** Fonte (arquivo) onde está, quando o advpls informa. */
  source: string;
  /** Linha no fonte, quando o advpls informa. */
  line: number | null;
  /** Texto exatamente como o advpls devolveu (nada se perde se o formato variar). */
  raw: string;
}

export interface RpoFunctionList {
  environmentId: string;
  fetchedAt: string;
  fromCache: boolean;
  total: number;
  functions: RpoFunction[];
}

/**
 * Uma linha do `$totvsserver/inspectorFunctions` -> campos. O formato varia com o build do
 * AppServer, então o parser é tolerante: nome = primeiro termo; fonte = o que parece arquivo
 * (`MATA010.PRW`); linha = número depois do fonte (`:123`, `(123)` ou ` 123`). `raw` guarda o original.
 */
export function parseInspectorFunction(line: string): RpoFunction | null {
  const raw = line.trim();
  if (!raw) return null;
  const name = /^[^\s(,;|:]+/.exec(raw)?.[0] ?? raw;
  const src =
    /([\w.\-\\/]+\.(?:prw|prx|prg|tlpp|ch|apw|aph|apl|4gl|ptm|tres)\b)/i.exec(
      raw,
    );
  const lineNo = src
    ? /^[\s:(,|-]*(\d+)/.exec(raw.slice(src.index + src[0].length))
    : null;
  return {
    name,
    source: src ? src[1] : '',
    line: lineNo ? Number(lineNo[1]) : null,
    raw,
  };
}

/** Cliente JSON-RPC (LSP) mínimo sobre os pipes de um processo filho. */
export class LspPipeClient {
  private buf = Buffer.alloc(0);
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();
  private closed: Error | null = null;

  get isClosed(): boolean {
    return this.closed !== null;
  }

  constructor(private readonly child: ChildProcess) {
    child.stdout?.on('data', (d: Buffer) => this.onData(d));
    child.on('exit', (code) =>
      this.fail(new Error(`O compilador encerrou (código ${String(code)}).`)),
    );
    child.on('error', (e) => this.fail(e));
  }

  private fail(err: Error): void {
    this.closed ??= err;
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
  }

  private write(message: object): void {
    const body = JSON.stringify(message);
    this.child.stdin?.write(
      `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    );
  }

  private onData(chunk: Buffer): void {
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      const end = this.buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      const header = /Content-Length: (\d+)/i.exec(
        this.buf.subarray(0, end).toString('ascii'),
      );
      if (!header) {
        this.buf = this.buf.subarray(end + 4);
        continue;
      }
      const len = Number(header[1]);
      if (this.buf.length < end + 4 + len) return;
      const body = this.buf.subarray(end + 4, end + 4 + len).toString('utf8');
      this.buf = this.buf.subarray(end + 4 + len);
      let msg: {
        id?: number;
        method?: string;
        result?: unknown;
        error?: { message?: string };
      };
      try {
        msg = JSON.parse(body) as typeof msg;
      } catch {
        continue;
      }
      if (msg.id !== undefined && msg.method === undefined) {
        const p = this.pending.get(msg.id);
        if (!p) continue;
        this.pending.delete(msg.id);
        if (msg.error) {
          p.reject(new Error(msg.error.message || 'Erro do compilador.'));
        } else {
          p.resolve(msg.result);
        }
      } else if (msg.id !== undefined) {
        // Pedido do servidor ao cliente (ex.: progresso): resposta vazia basta.
        this.write({ jsonrpc: '2.0', id: msg.id, result: null });
      }
    }
  }

  request<T>(method: string, params: object, timeoutMs: number): Promise<T> {
    if (this.closed) return Promise.reject(this.closed);
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`O compilador não respondeu a "${method}" a tempo.`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v as T);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params: object): void {
    if (!this.closed) this.write({ jsonrpc: '2.0', method, params });
  }

  dispose(): void {
    this.fail(new Error('Cliente encerrado.'));
    this.child.kill();
  }
}

const INITIALIZE_TIMEOUT_MS = 120_000; // o advpls leva ~30 s só para subir
const REQUEST_TIMEOUT_MS = 120_000;
// Validar/conectar/autenticar no compila é rápido; se ele está parado (ex.: deploy reiniciando) o pedido
// ficaria até 120 s por tentativa sem dizer nada.
const CONNECT_TIMEOUT_MS = 25_000;
// A lista só fica velha quando o RPO muda — e aí o RpoDeployService avisa (rpoChanged) e o cache é
// descartado; o prazo é só uma rede de segurança (mudança feita por fora do PACA).
const CACHE_TTL_MS = 60 * 60_000;
// O advpls aquecido custa ~34 MB e ~30 s para voltar: só é encerrado se ficar ociosíssimo.
const IDLE_MS = 12 * 60 * 60_000;

type Cached = { at: number; list: RpoObject[]; includeTres: boolean };
type CachedFunctions = { at: number; list: RpoFunction[] };

type Conn = { server: string; environment: string; user: string; psw: string };

/** advpls já iniciado (initialize feito) + conexões autenticadas por servidor/ambiente/usuário. */
interface WarmSession {
  client: LspPipeClient;
  ready: Promise<void>;
  tokens: Map<string, Promise<string>>;
}

/**
 * Lista os objetos do RPO do compila pelo mesmo caminho do "Inspetor de
 * Objetos" do VS Code: o advpls em modo `language-server` (pedido
 * `$totvsserver/inspectorObjects`). O modo script do advpls não lista; por
 * isso usa o advpls 2.1 embarcado em `bin/advpls21` (o 2.0 fecha ao receber o
 * `initialize`).
 *
 * O advpls leva ~30 s só para subir e mais alguns segundos para conectar e
 * autenticar; a leitura em si é ~2 s. Por isso, como o VS Code, o processo
 * fica **aquecido**: sobe em segundo plano quando o PACA inicia, guarda a
 * conexão autenticada e só é encerrado depois de 12 h sem uso. Além dele há
 * um advpls **reserva**, já inicializado e sem conexão nenhuma: quando um
 * deploy reinicia o compila (a conexão do principal fica inválida), a reserva
 * assume na hora em vez de a próxima listagem esperar os 30 s de partida.
 * Resultado em cache por 60 min; pedidos simultâneos compartilham a conexão.
 */
@Injectable()
export class ObjectInspectorService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(ObjectInspectorService.name);
  private readonly cache = new Map<string, Cached>();
  private readonly inflight = new Map<string, Promise<RpoObject[]>>();
  private readonly fnCache = new Map<string, CachedFunctions>();
  private readonly fnInflight = new Map<string, Promise<RpoFunction[]>>();
  private session: WarmSession | null = null;
  /** advpls já inicializado, sem conexão, pronto para substituir o principal. */
  private spare: WarmSession | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private rewarmTimer: NodeJS.Timeout | null = null;

  /** Troca nos testes para não subir o advpls de verdade. */
  fetchObjects: (
    advpls: string,
    conn: Conn,
    includeTres: boolean,
  ) => Promise<RpoObject[]> = (advpls, conn, tres) =>
    this.fetchViaAdvpls(advpls, conn, tres);

  constructor(private readonly rpo: RpoDeployService) {
    // Depois de deploy/rollback a lista guardada não vale mais.
    this.rpo.rpoChanged?.on('changed', (environmentId: string) => {
      this.invalidate(environmentId);
      this.recycleSession();
    });
  }

  /** advpls 2.1 embarcado na instalação (app\bin\advpls21\advpls.exe). */
  advplsPath(): string {
    return join(__dirname, '..', '..', 'bin', 'advpls21', 'advpls.exe');
  }

  onApplicationBootstrap(): void {
    // Testes (jest) nunca sobem o advpls de verdade.
    if (process.env.JEST_WORKER_ID) return;
    void this.warm();
  }

  onModuleDestroy(): void {
    this.shutdown();
  }

  /**
   * Sobe o advpls em segundo plano (só o processo, ~30 s) para o primeiro
   * pedido não esperar por isso. NÃO lista nada: o RPO só é lido quando o
   * usuário pede, clicando no botão da tela.
   */
  async warm(): Promise<void> {
    const advpls = this.advplsPath();
    if (!existsSync(advpls)) return;
    try {
      const session = this.ensureSession(advpls);
      await session.ready;
      // Já conecta e autentica no compila do último ambiente usado (sem listar nada): a 1ª listagem
      // deixa de pagar os ~3-5 s de conexão. Falha (compila parado, sem configuração) é ignorada.
      const environmentId = this.rpo.getLastRpoEnvironmentId();
      if (environmentId) {
        try {
          const conn = await this.rpo.getCompilaConnection(environmentId);
          await this.connectedToken(session, conn);
          this.logger.log(
            `advpls 2.1 já conectado ao compila de "${environmentId}".`,
          );
        } catch (e) {
          this.logger.debug(
            `Pré-conexão ao compila não concluída: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
      }
    } catch (e) {
      this.logger.warn(
        `Não consegui aquecer o advpls 2.1: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  async list(
    environmentId: string,
    opts: { refresh?: boolean; includeTres?: boolean } = {},
  ): Promise<RpoObjectList> {
    const includeTres = Boolean(opts.includeTres);
    const key = `${environmentId}|${includeTres ? 'tres' : 'base'}`;
    const hit = this.cache.get(key);
    if (!opts.refresh && hit && Date.now() - hit.at < CACHE_TTL_MS) {
      return this.toResult(environmentId, hit, true);
    }
    const advpls = this.advplsPath();
    if (!existsSync(advpls)) {
      throw new Error(
        'Compilador do Inspetor não encontrado na instalação (bin\\advpls21). Reinstale ou atualize o PACA.',
      );
    }
    const conn = await this.rpo.getCompilaConnection(environmentId);
    let pending = this.inflight.get(key);
    if (!pending) {
      pending = this.fetchObjects(advpls, conn, includeTres).finally(() =>
        this.inflight.delete(key),
      );
      this.inflight.set(key, pending);
    }
    let list: RpoObject[];
    try {
      list = await pending;
    } catch (e) {
      // O Inspetor funciona durante o deploy; só avisa quando o compila está reiniciando e não respondeu.
      if (this.rpo.isBusy?.(environmentId)) {
        const message = e instanceof Error ? e.message : String(e);
        throw new Error(
          `${message} Há uma aplicação em andamento: o compila pode estar reiniciando; tente de novo em instantes.`,
        );
      }
      throw e;
    }
    const entry: Cached = { at: Date.now(), list, includeTres };
    // Lista vazia = o appserver ainda carregando o RPO (logo depois de reiniciar): não guarda, senão ficaria
    // "0 objetos" por 60 min.
    if (list.length > 0) this.cache.set(key, entry);
    return this.toResult(environmentId, entry, false);
  }

  /**
   * Depois de um deploy/rollback os appservers são reiniciados e a conexão que o advpls guardava com o
   * compila cai: ele religa sozinho (autoReconnect), mas SEM autenticação — e pedir a lista nessa conexão
   * dá "Connection is not authenticated". Descarta esse advpls e põe a reserva (já inicializada) no
   * lugar na hora; a conexão ao compila é refeita em segundo plano, quando ele já deve estar de pé.
   */
  private recycleSession(): void {
    if (!this.session) return;
    this.dropSession();
    const advpls = this.advplsPath();
    if (existsSync(advpls)) this.ensureSession(advpls);
    if (this.rewarmTimer) clearTimeout(this.rewarmTimer);
    this.rewarmTimer = setTimeout(() => {
      this.rewarmTimer = null;
      void this.warm();
    }, 20_000);
    this.rewarmTimer.unref();
  }

  /** Esquece o que foi listado (depois de apagar/compilar algo no RPO). */
  invalidate(environmentId: string): void {
    for (const key of [...this.cache.keys()]) {
      if (key.startsWith(`${environmentId}|`)) this.cache.delete(key);
    }
    this.fnCache.delete(environmentId);
  }

  /** Troca nos testes para não subir o advpls de verdade. */
  fetchFunctions: (advpls: string, conn: Conn) => Promise<RpoFunction[]> = (
    advpls,
    conn,
  ) => this.fetchFunctionsViaAdvpls(advpls, conn);

  /** Lista as funções do RPO do compila (Inspetor de Funções do VS Code). */
  async listFunctions(
    environmentId: string,
    opts: { refresh?: boolean } = {},
  ): Promise<RpoFunctionList> {
    const toResult = (
      entry: CachedFunctions,
      fromCache: boolean,
    ): RpoFunctionList => ({
      environmentId,
      fetchedAt: new Date(entry.at).toISOString(),
      fromCache,
      total: entry.list.length,
      functions: entry.list,
    });
    const hit = this.fnCache.get(environmentId);
    if (!opts.refresh && hit && Date.now() - hit.at < CACHE_TTL_MS) {
      return toResult(hit, true);
    }
    const advpls = this.advplsPath();
    if (!existsSync(advpls)) {
      throw new Error(
        'Compilador do Inspetor não encontrado na instalação (bin\\advpls21). Reinstale ou atualize o PACA.',
      );
    }
    const conn = await this.rpo.getCompilaConnection(environmentId);
    let pending = this.fnInflight.get(environmentId);
    if (!pending) {
      pending = this.fetchFunctions(advpls, conn).finally(() =>
        this.fnInflight.delete(environmentId),
      );
      this.fnInflight.set(environmentId, pending);
    }
    let list: RpoFunction[];
    try {
      list = await pending;
    } catch (e) {
      if (this.rpo.isBusy?.(environmentId)) {
        const message = e instanceof Error ? e.message : String(e);
        throw new Error(
          `${message} Há uma aplicação em andamento: o compila pode estar reiniciando; tente de novo em instantes.`,
        );
      }
      throw e;
    }
    const entry: CachedFunctions = { at: Date.now(), list };
    if (list.length > 0) this.fnCache.set(environmentId, entry);
    return toResult(entry, false);
  }

  private toResult(
    environmentId: string,
    entry: Cached,
    fromCache: boolean,
  ): RpoObjectList {
    return {
      environmentId,
      fetchedAt: new Date(entry.at).toISOString(),
      fromCache,
      includeTres: entry.includeTres,
      total: entry.list.length,
      objects: entry.list,
    };
  }

  /** Encerra tudo: o advpls principal e a reserva. */
  private shutdown(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    if (this.rewarmTimer) clearTimeout(this.rewarmTimer);
    this.rewarmTimer = null;
    this.dropSession();
    const spare = this.spare;
    this.spare = null;
    spare?.client.dispose();
  }

  /** Descarta só o advpls principal (conexão inválida); a reserva continua. */
  private dropSession(): void {
    const s = this.session;
    this.session = null;
    s?.client.dispose();
  }

  private touchIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.logger.log('advpls 2.1 sem uso há 12 h: encerrado.');
      this.shutdown();
    }, IDLE_MS);
    this.idleTimer.unref();
  }

  /**
   * Devolve o advpls principal. Se não houver (ou se morreu), promove a reserva
   * — sem os 30 s de partida — ou, sem reserva, sobe um novo. Depois que o
   * principal fica pronto, garante uma reserva nova para a próxima troca.
   */
  private ensureSession(advpls: string): WarmSession {
    if (this.session && !this.session.client.isClosed) {
      this.touchIdle();
      return this.session;
    }
    const spare = this.spare;
    this.spare = null;
    const session =
      spare && !spare.client.isClosed
        ? spare
        : this.spawnSession(advpls, 'principal');
    if (session === spare) {
      this.logger.log('advpls 2.1 reserva assumiu como principal.');
    } else {
      spare?.client.dispose();
    }
    // Falha ao subir: descarta, para a próxima chamada tentar de novo.
    session.ready.then(
      () => {
        if (this.session === session) this.ensureSpare(advpls);
      },
      () => {
        if (this.session === session) this.dropSession();
        else session.client.dispose();
      },
    );
    this.session = session;
    this.touchIdle();
    return session;
  }

  /** Sobe a reserva (só `initialize`, sem conectar a nada), se ainda não houver. */
  private ensureSpare(advpls: string): void {
    if (this.spare && !this.spare.client.isClosed) return;
    const spare = this.spawnSession(advpls, 'reserva');
    this.spare = spare;
    spare.ready.catch(() => {
      if (this.spare === spare) this.spare = null;
      spare.client.dispose();
    });
  }

  /** Inicia um advpls em modo language-server e faz o `initialize` (~30 s). */
  private spawnSession(advpls: string, role: string): WarmSession {
    // O advpls exige uma pasta de trabalho real no `initialize`; `null` o derruba.
    const workspace = join(pacaConfig.workDir, 'lsp-workspace');
    mkdirSync(workspace, { recursive: true });
    const rootUri = pathToFileURL(workspace).href;
    const child = spawn(advpls, ['language-server'], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const client = new LspPipeClient(child);
    const started = Date.now();
    const session: WarmSession = {
      client,
      tokens: new Map(),
      ready: client
        .request(
          'initialize',
          {
            processId: process.pid,
            clientInfo: { name: 'PACA', version: '1' },
            locale: 'pt-br',
            rootPath: workspace,
            rootUri,
            capabilities: {},
            initializationOptions: {
              launchArgs: [],
              settings: [
                { scope: 'advpls', key: 'fsencoding', value: 'cp1252' },
                { scope: 'advpls', key: 'notificationlevel', value: 'none' },
                { scope: 'server', key: 'usageInfo', value: 'disabled' },
              ],
            },
            trace: 'off',
            workspaceFolders: [{ uri: rootUri, name: 'paca' }],
          },
          INITIALIZE_TIMEOUT_MS,
        )
        .then(() => {
          client.notify('initialized', {});
          this.logger.log(
            `advpls 2.1 (${role}) aquecido em ${Math.round((Date.now() - started) / 1000)} s.`,
          );
        }),
    };
    return session;
  }

  /** Conecta e autentica (uma vez por servidor/ambiente/usuário enquanto o advpls viver). */
  private async connect(client: LspPipeClient, conn: Conn): Promise<string> {
    const [host, rawPort] = conn.server.split(':');
    const port = Number(rawPort || '1234');
    const validation = await client.request<{ build?: string }>(
      '$totvsserver/validation',
      {
        validationInfo: {
          server: host,
          port,
          serverType: 'totvs_server_protheus',
        },
      },
      CONNECT_TIMEOUT_MS,
    );
    if (!validation?.build) {
      throw new Error(
        `Não consegui descobrir o build do AppServer ${conn.server}. Ele está no ar?`,
      );
    }
    const connected = await client.request<{ connectionToken?: string }>(
      '$totvsserver/connect',
      {
        connectionInfo: {
          connType: 3,
          serverName: 'paca',
          identification: 'paca',
          serverType: 1,
          server: host,
          port,
          build: validation.build,
          bSecure: 0,
          environment: conn.environment,
          autoReconnect: true,
        },
      },
      CONNECT_TIMEOUT_MS,
    );
    if (!connected?.connectionToken) {
      throw new Error(`Não consegui conectar ao AppServer ${conn.server}.`);
    }
    const auth = await client.request<{ connectionToken?: string }>(
      '$totvsserver/authentication',
      {
        authenticationInfo: {
          connectionToken: connected.connectionToken,
          environment: conn.environment,
          user: conn.user,
          password: conn.psw,
          encoding: 'CP1252',
        },
      },
      CONNECT_TIMEOUT_MS,
    );
    return auth?.connectionToken || connected.connectionToken;
  }

  /** Token da conexão autenticada ao compila, criada uma vez por servidor/ambiente/usuário. */
  private connectedToken(session: WarmSession, conn: Conn): Promise<string> {
    const key = `${conn.server}|${conn.environment}|${conn.user}`;
    let tokenPromise = session.tokens.get(key);
    if (!tokenPromise) {
      tokenPromise = this.connect(session.client, conn);
      session.tokens.set(key, tokenPromise);
      // Falha não fica em cache: a próxima chamada tenta de novo.
      tokenPromise.catch(() => session.tokens.delete(key));
    }
    return tokenPromise;
  }

  private async fetchFunctionsViaAdvpls(
    advpls: string,
    conn: Conn,
  ): Promise<RpoFunction[]> {
    const started = Date.now();
    const key = `${conn.server}|${conn.environment}|${conn.user}`;
    for (let attempt = 0; ; attempt++) {
      const session = this.ensureSession(advpls);
      try {
        await session.ready;
        const token = await this.connectedToken(session, conn);
        const res = await session.client.request<Record<string, unknown>>(
          '$totvsserver/inspectorFunctions',
          {
            inspectorFunctionsInfo: {
              connectionToken: token,
              environment: conn.environment,
            },
          },
          REQUEST_TIMEOUT_MS,
        );
        // O nome do campo da lista varia entre builds do advpls: usa "functions" ou a 1ª lista.
        let lines: unknown[] = Array.isArray(res?.functions)
          ? res.functions
          : [];
        if (!lines.length && res) {
          const firstArray = Object.values(res).find((v) => Array.isArray(v));
          if (Array.isArray(firstArray)) lines = firstArray;
        }
        const functions: RpoFunction[] = [];
        for (const l of lines) {
          const parsed = parseInspectorFunction(
            typeof l === 'string' ? l : JSON.stringify(l),
          );
          if (parsed) functions.push(parsed);
        }
        this.touchIdle();
        this.logger.log(
          `Inspetor de Funções: ${functions.length} funções de "${conn.environment}" em ${Date.now() - started} ms. Amostra: ${functions
            .slice(0, 3)
            .map((f) => JSON.stringify(f.raw))
            .join(' | ')}`,
        );
        return functions;
      } catch (e) {
        session.tokens.delete(key);
        const message = e instanceof Error ? e.message : String(e);
        if (attempt >= 1 || /MS_DBGPSWADM/i.test(message)) throw e;
        this.logger.warn(`Inspetor de Funções: ${message} — tentando de novo.`);
        this.dropSession();
      }
    }
  }

  private async fetchViaAdvpls(
    advpls: string,
    conn: Conn,
    includeTres: boolean,
  ): Promise<RpoObject[]> {
    const started = Date.now();
    const key = `${conn.server}|${conn.environment}|${conn.user}`;
    for (let attempt = 0; ; attempt++) {
      const session = this.ensureSession(advpls);
      try {
        await session.ready;
        const token = await this.connectedToken(session, conn);
        const res = await session.client.request<{ objects?: string[] }>(
          '$totvsserver/inspectorObjects',
          {
            inspectorObjectsInfo: {
              connectionToken: token,
              environment: conn.environment,
              includeTres,
            },
          },
          REQUEST_TIMEOUT_MS,
        );
        const objects: RpoObject[] = [];
        for (const line of res?.objects ?? []) {
          const parsed = parseInspectorObject(line);
          if (parsed) objects.push(parsed);
        }
        this.touchIdle();
        this.logger.log(
          `Inspetor de Objetos: ${objects.length} objetos de "${conn.environment}" em ${Date.now() - started} ms.`,
        );
        return objects;
      } catch (e) {
        session.tokens.delete(key);
        const message = e instanceof Error ? e.message : String(e);
        // Credencial recusada não melhora tentando de novo; o resto (conexão
        // caída, advpls morto) ganha uma segunda tentativa com sessão nova.
        if (attempt >= 1 || /MS_DBGPSWADM/i.test(message)) throw e;
        this.logger.warn(`Inspetor de Objetos: ${message} — tentando de novo.`);
        // Conexão caída/sem autenticação (appserver reiniciado): refazer só o token não basta, o advpls
        // segue com a conexão velha; recomeça com outro advpls (a reserva, se já houver).
        this.dropSession();
      }
    }
  }
}
