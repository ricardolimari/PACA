import { readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Apaga as pastas de upload (Patchs/Fontes) mais velhas que `maxAgeMs`. O painel já limpa o que usa,
 * mas quem fecha a aba no meio do fluxo deixa o arquivo para trás. Pastas citadas em `protectedText`
 * (payload dos agendamentos pendentes: o deploy agendado ainda precisa do arquivo) ficam.
 * Devolve os nomes das pastas apagadas.
 */
export function purgeOldUploads(
  uploadsDir: string,
  maxAgeMs: number,
  protectedText = '',
  now = Date.now(),
): string[] {
  let names: string[];
  try {
    names = readdirSync(uploadsDir);
  } catch {
    return [];
  }
  const removed: string[] = [];
  const haystack = protectedText.toLowerCase();
  for (const name of names) {
    const dir = join(uploadsDir, name);
    try {
      const info = statSync(dir);
      if (!info.isDirectory() || now - info.mtimeMs < maxAgeMs) continue;
      if (haystack.includes(name.toLowerCase())) continue;
      rmSync(dir, { recursive: true, force: true });
      removed.push(name);
    } catch {
      /* limpeza best-effort */
    }
  }
  return removed;
}
