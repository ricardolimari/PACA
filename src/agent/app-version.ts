import { existsSync } from 'node:fs';
import { join } from 'node:path';

/** Versão do `package.json` (mesma busca do /api/health). */
export function readAppVersion(): string {
  for (const candidate of [
    join(__dirname, '..', 'package.json'),
    join(__dirname, '..', '..', 'package.json'),
  ]) {
    if (existsSync(candidate)) {
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const pkg = require(candidate) as { version?: string };
        if (pkg.version) return pkg.version;
      } catch {
        /* tenta o próximo candidato */
      }
    }
  }
  return '0.0.1';
}
