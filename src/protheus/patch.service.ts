import { Injectable, Logger } from '@nestjs/common';
import {
  cp,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { existsSync, type Dirent, type Stats } from 'node:fs';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from 'node:path';
import { pacaConfig } from '../config/paca.config';

export interface PatchFileItem {
  source: string;
  relative: string;
  size: number;
  willReplace: boolean;
}

export interface PatchInspection {
  ok: boolean;
  error?: string;
  patchPath?: string;
  targetPath?: string;
  totalFiles?: number;
  totalBytes?: number;
  replacements?: number;
  files?: PatchFileItem[];
  note?: string;
}

export interface PatchApplyResult {
  ok: boolean;
  error?: string;
  patchPath?: string;
  targetPath?: string;
  backupPath?: string;
  copied?: string[];
  replaced?: string[];
  failed?: Array<{ relative: string; reason: string }>;
}

interface BackupInfo {
  createdAt: string;
  patchPath: string;
  targetPath: string;
  replaced: string[];
  copied: string[];
}

export interface BackupEntry {
  name: string;
  path: string;
  createdAt: string;
  patchPath: string;
  targetPath: string;
  replacedCount: number;
  fileCount: number;
}

export interface RestoreResult {
  ok: boolean;
  error?: string;
  backupPath?: string;
  targetPath?: string;
  restored?: string[];
  removed?: string[];
  failed?: Array<{ relative: string; reason: string }>;
}

/** Operação de patch em andamento (lock global, como no RPO). */
export type PatchOperationKind = 'apply' | 'restore' | 'applyRole' | 'binary';

export interface PatchApplyOptions {
  /**
   * Proteção de arquivos do cliente: retorna true para arquivos que NÃO
   * devem ser copiados/substituídos (ex.: appserver.ini, *.pem, *.crt).
   * Recebe o caminho relativo ao destino (separador nativo).
   */
  skip?: (relativePath: string) => boolean;
  /** Após sucesso, mantém apenas os N backups mais recentes do alvo. */
  keepBackups?: number;
}

export interface PatchOperationStatus {
  busy: boolean;
  kind: PatchOperationKind | null;
  target: string | null;
}

const BACKUP_META = 'paca-backup-info.json';

@Injectable()
export class PatchService {
  private readonly logger = new Logger(PatchService.name);
  backupBaseDir = join(pacaConfig.dataDir, 'backups');
  // Operação em curso (lock global) + log da operação atual + último
  // resultado por alvo — alimenta GET /api/patch/status|log|last-result
  // para retomada após F5. Tudo em memória, como o busy do RPO.
  private patchBusy: {
    kind: PatchOperationKind;
    target: string;
  } | null = null;
  private patchLog: string[] = [];
  private readonly lastPatchResult = new Map<
    string,
    {
      kind: PatchOperationKind;
      result: PatchApplyResult | RestoreResult;
      at: string;
    }
  >();

  getPatchStatus(): PatchOperationStatus {
    return {
      busy: this.patchBusy !== null,
      kind: this.patchBusy?.kind ?? null,
      target: this.patchBusy?.target ?? null,
    };
  }

  getPatchLog(): { ok: boolean; log: string } {
    return { ok: true, log: this.patchLog.join('\n') };
  }

  getLastPatchResult(target: string): {
    kind: PatchOperationKind;
    result: PatchApplyResult | RestoreResult;
    at: string;
  } | null {
    return this.lastPatchResult.get(target) ?? null;
  }

  private pushPatchLog(line: string): void {
    this.patchLog.push(line);
    if (this.patchLog.length > 200) {
      this.patchLog.splice(0, this.patchLog.length - 200);
    }
  }

  async inspect(
    patchPath: string,
    targetPath?: string,
    options?: PatchApplyOptions,
  ): Promise<PatchInspection> {
    let patchStat: Stats;
    try {
      patchStat = await stat(patchPath);
    } catch {
      return {
        ok: false,
        error: `O caminho "${patchPath}" não existe.`,
      };
    }

    const isFile = patchStat.isFile();
    const files = isFile
      ? [
          {
            source: patchPath,
            relative: basename(patchPath),
            size: patchStat.size,
          },
        ]
      : await this.collectFiles(patchPath);
    if (files.length === 0) {
      return {
        ok: false,
        error: 'Nenhum arquivo encontrado na pasta do patch.',
        patchPath,
      };
    }

    const items: PatchFileItem[] = files
      .filter(
        (f) =>
          !(options?.skip && options.skip(f.relative.replace(/\//g, '\\'))),
      )
      .map((f) => ({
        source: f.source,
        relative: f.relative,
        size: f.size,
        willReplace:
          targetPath !== undefined && existsSync(join(targetPath, f.relative)),
      }));

    const totalBytes = items.reduce((sum, i) => sum + i.size, 0);
    const replacements = items.filter((i) => i.willReplace).length;

    return {
      ok: true,
      patchPath,
      targetPath,
      totalFiles: items.length,
      totalBytes,
      replacements,
      files: items,
      note: isFile
        ? 'Patch de arquivo único: o arquivo é aplicado direto na pasta do ambiente.'
        : 'Arquivos dentro de "bin\\" do patch são aplicados direto na pasta do ambiente.',
    };
  }

  async apply(
    patchPath: string,
    targetPath: string,
    kind: PatchOperationKind = 'apply',
    options?: PatchApplyOptions,
  ): Promise<PatchApplyResult> {
    if (this.patchBusy) {
      return {
        ok: false,
        error: `Já existe uma operação de patch em andamento (${this.patchBusy.kind} em "${this.patchBusy.target}"). Aguarde a conclusão antes de tentar novamente.`,
        patchPath,
        targetPath,
      };
    }
    this.patchBusy = { kind, target: targetPath };
    this.patchLog = [`Iniciando aplicação em "${targetPath}"…`];
    try {
      const result = await this.applyCore(patchPath, targetPath, options);
      this.pushPatchLog(
        result.ok
          ? `Concluído: ${result.copied?.length ?? 0} arquivo(s) em "${targetPath}".`
          : `Falhou: ${result.error ?? 'ver log'}`,
      );
      this.lastPatchResult.set(targetPath, {
        kind,
        result,
        at: new Date().toISOString(),
      });
      if (result.ok && options?.keepBackups) {
        this.pruneBackups(targetPath, options.keepBackups);
      }
      return result;
    } finally {
      this.patchBusy = null;
    }
  }

  private async applyCore(
    patchPath: string,
    targetPath: string,
    options?: PatchApplyOptions,
  ): Promise<PatchApplyResult> {
    const inspection = await this.inspect(patchPath, targetPath, options);
    if (!inspection.ok || !inspection.files) {
      return { ok: false, error: inspection.error, patchPath, targetPath };
    }
    if (!existsSync(targetPath)) {
      return {
        ok: false,
        error: `A pasta alvo "${targetPath}" não existe.`,
        patchPath,
        targetPath,
      };
    }

    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const backupDir = join(
      this.backupBaseDir,
      `patch-${stamp}-${sanitizeName(basename(targetPath))}`,
    );
    await mkdir(backupDir, { recursive: true });

    const replaced: string[] = [];
    const copied: string[] = [];
    const failed: Array<{ relative: string; reason: string }> = [];
    const totalFiles = inspection.files.length;
    this.pushPatchLog(`Aplicando ${totalFiles} arquivo(s)…`);

    for (const item of inspection.files) {
      const dest = join(targetPath, item.relative);
      const existed = existsSync(dest);
      try {
        if (existed) {
          const backupDest = join(backupDir, item.relative);
          await mkdir(dirname(backupDest), { recursive: true });
          await cp(dest, backupDest, { recursive: true, force: true });
        }
        await mkdir(dirname(dest), { recursive: true });
        await cp(item.source, dest, { recursive: true, force: true });
        copied.push(item.relative);
        if (existed) {
          replaced.push(item.relative);
        }
      } catch (error) {
        failed.push({
          relative: item.relative,
          reason: String(error),
        });
      }
      const done = copied.length + failed.length;
      if (done % 50 === 0 || done === totalFiles) {
        this.pushPatchLog(`Aplicados ${done}/${totalFiles} arquivo(s)…`);
      }
    }

    this.logger.log(
      `Patch aplicado em "${targetPath}": ${replaced.length} substituído(s), ` +
        `${failed.length} falha(s), backup em "${backupDir}".`,
    );

    try {
      const info: BackupInfo = {
        createdAt: new Date().toISOString(),
        patchPath,
        targetPath,
        replaced,
        copied,
      };
      await writeFile(
        join(backupDir, BACKUP_META),
        JSON.stringify(info, null, 2),
        'utf8',
      );
    } catch (error) {
      this.logger.warn(`Falha ao gravar metadados do backup: ${String(error)}`);
    }

    return {
      ok: failed.length === 0,
      patchPath,
      targetPath,
      backupPath: backupDir,
      copied,
      replaced,
      failed: failed.length > 0 ? failed : undefined,
    };
  }

  async listBackups(): Promise<BackupEntry[]> {
    if (!existsSync(this.backupBaseDir)) {
      return [];
    }

    let names: Dirent[];
    try {
      names = await readdir(this.backupBaseDir, { withFileTypes: true });
    } catch {
      return [];
    }

    const entries: BackupEntry[] = [];
    for (const name of names) {
      if (!name.isDirectory() || !name.name.startsWith('patch-')) {
        continue;
      }
      const dir = join(this.backupBaseDir, name.name);
      let info: BackupInfo | undefined;
      try {
        info = JSON.parse(
          await readFile(join(dir, BACKUP_META), 'utf8'),
        ) as BackupInfo;
      } catch {
        /* backup sem metadados: lista mesmo assim */
      }
      const fileCount = (await this.collectFiles(dir)).filter(
        (f) => !f.relative.endsWith(BACKUP_META),
      ).length;
      entries.push({
        name: name.name,
        path: dir,
        createdAt: info?.createdAt ?? name.name,
        patchPath: info?.patchPath ?? '',
        targetPath: info?.targetPath ?? '',
        replacedCount: info?.replaced.length ?? 0,
        fileCount,
      });
    }

    entries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return entries;
  }

  /**
   * Mantém apenas os `keep` backups mais recentes de um mesmo alvo
   * (targetPath). Os excedentes mais antigos são removidos com o diretório
   * inteiro. Falhas de remoção são apenas logadas — retenção nunca derruba
   * a operação principal.
   */
  private pruneBackups(targetPath: string, keep: number): void {
    void (async () => {
      try {
        const all = await this.listBackups();
        const mine = all.filter(
          (b) =>
            b.targetPath.toLowerCase() ===
            String(targetPath ?? '').toLowerCase(),
        );
        const excess = mine.slice(keep);
        for (const entry of excess) {
          try {
            await rm(entry.path, { recursive: true, force: true });
            this.logger.log(
              `Backup antigo removido (retenção ${keep}): "${entry.path}".`,
            );
          } catch (error) {
            this.logger.warn(
              `Falha ao remover backup antigo "${entry.path}": ${String(error)}`,
            );
          }
        }
      } catch (error) {
        this.logger.warn(`Falha na poda de backups: ${String(error)}`);
      }
    })();
  }

  async restore(
    backupPath: string,
    targetPath?: string,
    options?: PatchApplyOptions,
  ): Promise<RestoreResult> {
    if (this.patchBusy) {
      return {
        ok: false,
        error: `Já existe uma operação de patch em andamento (${this.patchBusy.kind} em "${this.patchBusy.target}"). Aguarde a conclusão antes de tentar novamente.`,
        backupPath,
      };
    }
    const destKey = targetPath?.trim() || backupPath;
    this.patchBusy = { kind: 'restore', target: destKey };
    this.patchLog = [`Iniciando restauração de "${backupPath}"…`];
    try {
      const result = await this.restoreCore(backupPath, targetPath, options);
      this.pushPatchLog(
        result.ok
          ? `Concluído: ${result.restored?.length ?? 0} restaurado(s).`
          : `Falhou: ${result.error ?? 'ver log'}`,
      );
      this.lastPatchResult.set(result.targetPath ?? destKey, {
        kind: 'restore',
        result,
        at: new Date().toISOString(),
      });
      return result;
    } finally {
      this.patchBusy = null;
    }
  }

  private async restoreCore(
    backupPath: string,
    targetPath?: string,
    options?: PatchApplyOptions,
  ): Promise<RestoreResult> {
    const relToBase = relative(
      resolve(this.backupBaseDir),
      resolve(backupPath),
    );
    if (
      relToBase === '' ||
      relToBase.startsWith('..') ||
      isAbsolute(relToBase)
    ) {
      return {
        ok: false,
        error: `Backup "${backupPath}" está fora da pasta de backups gerenciada.`,
        backupPath,
      };
    }

    let info: BackupInfo | null = null;
    try {
      info = JSON.parse(
        await readFile(join(backupPath, BACKUP_META), 'utf8'),
      ) as BackupInfo;
    } catch {
      return {
        ok: false,
        error: `Backup sem metadados em "${backupPath}".`,
        backupPath,
      };
    }

    const dest = targetPath?.trim() || info.targetPath;
    if (!dest || !existsSync(dest)) {
      return {
        ok: false,
        error: `Pasta alvo "${dest}" não existe para restaurar o backup.`,
        backupPath,
      };
    }
    this.pushPatchLog(
      `Restaurando ${info.replaced.length} arquivo(s) em "${dest}"…`,
    );

    const restored: string[] = [];
    const removed: string[] = [];
    const failed: Array<{ relative: string; reason: string }> = [];

    for (const rel of info.replaced) {
      if (options?.skip && options.skip(rel.replace(/\//g, '\\'))) {
        continue;
      }
      const src = join(backupPath, rel);
      const destFile = join(dest, rel);
      try {
        if (!existsSync(src)) {
          failed.push({
            relative: rel,
            reason: 'arquivo não existe no backup',
          });
          continue;
        }
        await mkdir(dirname(destFile), { recursive: true });
        await cp(src, destFile, { force: true });
        restored.push(rel);
      } catch (error) {
        failed.push({ relative: rel, reason: String(error) });
      }
    }

    for (const rel of info.copied) {
      if (info.replaced.includes(rel)) {
        continue;
      }
      if (options?.skip && options.skip(rel.replace(/\//g, '\\'))) {
        continue;
      }
      const file = join(dest, rel);
      try {
        if (existsSync(file)) {
          await rm(file, { force: true });
          removed.push(rel);
        }
      } catch (error) {
        failed.push({ relative: rel, reason: String(error) });
      }
    }

    this.logger.log(
      `Restauração do backup "${backupPath}" em "${dest}": ` +
        `${restored.length} restaurado(s), ${removed.length} removido(s), ${failed.length} falha(s).`,
    );

    return {
      ok: failed.length === 0,
      backupPath,
      targetPath: dest,
      restored,
      removed,
      failed: failed.length > 0 ? failed : undefined,
    };
  }

  private async collectFiles(
    root: string,
  ): Promise<Array<{ source: string; relative: string; size: number }>> {
    const results: Array<{ source: string; relative: string; size: number }> =
      [];
    const pending = [root];

    while (pending.length > 0) {
      const current = pending.pop()!;
      let entries: Dirent[];
      try {
        entries = await readdir(current, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const entry of entries) {
        if (entry.name === '__MACOSX' || entry.name === '.DS_Store') {
          continue;
        }
        const full = join(current, entry.name);
        if (entry.isDirectory()) {
          pending.push(full);
        } else {
          let size = 0;
          try {
            size = (await stat(full)).size;
          } catch {
            /* mantém 0 */
          }
          results.push({
            source: full,
            relative: this.mapRelative(root, full),
            size,
          });
        }
      }
    }

    results.sort((a, b) => a.relative.localeCompare(b.relative));
    return results;
  }

  private mapRelative(root: string, file: string): string {
    let rel = relative(root, file).replace(/\//g, '\\');
    if (rel.toLowerCase().startsWith('bin\\')) {
      rel = rel.slice(4);
    }
    return rel;
  }
}

function sanitizeName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, '_');
}
