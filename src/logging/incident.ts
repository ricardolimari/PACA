import { randomBytes } from 'node:crypto';

/** Status que recebem ID de incidente (401/403/404 são ruído esperado). */
export function shouldTagIncident(status: number): boolean {
  return status >= 400 && status !== 401 && status !== 403 && status !== 404;
}

/** ID curto para o operador citar no suporte (ex.: `ERR-7F3A9C`). */
export function newIncidentId(): string {
  return `ERR-${randomBytes(3).toString('hex').toUpperCase()}`;
}

/** Acrescenta o ID à `message` da resposta (string ou lista do ValidationPipe). */
export function tagMessageWithIncident(message: unknown, id: string): unknown {
  const suffix = `[ID ${id}]`;
  if (Array.isArray(message)) return [...(message as unknown[]), suffix];
  if (typeof message === 'string' && message.trim()) {
    return `${message} ${suffix}`;
  }
  return `Erro inesperado ${suffix}`;
}

function textOf(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (Buffer.isBuffer(value)) return value.toString('utf-8');
  return undefined;
}

/**
 * Extrai de um erro de `execFile` o comando, o código de saída e a saída
 * bruta (stdout/stderr) — o que o operador não vê no toast, mas é o que
 * explica a falha de `sc.exe`/PowerShell/NSSM. `undefined` quando o erro
 * não veio de processo filho. Segredos são redigidos por quem grava o log.
 */
export function describeExecError(
  error: unknown,
): Record<string, unknown> | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const e = error as {
    cmd?: unknown;
    code?: unknown;
    signal?: unknown;
    killed?: unknown;
    stdout?: unknown;
    stderr?: unknown;
  };
  const stdout = textOf(e.stdout);
  const stderr = textOf(e.stderr);
  if (e.cmd === undefined && stdout === undefined && stderr === undefined) {
    return undefined;
  }
  const out: Record<string, unknown> = {};
  if (typeof e.cmd === 'string') out.cmd = e.cmd;
  if (e.code !== undefined) out.exitCode = e.code;
  if (e.signal) out.signal = e.signal;
  if (e.killed) out.killed = true;
  if (stdout?.trim()) out.stdout = stdout.trim().slice(-1500);
  if (stderr?.trim()) out.stderr = stderr.trim().slice(-1500);
  return out;
}
