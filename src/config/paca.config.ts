import { join } from 'node:path';
import { homedir } from 'node:os';

export interface PacaConfig {
  port: number;
  host: string;
  dataDir: string;
  /** Pasta dos temporários pesados (uploads, dumps do clone, backup do deploy): `PACA_WORK_DIR` ou a pasta de dados. */
  readonly workDir: string;
  dbPath: string;
  scExecutable: string;
}

function defaultDataDir(): string {
  const programData = process.env.PROGRAMDATA;
  const base = programData || join(homedir(), 'AppData', 'Roaming');
  return join(base, 'PACA');
}

export const pacaConfig: PacaConfig = {
  port: Number(process.env.PACA_PORT ?? 1010),
  host: process.env.PACA_HOST ?? '0.0.0.0',
  dataDir: process.env.PACA_DATA_DIR || defaultDataDir(),
  get workDir(): string {
    return process.env.PACA_WORK_DIR?.trim() || this.dataDir;
  },
  dbPath: process.env.PACA_DB_PATH || '',
  scExecutable: 'sc.exe',
};

if (!pacaConfig.dbPath) {
  pacaConfig.dbPath = join(pacaConfig.dataDir, 'paca.db');
}
