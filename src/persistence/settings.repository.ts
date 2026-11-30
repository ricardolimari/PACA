import { Injectable } from '@nestjs/common';
import { DatabaseService } from './database.service';
import { currentEnvOrUndefined } from './env-context';
import {
  DEFAULT_ENV_KEY,
  ENV_LIST_FIELDS,
  EnvField,
  EnvKey,
  EnvListField,
  EnvStringField,
  envFieldKey,
  envInheritKey,
  isEnvField,
  NEVER_INHERIT,
  isEnvKey,
  legacyGlobalKeys,
} from './env-settings';

/** Valores efetivos da configuração de uma etiqueta. */
export interface EnvSettings {
  env: EnvKey;
  binPath: string;
  licensePath: string;
  rpoEnv: string;
  dbaPaths: string[];
  tssPaths: string[];
  inherit: Partial<Record<EnvField, EnvKey>>;
}

@Injectable()
export class SettingsRepository {
  constructor(private readonly db: DatabaseService) {}

  get(key: string): string | null {
    const row = this.db.instance
      .prepare(`SELECT value FROM settings WHERE key = ?`)
      .get(key) as { value: string } | undefined;
    return row ? row.value : null;
  }

  set(key: string, value: string): void {
    this.db.instance
      .prepare(
        `INSERT INTO settings (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(key, value);
  }

  /** Obtém um array de strings salvo como JSON. Retorna array vazio se não existir. */
  getArray(key: string): string[] {
    const raw = this.get(key);
    if (!raw) return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.map((p) => String(p));
    } catch {
      return [];
    }
  }

  /** Salva um array de strings como JSON. */
  setArray(key: string, value: string[]): void {
    this.set(key, JSON.stringify(value));
  }

  /**
   * Pastas de DBAccess configuradas (master + slaves): array novo
   * `lastDbaPaths` com fallback ao `lastDbaPath` legado (string única).
   */
  dbaPaths(): string[] {
    return this.resolveEnv(this.activeEnv(), 'dbaPaths');
  }

  private legacyDbaPaths(): string[] {
    const arr = this.getArray('lastDbaPaths')
      .map((p) => p.trim())
      .filter(Boolean);
    if (arr.length) return arr;
    const legacy = (this.get('lastDbaPath') ?? '').trim();
    return legacy ? [legacy] : [];
  }

  /**
   * Pastas de TSS configuradas (algum cliente tem mais de um TSS): array
   * novo `lastTssPaths` com fallback ao `lastTssPath` legado (string única).
   */
  tssPaths(): string[] {
    return this.resolveEnv(this.activeEnv(), 'tssPaths');
  }

  private legacyTssPaths(): string[] {
    const arr = this.getArray('lastTssPaths')
      .map((p) => p.trim())
      .filter(Boolean);
    if (arr.length) return arr;
    const legacy = (this.get('lastTssPath') ?? '').trim();
    return legacy ? [legacy] : [];
  }

  // ------------------------------------------------- conjunto por etiqueta

  /** Etiqueta da operação em curso (requisição/agendamento); sem contexto = padrão. */
  activeEnv(): EnvKey {
    return currentEnvOrUndefined() ?? this.defaultEnv();
  }

  /** Pasta bin da etiqueta ativa. */
  binPath(): string {
    return this.resolveEnv(this.activeEnv(), 'binPath');
  }

  /** Pasta do License Server da etiqueta ativa. */
  licensePath(): string {
    return this.resolveEnv(this.activeEnv(), 'licensePath');
  }

  /** environmentId do RPO (compila) da etiqueta ativa; '' se não definido. */
  rpoEnvId(): string {
    return this.resolveEnv(this.activeEnv(), 'rpoEnv');
  }

  /** Etiqueta padrão (a que recebe a migração e o fallback legado). */
  defaultEnv(): EnvKey {
    const v = (this.get('env.default') ?? '').trim();
    return isEnvKey(v) ? v : DEFAULT_ENV_KEY;
  }

  /** Etiqueta pedida pelo painel (cabeçalho `X-PACA-Env`); ausente/inválida = padrão. */
  envFromHeader(header?: string | string[]): EnvKey {
    const h = (Array.isArray(header) ? header[0] : header) ?? '';
    const v = h.trim().toLowerCase();
    return isEnvKey(v) ? v : this.defaultEnv();
  }

  /** Mapa campo → etiqueta de origem ("igual a Produção"). */
  getEnvInherit(env: EnvKey): Partial<Record<EnvField, EnvKey>> {
    const raw = this.get(envInheritKey(env));
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const out: Partial<Record<EnvField, EnvKey>> = {};
      for (const [f, src] of Object.entries(parsed ?? {})) {
        // Pasta bin e TSS nunca herdam: são sempre próprios de cada ambiente
        // (valor legado gravado antes dessa regra é ignorado).
        if (
          isEnvField(f) &&
          !NEVER_INHERIT.includes(f) &&
          isEnvKey(src) &&
          src !== env
        )
          out[f] = src;
      }
      return out;
    } catch {
      return {};
    }
  }

  /** Define (ou remove, com `from` nulo) a herança de um campo. */
  setEnvInherit(env: EnvKey, field: EnvField, from: EnvKey | null): void {
    if (NEVER_INHERIT.includes(field) && from)
      throw new Error('Este campo é sempre próprio de cada ambiente.');
    if (from === env) throw new Error('Uma etiqueta não herda dela mesma.');
    const map = this.getEnvInherit(env);
    if (from) map[field] = from;
    else delete map[field];
    this.set(envInheritKey(env), JSON.stringify(map));
  }

  /** Valor gravado na própria etiqueta (sem herança nem fallback). */
  getEnvOwn(env: EnvKey, field: EnvStringField): string;
  getEnvOwn(env: EnvKey, field: EnvListField): string[];
  getEnvOwn(env: EnvKey, field: EnvField): string | string[] {
    const key = envFieldKey(env, field);
    if ((ENV_LIST_FIELDS as readonly string[]).includes(field)) {
      return this.getArray(key)
        .map((p) => p.trim())
        .filter(Boolean);
    }
    return (this.get(key) ?? '').trim();
  }

  setEnvOwn(env: EnvKey, field: EnvStringField, value: string): void;
  setEnvOwn(env: EnvKey, field: EnvListField, value: string[]): void;
  setEnvOwn(env: EnvKey, field: EnvField, value: string | string[]): void {
    const key = envFieldKey(env, field);
    if (Array.isArray(value)) {
      this.setArray(key, value.map((p) => String(p).trim()).filter(Boolean));
    } else {
      this.set(key, String(value ?? '').trim());
    }
  }

  /**
   * Valor efetivo de um campo para a etiqueta: próprio → herdado (segue a
   * cadeia, sem ciclo) → chave global antiga SÓ para a etiqueta padrão.
   * Etiquetas não padrão nunca caem na configuração global (que é da
   * Produção): sem valor, devolve vazio e quem chama deve falhar com
   * mensagem clara em vez de adivinhar.
   */
  resolveEnv(env: EnvKey, field: EnvStringField): string;
  resolveEnv(env: EnvKey, field: EnvListField): string[];
  resolveEnv(env: EnvKey, field: EnvField): string | string[] {
    const isList = (ENV_LIST_FIELDS as readonly string[]).includes(field);
    const visited = new Set<EnvKey>();
    let cur: EnvKey = env;
    while (!visited.has(cur)) {
      visited.add(cur);
      // TRANSIÇÃO (até as operações lerem só `envset.*`): na etiqueta padrão
      // as chaves globais antigas continuam sendo a fonte — vários pontos do
      // código ainda as gravam — e o `envset` da padrão é só o espelho.
      const val: string | string[] =
        cur === this.defaultEnv()
          ? this.nonEmpty(this.legacyGlobal(field)) || this.ownValue(cur, field)
          : this.ownValue(cur, field);
      if (Array.isArray(val) ? val.length > 0 : val) return val;
      const src = this.getEnvInherit(cur)[field];
      if (!src) break;
      cur = src;
    }
    return isList ? [] : '';
  }

  private ownValue(env: EnvKey, field: EnvField): string | string[] {
    return (ENV_LIST_FIELDS as readonly string[]).includes(field)
      ? this.getEnvOwn(env, field as EnvListField)
      : this.getEnvOwn(env, field as EnvStringField);
  }

  private nonEmpty(v: string | string[]): string | string[] {
    return Array.isArray(v) ? (v.length ? v : '') : v;
  }

  /**
   * Grava um campo para a etiqueta. Na etiqueta padrão grava também nas
   * chaves globais antigas (que o restante do código ainda lê); nas demais
   * grava só no `envset.*` — nunca toca na configuração da Produção.
   */
  writeEnvField(env: EnvKey, field: EnvStringField, value: string): void;
  writeEnvField(env: EnvKey, field: EnvListField, value: string[]): void;
  writeEnvField(env: EnvKey, field: EnvField, value: string | string[]): void {
    if (Array.isArray(value)) {
      const list = [
        ...new Set(value.map((p) => String(p).trim()).filter(Boolean)),
      ];
      this.setEnvOwn(env, field as EnvListField, list);
      if (env === this.defaultEnv()) {
        const [plural, singular] = legacyGlobalKeys(field);
        this.setArray(plural, list);
        if (list.length) this.set(singular, list[0]);
      }
      return;
    }
    const v = String(value ?? '').trim();
    this.setEnvOwn(env, field as EnvStringField, v);
    if (env === this.defaultEnv()) this.set(legacyGlobalKeys(field)[0], v);
  }

  /**
   * Devolve `all` com as chaves globais antigas trocadas pelos valores da
   * etiqueta, para a tela de Configurações mostrar o conjunto certo sem
   * mudar de formato. Na etiqueta padrão devolve `all` como está.
   */
  overlayForEnv(
    all: Record<string, string>,
    env: EnvKey,
  ): Record<string, string> {
    if (env === this.defaultEnv()) return all;
    const eff = this.forEnv(env);
    return {
      ...all,
      lastBinPath: eff.binPath,
      lastLicensePath: eff.licensePath,
      lastRpoEnv: eff.rpoEnv,
      lastDbaPaths: JSON.stringify(eff.dbaPaths),
      lastDbaPath: eff.dbaPaths[0] ?? '',
      lastTssPaths: JSON.stringify(eff.tssPaths),
      lastTssPath: eff.tssPaths[0] ?? '',
    };
  }

  private legacyGlobal(field: EnvField): string | string[] {
    if (field === 'dbaPaths') return this.legacyDbaPaths();
    if (field === 'tssPaths') return this.legacyTssPaths();
    for (const k of legacyGlobalKeys(field)) {
      const v = (this.get(k) ?? '').trim();
      if (v) return v;
    }
    return '';
  }

  /** Visão da configuração de uma etiqueta (valores efetivos). */
  forEnv(env: EnvKey): EnvSettings {
    return {
      env,
      binPath: this.resolveEnv(env, 'binPath'),
      licensePath: this.resolveEnv(env, 'licensePath'),
      rpoEnv: this.resolveEnv(env, 'rpoEnv'),
      dbaPaths: this.resolveEnv(env, 'dbaPaths'),
      tssPaths: this.resolveEnv(env, 'tssPaths'),
      inherit: this.getEnvInherit(env),
    };
  }

  all(): Record<string, string> {
    const rows = this.db.instance
      .prepare(`SELECT key, value FROM settings`)
      .all() as Array<{ key: string; value: string }>;
    return Object.fromEntries(rows.map((r) => [r.key, r.value]));
  }
}
