import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { readdir, readFile, stat, unlink } from 'node:fs/promises';
import { basename, dirname, resolve, sep } from 'node:path';
import * as iconv from 'iconv-lite';
import { ScService } from './sc.service';
import { AuditLogService } from '../persistence';

export type SvcLogTarget = 'logs' | 'tsk';

export interface SvcLogFile {
  name: string;
  size: number;
  mtime: string;
}

export interface SvcLogFolder {
  service: string;
  folder: string;
  binaryPathName: string | null;
}

export interface SvcLogPreview {
  files: SvcLogFile[];
  count: number;
  bytes: number;
}

export interface SvcLogCleanupOptions {
  /** Só estes arquivos (nomes) entre os dos alvos; ausente = todos. */
  files?: string[];
  /**
   * Parar o serviço antes de apagar e religá-lo depois. O appserver mantém `console.log` e `*.log`
   * abertos e o Windows não deixa apagar arquivo em uso (EBUSY): sem parar, a limpeza não funciona.
   */
  restart?: boolean;
}

export interface SvcLogCleanupResult extends SvcLogPreview {
  folder: string;
  removed: string[];
  /** Arquivos que não foi possível apagar (ex.: em uso) e o motivo. */
  failed: Array<{ name: string; error: string }>;
  /** O serviço foi parado e religado pela limpeza. */
  restarted: boolean;
  restartError?: string;
}

const VALID_TARGETS: SvcLogTarget[] = ['logs', 'tsk'];

function isLogName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.endsWith('.log') || lower === 'console.log';
}

function isTskName(name: string): boolean {
  return name.toLowerCase().endsWith('.tsk');
}

function matchesTargets(name: string, targets: SvcLogTarget[]): boolean {
  return (
    (targets.includes('logs') && isLogName(name)) ||
    (targets.includes('tsk') && isTskName(name))
  );
}

/**
 * Extrai o caminho do executável de um BINARY_PATH_NAME bruto do `sc qc`,
 * descartando aspas e argumentos (`-service`, `-config:...`, etc.).
 */
export function extractBinaryPath(raw: string): string | null {
  const input = String(raw ?? '').trim();
  if (!input) {
    return null;
  }
  const quoted = input.match(/"([^"]+)"/);
  if (quoted) {
    return quoted[1].trim() || null;
  }
  const token = input.split(/\s+/)[0]?.trim();
  return token || null;
}

/**
 * Extrai um caminho de `.ini` passado como argumento do binário
 * (`-config:C:\...`, `-ini=C:\...`, etc.), quando houver.
 */
