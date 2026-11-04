import {
  existsSync,
  readdirSync,
  rmSync,
  statfsSync,
  statSync,
  type Stats,
} from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * Retenção das pastas temporárias e de logs que o PACA grava no disco (por padrão `C:\ProgramData\PACA`).
 * Tudo best-effort: nunca lança, e só apaga o que é do PACA (pastas conhecidas, por idade).
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** Tamanho em bytes de um arquivo ou pasta (recursivo; entradas ilegíveis contam 0). */
export function folderBytes(path: string): number {
  let total = 0;
  const pending = [path];
  while (pending.length > 0) {
    const current = pending.pop() as string;
    let info: Stats;
    try {
      info = statSync(current);
    } catch {
      continue;
    }
    if (!info.isDirectory()) {
      total += info.size;
      continue;
    }
    let names: string[];
    try {
      names = readdirSync(current);
    } catch {
      continue;
    }
    for (const name of names) pending.push(join(current, name));
  }
  return total;
}

export interface PurgeOutcome {
  removed: number;
  bytes: number;
}

const none = (): PurgeOutcome => ({ removed: 0, bytes: 0 });

export interface PurgeDirsOptions {
  /** Mantém sempre as N entradas mais recentes (por data de modificação), mesmo velhas. */
  keepNewest?: number;
  now?: number;
}

/** Apaga SUBPASTAS diretas de `dir` mais velhas que `maxAgeMs` (rpo-backup-tmp, backups do dicionário...). */
export function purgeOldDirs(
  dir: string,
  maxAgeMs: number,
  opts: PurgeDirsOptions = {},
): PurgeOutcome {
  const out = none();
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  const now = opts.now ?? Date.now();
  const entries: Array<{ path: string; mtime: number }> = [];
  for (const name of names) {
    const path = join(dir, name);
    try {
      const info = statSync(path);
      if (info.isDirectory()) entries.push({ path, mtime: info.mtimeMs });
    } catch {
      /* some entre o readdir e o stat */
    }
  }
  entries.sort((a, b) => b.mtime - a.mtime);
  const protectedPaths = new Set(
    entries.slice(0, Math.max(0, opts.keepNewest ?? 0)).map((e) => e.path),
  );
  for (const entry of entries) {
    if (protectedPaths.has(entry.path) || now - entry.mtime < maxAgeMs)
      continue;
    try {
      const bytes = folderBytes(entry.path);
      rmSync(entry.path, { recursive: true, force: true });
      out.removed++;
      out.bytes += bytes;
    } catch {
      /* limpeza best-effort */
    }
  }
  return out;
}

/**
 * Apaga ARQUIVOS (em qualquer profundidade) mais velhos que `maxAgeMs` e as subpastas que ficarem vazias.
 * `match` limita aos arquivos do PACA (ex.: `*.log`, dumps do clone).
 */
export function purgeOldFiles(
  dir: string,
  maxAgeMs: number,
  opts: { match?: RegExp; now?: number } = {},
): PurgeOutcome {
  const out = none();
  const now = opts.now ?? Date.now();
  const walk = (current: string, isRoot: boolean): void => {
    let names: string[];
    try {
      names = readdirSync(current);
    } catch {
      return;
    }
    for (const name of names) {
      const path = join(current, name);
      try {
        const info = statSync(path);
        if (info.isDirectory()) {
          walk(path, false);
          continue;
        }
        if (opts.match && !opts.match.test(name)) continue;
        if (now - info.mtimeMs < maxAgeMs) continue;
        rmSync(path, { force: true });
        out.removed++;
        out.bytes += info.size;
      } catch {
        /* limpeza best-effort */
      }
    }
    if (!isRoot) {
      try {
        if (readdirSync(current).length === 0)
          rmSync(current, { recursive: true });
      } catch {
        /* best-effort */
      }
    }
  };
  walk(dir, true);
  return out;
}

export interface WorkFoldersPlan {
  dataDir: string;
  /** Pasta dos temporários pesados (`PACA_WORK_DIR`); padrão = dataDir. */
  workDir?: string;
  /** Raízes extras de backup temporário em outros discos (ex.: `P:\.paca-rpo-backup-tmp`). */
  extraBackupTmpRoots?: string[];
  /** Deploy/compilação em andamento: não mexe nas pastas temporárias de backup. */
  busy: boolean;
  now?: number;
}

export interface WorkFoldersReport {
  areas: Array<{ area: string } & PurgeOutcome>;
  totalBytes: number;
  totalRemoved: number;
}

