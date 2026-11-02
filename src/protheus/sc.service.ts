import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Injectable, Logger } from '@nestjs/common';
import type { ServiceStateEnum } from './ini-file';
import { pacaConfig } from '../config/paca.config';

const execFileAsync = promisify(execFile);

const STATE_MAP: Record<string, ServiceStateEnum> = {
  '4': 'RUNNING',
  '1': 'STOPPED',
  '2': 'START_PENDING',
  '3': 'STOP_PENDING',
  '7': 'PAUSED',
  '5': 'CONTINUE_PENDING',
  '6': 'PAUSE_PENDING',
};

/** O Windows não conseguiu parar o serviço (ficou em "Parando…") e ninguém mandou encerrar o processo. */
export class StuckServiceError extends Error {
  constructor(
    readonly service: string,
    readonly pid: number,
  ) {
    super(
      `O Windows não conseguiu parar o serviço "${service}" (continua em "Parando…"${pid ? `, processo ${pid}` : ''}). Encerre o processo à força e tente de novo.`,
    );
    this.name = 'StuckServiceError';
  }
}

/** Quanto esperar o serviço sair de "Parando…" antes de considerá-lo travado no Windows. */
export const STOP_STUCK_MS = 60_000;

export interface ScStuckInfo {
  service: string;
  /** PID do processo preso (0 = o Windows não informou). */
  pid: number;
  waitedMs: number;
}

/** 'kill' = encerrar o processo à força; 'leave' = deixar como está (só relatar). */
export type ScStuckDecision = 'kill' | 'leave';

/**
 * Política de "serviço travado" que vale para tudo o que roda dentro de `stuckContext.run(...)` (um deploy,
 * um agendamento...): evita passar o handler por dezenas de funções. Agendamento manda matar sozinho;
 * deploy iniciado por usuário pergunta a ele (stuck-decisions.ts). Fora de um contexto, só relata `stuck`.
 */
export interface ScStuckContext {
  onStuck: (info: ScStuckInfo) => Promise<ScStuckDecision>;
  /** Chamado depois de um processo ter sido encerrado à força (para a auditoria de quem iniciou a operação). */
  onForcedKill?: (info: ScStuckInfo) => void;
}

export const stuckContext = new AsyncLocalStorage<ScStuckContext>();

export interface ScStopOptions {
  /**
   * Chamado quando o serviço continua em STOP_PENDING depois de STOP_STUCK_MS. Sem isto o `stop` só
   * devolve `stuck`; agendamento passa um handler que manda matar, o painel mostra o alerta ao usuário.
   */
  onStuck?: (info: ScStuckInfo) => Promise<ScStuckDecision>;
}

export interface ScQueryResult {
  found: boolean;
  state: ServiceStateEnum;
  /** Continuou em "Parando…" depois de STOP_STUCK_MS e ninguém mandou matar. */
  stuck?: { pid: number; waitedMs: number };
  /** O processo foi encerrado à força (taskkill) porque o Windows não conseguiu parar o serviço. */
  forcedKill?: { pid: number; waitedMs: number };
  /**
   * true quando o sc.exe devolveu 1056 (start com serviço já em execução)
   * ou 1062 (stop com serviço já parado): nada mudou, sucesso por no-op.
   * Omitido nos demais casos (compat com asserts exatos dos specs).
   */
  already?: boolean;
}

/**
 * Caminho do binário na saída do `sc qc`, SEM depender do idioma do Windows: os rótulos são
 * traduzidos (`BINARY_PATH_NAME` no inglês, `NOME_DO_CAMINHO_BINÁRIO` no pt-BR...). Procura o
 * rótulo conhecido e, não achando, a primeira linha "chave : valor" cujo valor aponta para um
 * executável (a 1ª linha, o nome do serviço, é ignorada).
 */
export function parseScQcBinaryPath(stdout: string): string | null {
  const pairs: Array<{ key: string; value: string }> = [];
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    const m = /^\s*([^:\s][^:]*?)\s*:\s*(.*?)\s*$/.exec(line);
    if (m) pairs.push({ key: m[1], value: m[2] });
  }
  const plain = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '');
  const byLabel = pairs.find((p) =>
    /BINARY_PATH|CAMINHO_BIN|RUTA_BIN|PATHNAME/i.test(plain(p.key)),
  );
  if (byLabel?.value) return byLabel.value;
  const exe = pairs.slice(1).find((p) => /\.exe\b/i.test(p.value));
  return exe?.value || null;
}

/**
 * Lê a saída do `sc queryex` sem depender do idioma do Windows: PID, tipo (`WIN32_OWN_PROCESS` = processo
 * só do serviço; `WIN32_SHARE_PROCESS` = svchost compartilhado, que nunca se mata) e estado.
 */