export function extractConfigArg(raw: string): string | null {
  const input = String(raw ?? '').replace(/"/g, '');
  const match = input.match(/-(?:config|ini|cfg)[:=]\s*([^\s]+)/i);
  if (!match) {
    return null;
  }
  const value = match[1].trim().replace(/[,;]+$/, '');
  return value || null;
}

/**
 * Logs de serviço + limpeza (logs e TSK).
 *
 * Localiza a pasta do serviço via `sc qc <serviço>` (BINARY_PATH_NAME do
 * binário, mais eventual `-config:` apontando para o .ini) e lista os
 * arquivos de log da pasta do appserver (`*.LOG`, `console.log`).
 * A limpeza apaga `*.LOG` (alvo `logs`) e/ou `*.TSK` (alvo `tsk`, padrão
 * DeskFlow), sempre confinada à pasta resolvida — nunca fora dela.
 */
@Injectable()
export class SvcLogsService {
  private readonly logger = new Logger(SvcLogsService.name);

  constructor(
    private readonly sc: ScService,
    private readonly audit: AuditLogService,
  ) {}

  /** Resolve a pasta do serviço via sc PathName/binário. */
  async resolveFolder(service: string): Promise<SvcLogFolder> {
    const name = String(service ?? '').trim();
    if (!name) {
      throw new BadRequestException('Informe "service".');
    }
    const raw = await this.sc.binaryPathName(name);
    if (!raw) {
      throw new NotFoundException(
        `Serviço "${name}" não encontrado (sc qc sem BINARY_PATH_NAME).`,
      );
    }
    const binary = extractBinaryPath(raw);
    if (!binary) {
      throw new NotFoundException(
        `Não foi possível determinar o binário do serviço "${name}".`,
      );
    }
    const configArg = extractConfigArg(raw);
    const folder = dirname(binary);
    if (!folder || folder === '.' || folder === binary) {
      throw new NotFoundException(
        `Não foi possível determinar a pasta do serviço "${name}".`,
      );
    }
    return { service: name, folder, binaryPathName: raw };
  }

  /** Pastas candidatas: pasta do binário + pasta do .ini de `-config:`. */
  private async candidateFolders(
    service: string,
  ): Promise<SvcLogFolder & { folders: string[] }> {
    const resolved = await this.resolveFolder(service);
    const folders = [resolved.folder];
    const configArg = extractConfigArg(resolved.binaryPathName ?? '');
    if (configArg) {
      const configDir = dirname(configArg);
      if (
        configDir &&
        configDir !== '.' &&
        configDir.toLowerCase() !== resolved.folder.toLowerCase()
      ) {
        folders.push(configDir);
      }
    }
    return { ...resolved, folders };
  }

  /** Lista `*.LOG` + `console.log` das pastas do serviço. */
  async list(
    service: string,
  ): Promise<{ folder: string; files: SvcLogFile[] }> {
    const { folder, folders } = await this.candidateFolders(service);
    const seen = new Map<string, SvcLogFile>();
    for (const dir of folders) {
      let entries: string[];
      try {
        entries = await readdir(dir);
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!isLogName(entry)) {
          continue;
        }
        const key = entry.toLowerCase();
        if (seen.has(key)) {
          continue;
        }
        try {
          const info = await stat(resolve(dir, entry));
          if (!info.isFile()) {
            continue;
          }
          seen.set(key, {
            name: entry,
            size: info.size,
            mtime: info.mtime.toISOString(),
          });
        } catch {
          continue;
        }
      }
    }
    const files = [...seen.values()].sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    return { folder, files };
  }

  /**
   * Resolve o caminho absoluto de um arquivo confinado à pasta do serviço.
   * Rejeita path traversal (400 quando fora da pasta).
   */
  async resolveFile(service: string, file: string): Promise<string> {
    const { folder, folders } = await this.candidateFolders(service);
    const name = String(file ?? '').trim();
    if (!name || name === '.' || name === '..') {
      throw new BadRequestException('Informe "file".');
    }
    if (/[\\/]/.test(name) || name.includes('..')) {
      throw new BadRequestException(
        `Arquivo fora da pasta do serviço: "${file}".`,
      );
    }
    for (const dir of folders) {
      const abs = resolve(dir, name);
      const base = resolve(dir);
      if (abs !== base && !abs.startsWith(base + sep)) {
        continue;
      }
      // Confere o nome real no disco (FS Windows é case-insensitive).
      let entries: string[];
      try {
        entries = await readdir(dir);
      } catch {
        continue;
      }
      const actual = entries.find(
        (e) => e.toLowerCase() === name.toLowerCase(),
      );
      if (!actual) {
        continue;
      }
      const absActual = resolve(dir, actual);
      try {
        const info = await stat(absActual);
        if (!info.isFile()) {
          continue;
        }
      } catch {
        continue;
      }
      return absActual;
    }
    // Distingue "fora da pasta" de "não existe": sem separador e sem `..`
    // que chegou até aqui é arquivo inexistente.
    if (!/[\\/]/.test(name) && !name.includes('..')) {
      throw new NotFoundException(`Arquivo "${name}" não encontrado.`);
    }
    throw new BadRequestException(
      `Arquivo fora da pasta do serviço: "${file}".`,
    );
  }

  /** Lê as últimas N linhas do arquivo (decode CP1252, cobre ANSI/UTF-8 ASCII). */
  async tail(
    service: string,
    file: string,
    lines = 200,
  ): Promise<{ folder: string; file: string; lines: string[]; total: number }> {
    const abs = await this.resolveFile(service, file);
    const count = Number.isFinite(lines)
      ? Math.max(1, Math.min(2000, Math.floor(lines)))
      : 200;
    const buffer = await readFile(abs);
    const text = iconv.decode(buffer, 'cp1252');
    const all = text.split(/\r?\n/);
    // Remove última linha vazia de trailing newline sem contar como linha.
    if (all.length > 0 && all[all.length - 1] === '') {
      all.pop();
    }
    return {
      folder: dirname(abs),
      file: basename(abs),
      lines: all.slice(-count),
      total: all.length,
    };
  }

  validateTargets(raw: unknown): SvcLogTarget[] {
    const list = Array.isArray(raw) ? raw : [];
    const targets = list
      .map((t) =>
        String(t ?? '')
          .trim()
          .toLowerCase(),
      )
      .filter((t): t is SvcLogTarget =>
        (VALID_TARGETS as string[]).includes(t),
      );
    if (targets.length === 0) {
      throw new BadRequestException(
        'Informe "alvos" com ao menos um de: logs, tsk.',
      );
    }
    return [...new Set(targets)];
  }

  /** Prévia seca: quais arquivos/bytes seriam removidos (não apaga nada). */
  async preview(
    service: string,
    targets: SvcLogTarget[],
  ): Promise<SvcLogPreview & { folder: string; serviceRunning: boolean }> {
    const { folder, folders } = await this.candidateFolders(service);
    const query = await this.sc.query(String(service ?? '').trim());
    const serviceRunning = query.found && query.state === 'RUNNING';
    const files: SvcLogFile[] = [];
    for (const dir of folders) {
      let entries: string[];
      try {
        entries = await readdir(dir);
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!matchesTargets(entry, targets)) {
          continue;
        }
        try {
          const info = await stat(resolve(dir, entry));
          if (!info.isFile()) {
            continue;
          }
          files.push({
            name: entry,
            size: info.size,
            mtime: info.mtime.toISOString(),
          });
        } catch {
          continue;
        }
      }
    }
    files.sort((a, b) => a.name.localeCompare(b.name));
    return {
      folder,
      files,
      count: files.length,
      bytes: files.reduce((sum, f) => sum + f.size, 0),
      serviceRunning,
    };
  }

  /**
   * Limpeza real: apaga só os alvos (`*.LOG`/`console.log` e/ou `*.TSK`)
   * dentro da pasta do serviço, com auditoria (actor).
   */
  async cleanup(
    service: string,
    targets: SvcLogTarget[],
    actor = 'web-ui',
    opts: SvcLogCleanupOptions = {},
  ): Promise<SvcLogCleanupResult> {
    const name = String(service ?? '').trim();
    const { folder, folders } = await this.candidateFolders(name);
    const removed: SvcLogFile[] = [];
    const failed: Array<{ name: string; error: string }> = [];
    let bytes = 0;
    const wanted = Array.isArray(opts.files)
      ? new Set(
          opts.files
            .map((f) =>
              String(f ?? '')
                .trim()
                .toLowerCase(),
            )
            .filter(Boolean),
        )
      : null;
    // Serviço rodando segura os logs abertos: para antes de apagar e religa no fim (mesmo se algo falhar).
    let stoppedByUs = false;
    if (opts.restart) {
      const query = await this.sc.query(name);
      if (query.found && query.state === 'RUNNING') {
        await this.sc.stop(name);
        stoppedByUs = true;
      }
    }
    let restartError: string | undefined;
    try {
      for (const dir of folders) {
        let entries: string[];
        try {
          entries = await readdir(dir);
        } catch {
          continue;
        }
        for (const entry of entries) {
          if (!matchesTargets(entry, targets)) {
            continue;
          }
          if (wanted && !wanted.has(entry.toLowerCase())) {
            continue;
          }
          const abs = resolve(dir, entry);
          const base = resolve(dir);
          if (abs === base || !abs.startsWith(base + sep)) {
            continue;
          }
          try {
            const info = await stat(abs);
            if (!info.isFile()) {
              continue;
            }
            await unlink(abs);
            removed.push({
              name: entry,
              size: info.size,
              mtime: info.mtime.toISOString(),
            });
            bytes += info.size;
          } catch (error) {
            this.logger.warn(`Falha ao apagar "${abs}": ${String(error)}`);
            failed.push({
              name: entry,
              error: /EBUSY|EPERM|EACCES/i.test(String(error))
                ? 'arquivo em uso (o serviço está rodando)'
                : String(error instanceof Error ? error.message : error),
            });
          }
        }
      }
    } finally {
      if (stoppedByUs) {
        try {
          await this.sc.start(name);
        } catch (error) {
          restartError = String(error instanceof Error ? error.message : error);
          this.logger.error(`Não consegui religar "${name}": ${restartError}`);
        }
      }
    }
    this.logger.log(
      `Limpeza de logs do serviço "${name}" por "${actor}": ${removed.length} arquivo(s) (${bytes} bytes).`,
    );
    this.audit.record({
      actor,
      action: 'Limpeza de logs',
      target: name,
      result: 'success',
      detail: {
        folder,
        targets,
        removed: removed.map((f) => f.name),
        count: removed.length,
        bytes,
        ...(failed.length ? { failed } : {}),
        ...(stoppedByUs ? { serviceRestarted: !restartError } : {}),
      },
    });
    return {
      folder,
      files: removed,
      count: removed.length,
      bytes,
      removed: removed.map((f) => f.name),
      failed,
      restarted: stoppedByUs && !restartError,
      ...(restartError ? { restartError } : {}),
    };
  }
}
