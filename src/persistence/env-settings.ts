import type Database from 'better-sqlite3';

/**
 * Configuração por etiqueta de ambiente (Produção / Homologação /
 * Desenvolvimento). Cada etiqueta tem o seu conjunto de pastas e do RPO;
 * campos podem herdar de outra etiqueta ("igual a Produção").
 *
 * Chaves na tabela `settings`:
 *   envset.<etiqueta>.<campo>   valor próprio
 *   envset.<etiqueta>.inherit   JSON { campo: etiquetaOrigem }
 *   env.default                 etiqueta padrão (ausente = 'prod')
 *
 * Os ids das etiquetas são os mesmos de `envTheme.*` (prod/hml/dev).
 */

export const ENV_KEYS = ['prod', 'hml', 'dev'] as const;
export type EnvKey = (typeof ENV_KEYS)[number];

export const DEFAULT_ENV_KEY: EnvKey = 'prod';

export function isEnvKey(v: unknown): v is EnvKey {
  return typeof v === 'string' && (ENV_KEYS as readonly string[]).includes(v);
}

/** Campos escalares (string) e de lista (array JSON) do conjunto. */
export const ENV_STRING_FIELDS = ['binPath', 'licensePath', 'rpoEnv'] as const;
export const ENV_LIST_FIELDS = ['dbaPaths', 'tssPaths'] as const;
export type EnvStringField = (typeof ENV_STRING_FIELDS)[number];
export type EnvListField = (typeof ENV_LIST_FIELDS)[number];
export type EnvField = EnvStringField | EnvListField;

export function isEnvField(v: unknown): v is EnvField {
  return (
    typeof v === 'string' &&
    ((ENV_STRING_FIELDS as readonly string[]).includes(v) ||
      (ENV_LIST_FIELDS as readonly string[]).includes(v))
  );
}

/** Modo de deploy: só a Produção mantém histórico/rollback. */
export type DeployMode = 'history' | 'promote';
export function deployModeOf(env: EnvKey): DeployMode {
  return env === 'prod' ? 'history' : 'promote';
}

export const envFieldKey = (env: EnvKey, field: EnvField): string =>
  `envset.${env}.${field}`;
export const envInheritKey = (env: EnvKey): string => `envset.${env}.inherit`;

/** Chaves globais antigas de onde a Produção herda na migração. */
const LEGACY_GLOBAL: Record<EnvField, string[]> = {
  binPath: ['lastBinPath'],
  licensePath: ['lastLicensePath'],
  rpoEnv: ['lastRpoEnv'],
  dbaPaths: ['lastDbaPaths', 'lastDbaPath'],
  tssPaths: ['lastTssPaths', 'lastTssPath'],
};

export function legacyGlobalKeys(field: EnvField): string[] {
  return LEGACY_GLOBAL[field];
}

/**
 * Migração idempotente (boot): se a etiqueta padrão ainda não tem nenhum
 * `envset.*`, copia as chaves globais antigas para ela. Não apaga as globais
 * (continuam como fallback só da etiqueta padrão, para rollback seguro).
 * Retorna quantos campos foram copiados.
 */
export function migrateGlobalToEnvset(db: Database.Database): number {
  const has = db
    .prepare(`SELECT 1 FROM settings WHERE key LIKE 'envset.%' LIMIT 1`)
    .get();
  if (has) return 0;
  const defRow = db
    .prepare(`SELECT value FROM settings WHERE key = 'env.default'`)
    .get() as { value: string } | undefined;
  const def = isEnvKey(defRow?.value) ? defRow.value : DEFAULT_ENV_KEY;
  const read = db.prepare(`SELECT value FROM settings WHERE key = ?`);
  const write = db.prepare(
    `INSERT INTO settings (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  );
  let copied = 0;
  for (const field of [...ENV_STRING_FIELDS, ...ENV_LIST_FIELDS]) {
    for (const legacy of LEGACY_GLOBAL[field]) {
      const row = read.get(legacy) as { value: string } | undefined;
      const value = (row?.value ?? '').trim();
      if (!value) continue;
      const isList = (ENV_LIST_FIELDS as readonly string[]).includes(field);
      // Legado de lista pode ser string única (lastDbaPath): vira array.
      const stored =
        isList && !value.startsWith('[') ? JSON.stringify([value]) : value;
      write.run(envFieldKey(def, field), stored);
      copied++;
      break;
    }
  }
  return copied;
}