export function parseScQueryEx(stdout: string): {
  pid: number;
  ownProcess: boolean;
  state: ServiceStateEnum;
} {
  const text = String(stdout ?? '');
  const pidMatch = /^\s*PID\s*:\s*(\d+)/im.exec(text);
  const stateMatch =
    /:\s*\d+\s+(RUNNING|STOPPED|START_PENDING|STOP_PENDING|PAUSED|CONTINUE_PENDING|PAUSE_PENDING)/.exec(
      text,
    );
  return {
    pid: pidMatch ? Number(pidMatch[1]) : 0,
    ownProcess: /WIN32_OWN_PROCESS/.test(text),
    state: (stateMatch?.[1] as ServiceStateEnum | undefined) ?? 'UNKNOWN',
  };
}

@Injectable()
export class ScService {
  private readonly logger = new Logger(ScService.name);

  /** Cache da lista Win32_Service (Name/PathName) para resolveServiceByPath:
   * PowerShell+CIM custa segundos por chamada e o discover de TSS/DBAccess
   * resolve vários pastas em sequência — a lista é a mesma. Single-flight:
   * chamadas concorrentes compartilham a MESMA promise (uma única invocação
   * de powershell). TTL curto (60s) — só serve para enxurrada de um mesmo
   * fluxo; serviço instalado/renomeado aparece no próximo minuto. */
  private servicesByPathCache: {
    at: number;
    promise: Promise<Array<{ Name?: string; PathName?: string }>>;
  } | null = null;
  private static readonly SERVICES_CACHE_TTL_MS = 60_000;

