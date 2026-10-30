import { Injectable, Logger } from '@nestjs/common';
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

/** Cliente JSON-RPC (LSP) mínimo sobre os pipes de um processo filho. */
export class LspPipeClient {
  private buf = Buffer.alloc(0);
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();
  private closed: Error | null = null;

  constructor(private readonly child: ChildProcess) {
    child.stdout?.on('data', (d: Buffer) => this.onData(d));
    child.on('exit', (code) =>
      this.fail(new Error(`advpls encerrou (código ${String(code)}).`)),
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
          p.reject(new Error(msg.error.message || 'Erro do advpls.'));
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
        reject(new Error(`advpls não respondeu a "${method}" a tempo.`));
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
const CACHE_TTL_MS = 5 * 60_000;

type Cached = { at: number; list: RpoObject[]; includeTres: boolean };

/**
 * Lista os objetos do RPO do compila pelo mesmo caminho do "Inspetor de
 * Objetos" do VS Code: o advpls em modo `language-server` (pedido
 * `$totvsserver/inspectorObjects`). O modo script do advpls não lista; por
 * isso usa o advpls 2.1 embarcado em `bin/advpls21` (o 2.0 fecha ao receber o
 * `initialize`). Resultado em cache por 5 min; pedidos simultâneos do mesmo
 * ambiente compartilham uma única conexão.
 */
@Injectable()
export class ObjectInspectorService {
  private readonly logger = new Logger(ObjectInspectorService.name);
  private readonly cache = new Map<string, Cached>();
  private readonly inflight = new Map<string, Promise<RpoObject[]>>();

  /** Troca nos testes para não subir o advpls de verdade. */
  fetchObjects: (
    advpls: string,
    conn: {
      server: string;
      environment: string;
      user: string;
      psw: string;
    },
    includeTres: boolean,
  ) => Promise<RpoObject[]> = (advpls, conn, tres) =>
    this.fetchViaAdvpls(advpls, conn, tres);

  constructor(private readonly rpo: RpoDeployService) {}

  /** advpls 2.1 embarcado na instalação (app\bin\advpls21\advpls.exe). */
  advplsPath(): string {
    return join(__dirname, '..', '..', 'bin', 'advpls21', 'advpls.exe');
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
        'advpls 2.1 não encontrado na instalação (bin\\advpls21\\advpls.exe). Reinstale ou atualize o PACA.',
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
    const list = await pending;
    const entry: Cached = { at: Date.now(), list, includeTres };
    this.cache.set(key, entry);
    return this.toResult(environmentId, entry, false);
  }

  /** Esquece o que foi listado (depois de apagar/compilar algo no RPO). */
  invalidate(environmentId: string): void {
    for (const key of [...this.cache.keys()]) {
      if (key.startsWith(`${environmentId}|`)) this.cache.delete(key);
    }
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

  private async fetchViaAdvpls(
    advpls: string,
    conn: { server: string; environment: string; user: string; psw: string },
    includeTres: boolean,
  ): Promise<RpoObject[]> {
    // O advpls exige uma pasta de trabalho real no `initialize`; `null` o derruba.
    const workspace = join(pacaConfig.dataDir, 'lsp-workspace');
    mkdirSync(workspace, { recursive: true });
    const rootUri = pathToFileURL(workspace).href;
    const [host, rawPort] = conn.server.split(':');
    const port = Number(rawPort || '1234');
    const started = Date.now();
    const child = spawn(advpls, ['language-server'], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const client = new LspPipeClient(child);
    try {
      await client.request(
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
      );
      client.notify('initialized', {});
      const validation = await client.request<{ build?: string }>(
        '$totvsserver/validation',
        {
          validationInfo: {
            server: host,
            port,
            serverType: 'totvs_server_protheus',
          },
        },
        REQUEST_TIMEOUT_MS,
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
        REQUEST_TIMEOUT_MS,
      );
      if (!connected?.connectionToken) {
        throw new Error(`Não consegui conectar ao AppServer ${conn.server}.`);
      }
      // O token da conexão não autenticada é descartado na autenticação.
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
        REQUEST_TIMEOUT_MS,
      );
      const token = auth?.connectionToken || connected.connectionToken;
      const res = await client.request<{ objects?: string[] }>(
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
      this.logger.log(
        `Inspetor de Objetos: ${objects.length} objetos de "${conn.environment}" em ${Date.now() - started} ms.`,
      );
      return objects;
    } finally {
      client.dispose();
    }
  }
}
