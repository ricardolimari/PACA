import { readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Retenção de dumps/backups na pasta temporária do clone.
 *
 * Os 3 serviços de clone (SQL Server, Postgres, Oracle) nomeiam o artefato
 * igual: `<origem>_<AAAA-MM-DDTHH-MM-SS>.<ext>` (.bak/.dump/.dmp). Após um
 * clone bem-sucedido, os mais antigos além de N são apagados.
 */

/** Retenção padrão quando nada válido está configurado. */
export const DEFAULT_STAGING_KEEP = 3;

/** Inteiro 1-99 ou null (sem aplicar padrão). */
function asValidKeep(value: unknown): number | null {
  let n: number;
  if (typeof value === 'number') {
    n = Math.trunc(value);
  } else if (typeof value === 'string') {
    n = Number.parseInt(value, 10);
  } else {
    return null;
  }
  if (!Number.isInteger(n) || n < 1 || n > 99) return null;
  return n;
}

/** Normaliza a retenção configurada (inteiro 1-99; resto vira o padrão). */
export function normalizeStagingKeep(value: unknown): number {
  return asValidKeep(value) ?? DEFAULT_STAGING_KEEP;
}

/**
 * Resolve a retenção efetiva: valor da chamada, senão o salvo em
 * Configurações, senão o padrão.
 */
export function resolveStagingKeep(
  bodyValue: unknown,
  savedValue: unknown,
): number {
  return (
    asValidKeep(bodyValue) ?? asValidKeep(savedValue) ?? DEFAULT_STAGING_KEEP
  );
}

export interface PruneCloneArtifactsResult {
  keep: number;
  kept: number;
  removed: string[];
}

// Só artefatos do clone — nada alheio é tocado.
const CLONE_ARTIFACT_RE =
  /^.+_\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.(bak|dump|dmp)$/i;

/**
 * Apaga os dumps/backups mais antigos da staging mantendo os N recentes.
 * Só arquivos casando o padrão estrito; diretórios e arquivos alheios nunca
 * são tocados. Nunca lança (best-effort): falha de poda não falha o clone.
 */
export async function pruneCloneArtifacts(
  stagingDir: string,
  keep: unknown,
): Promise<PruneCloneArtifactsResult> {
  const k = normalizeStagingKeep(keep);
  let names: string[];
  try {
    names = await readdir(stagingDir);
  } catch {
    return { keep: k, kept: 0, removed: [] };
  }
  const hits = names
    .filter((n) => CLONE_ARTIFACT_RE.test(n))
    .sort((a, b) => b.localeCompare(a));
  const removed: string[] = [];
  for (const name of hits.slice(k)) {
    try {
      const full = join(stagingDir, name);
      const st = await stat(full);
      if (!st.isFile()) continue;
      await rm(full, { force: true });
      removed.push(name);
    } catch {
      /* best-effort: segue para o próximo */
    }
  }
  return { keep: k, kept: Math.min(hits.length, k), removed };
}
