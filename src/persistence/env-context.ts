import { AsyncLocalStorage } from 'node:async_hooks';
import { isEnvKey } from './env-settings';
import type { EnvKey } from './env-settings';

/**
 * Etiqueta de ambiente (prod/hml/dev) em que a operação em curso roda.
 * Definida por requisição (cabeçalho `X-PACA-Env`, ver `envContextMiddleware`)
 * ou por agendamento (payload.env, ver ResidentService). Sem contexto =
 * etiqueta padrão (Produção) — as leituras de pasta/ambiente do
 * `SettingsRepository` usam isto, então uma operação de Homologação nunca
 * enxerga a pasta de Produção, nem o contrário.
 */
const als = new AsyncLocalStorage<{ env?: EnvKey }>();

export function runWithEnv<T>(env: EnvKey, fn: () => T): T {
  return als.run({ env }, fn);
}

/**
 * Fixa (ou limpa, com undefined) a etiqueta no restante da execução assíncrona
 * atual. Usado pelo daemon, que processa vários agendamentos num laço único.
 */
export function enterEnv(env: EnvKey | undefined): void {
  als.enterWith({ env });
}

/** Etiqueta explícita do contexto atual, ou undefined quando não há. */
export function currentEnvOrUndefined(): EnvKey | undefined {
  return als.getStore()?.env;
}

/** Etiqueta gravada no payload de um agendamento (JSON string ou objeto). */
export function envFromPayload(payload: unknown): EnvKey | undefined {
  try {
    const obj: unknown =
      typeof payload === 'string' ? JSON.parse(payload) : payload;
    if (obj && typeof obj === 'object') {
      const e = (obj as { env?: unknown }).env;
      if (isEnvKey(e)) return e;
    }
  } catch {
    /* payload ilegível: sem etiqueta */
  }
  return undefined;
}