  private listServicesForPathMatch(): Promise<
    Array<{ Name?: string; PathName?: string }>
  > {
    const now = Date.now();
    if (
      this.servicesByPathCache &&
      now - this.servicesByPathCache.at < ScService.SERVICES_CACHE_TTL_MS
    ) {
      return this.servicesByPathCache.promise;
    }
    const promise = execFileAsync('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      'Get-CimInstance Win32_Service | Select-Object Name,PathName | ConvertTo-Json -Compress',
    ])
      .then(({ stdout }) => {
        const parsed = JSON.parse(stdout) as unknown;
        const arr = Array.isArray(parsed) ? parsed : [parsed];
        return arr as Array<{ Name?: string; PathName?: string }>;
      })
      .catch((error: unknown) => {
        // Falha não cacheia: a próxima chamada tenta de novo.
        this.servicesByPathCache = null;
        this.logger.debug(
          `Falha ao enumerar serviços por caminho: ${String(error)}`,
        );
        return [] as Array<{ Name?: string; PathName?: string }>;
      });
    this.servicesByPathCache = { at: now, promise };
    return promise;
  }

  async query(serviceName: string): Promise<ScQueryResult> {
    const normalized = String(serviceName ?? '').trim();
    if (!normalized) {
      return { found: false, state: 'UNKNOWN' };
    }
    try {
      const { stdout } = await execFileAsync(pacaConfig.scExecutable, [
        'query',
        normalized,
      ]);
      return { found: true, state: this.parseState(stdout) };
    } catch (error) {
      const code = (error as { code?: string | number })?.code;
      if (typeof code === 'number' && (code === 1060 || code === 1)) {
        return { found: false, state: 'UNKNOWN' };
      }
      this.logger.debug(
        `sc query falhou para "${normalized}": ${String(error)}`,
      );
      return { found: false, state: 'UNKNOWN' };
    }
  }

  parseState(output: string): ServiceStateEnum {
    const statePattern =
      /:\s*(\d+)\s+(RUNNING|STOPPED|START_PENDING|STOP_PENDING|PAUSED|CONTINUE_PENDING|PAUSE_PENDING)/;
    const wordPattern =
      /:\s*(RUNNING|STOPPED|START_PENDING|STOP_PENDING|PAUSED|CONTINUE_PENDING|PAUSE_PENDING)/;
    for (const line of output.split(/\r?\n/)) {
      const match = line.match(statePattern);
      if (match && STATE_MAP[match[1]]) {
        return STATE_MAP[match[1]];
      }
      const wordMatch = line.match(wordPattern);
      if (wordMatch) {
        return wordMatch[1] as ServiceStateEnum;
      }
    }
    return 'UNKNOWN';
  }

  /**
   * Retorna o BINARY_PATH_NAME bruto do serviço (`sc qc`), ou null quando
   * o serviço não existe / não foi possível consultar. Usado para localizar
   * a pasta do serviço (logs, console.log) sem depender do .ini.
   */
  async binaryPathName(serviceName: string): Promise<string | null> {
    const normalized = String(serviceName ?? '').trim();
    if (!normalized) {
      return null;
    }
    try {
      const { stdout } = await execFileAsync(pacaConfig.scExecutable, [
        'qc',
        normalized,
      ]);
      return parseScQcBinaryPath(stdout);
    } catch (error) {
      this.logger.debug(`sc qc falhou para "${normalized}": ${String(error)}`);
      return null;
    }
  }

  /**
   * Encontra o nome real de um serviço Windows a partir da pasta onde o
   * executável do componente está instalado (usado quando o nome do serviço
   * no INI não casa com o serviço registrado no Windows).
   * Lida com:
   *  - PathName com aspas e argumentos (ex.: "C:\...\appserver.exe" -service)
   *  - Bin centralizado com arg -config/-ini apontando para a pasta do .ini
   *    (ex.: C:\...\BIN\appserver.exe -config:C:\...\APPSERVER_X\appserver.ini)
   *  - Colisão de prefixo (APPSERVER_TESTE vs APPSERVER_TESTE_COMP): exige
   *    delimitador "\" após o nome da pasta, não substring solta.
   */
  async resolveServiceByPath(folderPath: string): Promise<string | null> {
    const folder = folderPath
      .trim()
      .replace(/\\+$/, '')
      .toLowerCase()
      .replace(/\//g, '\\');
    if (!folder) {
      return null;
    }
    const folderWithSep = folder + '\\';
    try {
      const arr = await this.listServicesForPathMatch();
      for (const item of arr) {
        if (!item || !item.Name || !item.PathName) {
          continue;
        }
        const raw = String(item.PathName);
        const normalized = raw
          .replace(/"/g, '')
          .toLowerCase()
          .replace(/\//g, '\\');
        // Casos cobertos:
        // 1) executável direto na pasta: C:\...\APPSERVER_X\appserver.exe [...]
        // 2) bin compartilhado com arg contendo a pasta: ... -config:C:\...\APPSERVER_X\appserver.ini
        if (
          normalized === folder ||
          normalized.startsWith(folderWithSep) ||
          normalized.includes(folderWithSep) ||
          normalized.includes('=' + folder) ||
          normalized.includes('=' + folderWithSep) ||
          normalized.includes(':' + folderWithSep)
        ) {
          this.logger.log(
            `Serviço "${item.Name}" casado por caminho: folder="${folder}" PathName="${raw}"`,
          );
          return String(item.Name);
        }
      }
    } catch (error) {
      this.logger.debug(
        `Falha ao enumerar serviços por caminho: ${String(error)}`,
      );
    }
    return null;
  }

  async start(serviceName: string, timeoutMs = 45_000): Promise<ScQueryResult> {
    let already = false;
    try {
      await execFileAsync(pacaConfig.scExecutable, ['start', serviceName]);
    } catch (error) {
      const code = (error as { code?: string | number })?.code;
      if (typeof code !== 'number' || code !== 1056) {
        throw error;
      }
      // 1056 = serviço já estava em execução: segue para aguardar RUNNING
      already = true;
    }
    const started = await this.waitForState(serviceName, 'RUNNING', timeoutMs);
    // already só vale com found: sem o serviço, 1056 inicial não significa nada
    return already && started.found ? { ...started, already: true } : started;
  }

  async stop(
    serviceName: string,
    timeoutMs = STOP_STUCK_MS,
    opts: ScStopOptions = {},
  ): Promise<ScQueryResult> {
    let already = false;
    const startedAt = Date.now();
    try {
      await execFileAsync(pacaConfig.scExecutable, ['stop', serviceName]);
    } catch (error) {
      const code = (error as { code?: string | number })?.code;
      if (code === 1061) {
        // 1061 = o serviço não aceita comando agora (já está em "Parando…"): só aguarda
        const now = await this.query(serviceName);
        if (!now.found || now.state !== 'STOP_PENDING') throw error;
      } else if (typeof code !== 'number' || code !== 1062) {
        throw error;
      } else {
        // 1062 = serviço já estava parado: segue para aguardar STOPPED
        already = true;
      }
    }
    const stopped = await this.waitForState(serviceName, 'STOPPED', timeoutMs);
    if (stopped.found && stopped.state === 'STOP_PENDING') {
      return this.handleStuckStop(
        serviceName,
        stopped,
        Date.now() - startedAt,
        opts,
      );
    }
    // already só vale com found: sem o serviço, 1062 inicial não significa nada
    return already && stopped.found ? { ...stopped, already: true } : stopped;
  }

  async restart(
    serviceName: string,
    timeoutMs = 90_000,
    opts: ScStopOptions = {},
  ): Promise<ScQueryResult> {
    const stopped = await this.stop(
      serviceName,
      Math.max(timeoutMs / 2, STOP_STUCK_MS),
      opts,
    );
    // Travado e ninguém mandou matar: não religa por cima de um processo preso
    if (stopped.stuck) return stopped;
    const started = await this.start(serviceName, timeoutMs / 2);
    return stopped.forcedKill
      ? { ...started, forcedKill: stopped.forcedKill }
      : started;
  }

  /** PID, tipo e estado do serviço (`sc queryex`), ou null se não existe/não deu para consultar. */
  async getServiceProcess(
    serviceName: string,
  ): Promise<ReturnType<typeof parseScQueryEx> | null> {
    const normalized = String(serviceName ?? '').trim();
    if (!normalized) return null;
    try {
      const { stdout } = await execFileAsync(pacaConfig.scExecutable, [
        'queryex',
        normalized,
      ]);
      return parseScQueryEx(stdout);
    } catch (error) {
      this.logger.debug(
        `sc queryex falhou para "${normalized}": ${String(error)}`,
      );
      return null;
    }
  }

  /**
   * Encerra à força o processo de um serviço que o Windows não conseguiu parar. Só age se o serviço AINDA
   * está em "Parando…", tem processo próprio e o Windows informou o PID; mata esse PID e mais nada.
   */
  async forceKill(
    serviceName: string,
    waitStoppedMs = 20_000,
  ): Promise<ScQueryResult> {
    const proc = await this.getServiceProcess(serviceName);
    if (!proc) {
      throw new Error(`O serviço "${serviceName}" não existe neste Windows.`);
    }
    if (proc.state !== 'STOP_PENDING') {
      throw new Error(
        `O serviço "${serviceName}" não está mais travado em "Parando…" (estado ${proc.state}); nada foi encerrado.`,
      );
    }
    if (!proc.pid) {
      throw new Error(
        `O Windows não informou o processo do serviço "${serviceName}"; não dá para encerrá-lo à força.`,
      );
    }
    if (!proc.ownProcess) {
      throw new Error(
        `O serviço "${serviceName}" divide o processo com outros serviços do Windows; por segurança o PACA não o encerra à força.`,
      );
    }
    this.logger.warn(
      `Encerrando à força o processo ${proc.pid} do serviço "${serviceName}" (travado em "Parando…").`,
    );
    try {
      await execFileAsync('taskkill.exe', ['/PID', String(proc.pid), '/F']);
    } catch (error) {
      throw new Error(
        describeScFailure(serviceName, 'encerrar à força', error),
      );
    }
    return this.waitForState(serviceName, 'STOPPED', waitStoppedMs);
  }

  private async handleStuckStop(
    serviceName: string,
    last: ScQueryResult,
    waitedMs: number,
    opts: ScStopOptions,
  ): Promise<ScQueryResult> {
    const proc = await this.getServiceProcess(serviceName);
    const pid = proc?.pid ?? 0;
    this.logger.warn(
      `Serviço "${serviceName}" continua em "Parando…" depois de ${Math.round(waitedMs / 1000)} s (PID ${pid}).`,
    );
    const ctx = stuckContext.getStore();
    const handler = opts.onStuck ?? ctx?.onStuck;
    const info = { service: serviceName, pid, waitedMs };
    const decision = handler ? await handler(info) : 'leave';
    if (decision !== 'kill') {
      return { ...last, stuck: { pid, waitedMs } };
    }
    const after = await this.forceKill(serviceName);
    try {
      ctx?.onForcedKill?.(info);
    } catch {
      /* auditoria nunca derruba a operação */
    }
    return { ...after, forcedKill: { pid, waitedMs } };
  }

  private async waitForState(
    serviceName: string,
    target: ServiceStateEnum,
    timeoutMs: number,
  ): Promise<ScQueryResult> {
    const startedAt = Date.now();
    let last: ScQueryResult = { found: false, state: 'UNKNOWN' };
    while (Date.now() - startedAt < timeoutMs) {
      last = await this.query(serviceName);
      if (!last.found || last.state === target) {
        return last;
      }
      await sleep(2_000);
    }
    return last;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Mensagem do operador para uma falha do `sc.exe` (em vez do "Error: Command failed: sc.exe stop X" cru).
 * O código de saída do sc.exe é independente do idioma do Windows.
 */
export function describeScFailure(
  serviceName: string,
  action: string,
  error: unknown,
): string {
  const code = (error as { code?: string | number } | null)?.code;
  if (code === 1060) {
    return `O serviço "${serviceName}" não existe neste Windows (confira o nome em Serviços).`;
  }
  if (code === 5) {
    return `Acesso negado ao ${action} "${serviceName}": o PACA precisa rodar como administrador/LocalSystem.`;
  }
  if (code === 1053) {
    return `O serviço "${serviceName}" não respondeu ao pedido de ${action} a tempo.`;
  }
  const raw = error instanceof Error ? error.message : String(error);
  const detail = raw
    .replace(/^Error:\s*/i, '')
    .split(/\r?\n/)[0]
    .trim();
  return `Não foi possível executar "${action}" em "${serviceName}"${detail ? `: ${detail}` : '.'}`;
}