/** Retenção padrão do PACA: sobras de backup 1 dia, dumps do clone 7 dias, logs de operação 60 dias, backups do dicionário 90 dias (mantendo os 10 últimos). */
export function purgeWorkFolders(plan: WorkFoldersPlan): WorkFoldersReport {
  const now = plan.now ?? Date.now();
  const workDir = plan.workDir ?? plan.dataDir;
  const areas: WorkFoldersReport['areas'] = [];
  const add = (area: string, o: PurgeOutcome): void => {
    if (o.removed > 0) areas.push({ area, ...o });
  };

  if (!plan.busy) {
    const tmpRoots = [
      join(workDir, 'rpo-backup-tmp'),
      ...(plan.extraBackupTmpRoots ?? []),
    ];
    for (const root of tmpRoots) {
      add(`${root}`, purgeOldDirs(root, 1 * DAY_MS, { now }));
    }
  }
  for (const staging of [
    'pgclone-staging',
    'dbclone-staging',
    'oracleclone-staging',
  ]) {
    add(
      staging,
      purgeOldFiles(join(workDir, staging), 7 * DAY_MS, {
        match: /^.+_\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.(bak|dump|dmp)$/i,
        now,
      }),
    );
  }
  for (const logDir of [
    'rpo-logs',
    'compile-logs',
    'defrag-logs',
    'dictionary-logs',
    'dbclone-logs',
    'pgclone-logs',
    'oracleclone-logs',
  ]) {
    add(
      logDir,
      purgeOldFiles(join(plan.dataDir, logDir), 60 * DAY_MS, {
        match: /\.log$/i,
        now,
      }),
    );
  }
  add(
    'backups\\dict-systemload',
    purgeOldDirs(
      join(plan.dataDir, 'backups', 'dict-systemload'),
      90 * DAY_MS,
      {
        keepNewest: 10,
        now,
      },
    ),
  );
  return {
    areas,
    totalBytes: areas.reduce((n, a) => n + a.bytes, 0),
    totalRemoved: areas.reduce((n, a) => n + a.removed, 0),
  };
}

/** Raízes `<X>:\.paca-rpo-backup-tmp` que existem nos discos (backup temporário do deploy). */
export function findBackupTmpRoots(): string[] {
  const roots: string[] = [];
  for (let c = 67; c <= 90; c++) {
    const root = `${String.fromCharCode(c)}:\\.paca-rpo-backup-tmp`;
    try {
      if (existsSync(root)) roots.push(root);
    } catch {
      /* unidade indisponível */
    }
  }
  return roots;
}

export type DiskLevel = 'ok' | 'warn' | 'critical';

/** Âmbar a partir de 85% de uso, vermelho a partir de 92%. */
export function diskLevel(percentUsed: number): DiskLevel {
  if (percentUsed >= 92) return 'critical';
  if (percentUsed >= 85) return 'warn';
  return 'ok';
}

export interface DiskUsageReport {
  dataDir: string;
  /** Unidade onde a pasta de dados está (ex.: `C:`). */
  drive: string;
  totalBytes: number;
  freeBytes: number;
  percentUsed: number;
  level: DiskLevel;
  /** Subpastas de dados do PACA, da maior para a menor. */
  folders: Array<{ name: string; bytes: number }>;
  /** Arquivos soltos na raiz (banco, logs...) somados em "paca.db etc.". */
  pacaBytes: number;
  generatedAt: string;
}

/** Livre/total do disco da pasta de dados + quanto cada subpasta do PACA ocupa. */
export function collectDiskUsage(dataDir: string): DiskUsageReport {
  const driveMatch = /^[a-z]:/i.exec(dataDir.trim());
  const drive = driveMatch ? driveMatch[0].toUpperCase() : '';
  let totalBytes = 0;
  let freeBytes = 0;
  try {
    const info = statfsSync(dataDir);
    totalBytes = info.blocks * info.bsize;
    freeBytes = info.bavail * info.bsize;
  } catch {
    /* sem medida: o painel mostra só o que o PACA ocupa */
  }
  const percentUsed =
    totalBytes > 0
      ? Math.round(((totalBytes - freeBytes) / totalBytes) * 100)
      : 0;
  const folders: DiskUsageReport['folders'] = [];
  let loose = 0;
  try {
    for (const name of readdirSync(dataDir)) {
      const path = join(dataDir, name);
      try {
        if (statSync(path).isDirectory()) {
          folders.push({ name, bytes: folderBytes(path) });
        } else {
          loose += statSync(path).size;
        }
      } catch {
        /* some entre o readdir e o stat */
      }
    }
  } catch {
    /* pasta de dados ilegível */
  }
  if (loose > 0)
    folders.push({ name: '(banco e arquivos soltos)', bytes: loose });
  folders.sort((a, b) => b.bytes - a.bytes);
  return {
    dataDir,
    drive,
    totalBytes,
    freeBytes,
    percentUsed,
    level: diskLevel(percentUsed),
    folders,
    pacaBytes: folders.reduce((n, f) => n + f.bytes, 0),
    generatedAt: new Date().toISOString(),
  };
}

/** Bytes livres no disco do caminho (sobe até uma pasta existente); null quando não dá para medir. */
export function freeBytesOf(path: string): number | null {
  try {
    let current = (path ?? '').trim();
    while (current && !existsSync(current)) {
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
    if (!current || !existsSync(current)) return null;
    const info = statfsSync(current);
    return info.bavail * info.bsize;
  } catch {
    return null;
  }
}

/**
 * Antes de gravar um upload: o arquivo (e o que sai de dentro de um ZIP) precisa caber com folga.
 * Devolve a mensagem para o operador, ou null quando há espaço (ou não dá para medir).
 */
export function uploadSpaceProblem(
  contentLength: number,
  folder: string,
): string | null {
  const need = Math.max(0, contentLength) * 2 + 500 * 1024 * 1024;
  const free = freeBytesOf(folder);
  if (free === null || free >= need) return null;
  const drive = /^[a-z]:/i.exec(folder.trim())?.[0].toUpperCase() ?? 'o disco';
  return (
    `Sem espaço para receber o arquivo: preciso de cerca de ${Math.ceil(need / 1048576)} MB livres em ${drive} ` +
    `e há ${Math.floor(free / 1048576)} MB. Libere espaço nesse disco (ou aponte PACA_WORK_DIR para outro disco) e envie de novo.`
  );
}
