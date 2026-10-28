import { Controller, Get, Query, Req, Logger } from '@nestjs/common';
import type { Request } from 'express';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execSync } from 'node:child_process';

@Controller('api/fs')
export class FsController {
  private readonly logger = new Logger(FsController.name);

  private isLocalRequest(req: Request): boolean {
    // Nest/Express req.ip may be ::ffff:127.0.0.1, 127.0.0.1, ::1, localhost
    const ip = (
      req.ip ||
      (req.socket && (req.socket as any).remoteAddress) ||
      ''
    )
      .toString()
      .toLowerCase();
    // Normalize ::ffff: prefix
    const normalized = ip.replace(/^::ffff:/, '');
    if (
      normalized === '127.0.0.1' ||
      normalized === '::1' ||
      normalized === 'localhost'
    )
      return true;
    // Also check remoteAddress directly
    const remote = ((req.socket as any)?.remoteAddress || '')
      .toString()
      .toLowerCase()
      .replace(/^::ffff:/, '');
    if (remote === '127.0.0.1' || remote === '::1') return true;
    // Express may set req.hostname? fallback to remote
    return false;
  }

  @Get('detect')
  detect(@Req() req: Request) {
    const isLocal = this.isLocalRequest(req);
    return {
      isLocal,
      ip: req.ip,
      remoteAddress: (req.socket as any)?.remoteAddress || null,
    };
  }

  @Get('list')
  list(@Query('path') rawPath?: string, @Query('mode') mode?: string) {
    const fileMode = mode === 'file';
    const target = (rawPath || '').trim();

    // Empty -> list drives
    if (!target) {
      try {
        const drives = this.listDrives();
        return {
          ok: true,
          path: '',
          parent: null,
          drives,
          entries: drives.map((d) => {
            let accessible = true;
            let blockedReason: string | null = null;
            try {
              fs.accessSync(d, fs.constants.R_OK);
            } catch (err: any) {
              const code = err && err.code ? String(err.code) : '';
              if (
                code === 'EACCES' ||
                code === 'EPERM' ||
                /access.*denied/i.test(String(err.message || ''))
              ) {
                accessible = false;
                blockedReason = 'Sem permissão de acesso';
              } else {
                accessible = false;
                blockedReason = 'Sem permissão de acesso';
              }
            }
            return {
              name: d,
              isDirectory: true,
              path: d,
              accessible,
              blockedReason,
            };
          }),
        };
      } catch (e: any) {
        return { ok: false, error: e.message || 'Falha ao listar unidades' };
      }
    }

    // Normalize path
    try {
      // Resolve to absolute, prevent weird cases but not overly restrictive
      const normalized = path.resolve(target);
      if (!fs.existsSync(normalized)) {
        return { ok: false, error: `Caminho não encontrado: ${target}` };
      }
      const stat = fs.statSync(normalized);
      // If file and fileMode, return its parent dir? For simplicity if target is file, just return parent listing
      const dirToList = stat.isDirectory()
        ? normalized
        : path.dirname(normalized);
      const dirStat = fs.statSync(dirToList);
      if (!dirStat.isDirectory()) {
        return { ok: false, error: `Não é um diretório: ${dirToList}` };
      }
      const parent = path.dirname(dirToList);
      const isRoot = parent === dirToList;
      const rawEntries = fs.readdirSync(dirToList, { withFileTypes: true });
      const entries = rawEntries.map((de) => {
        const full = path.join(dirToList, de.name);
        const isDirectory = de.isDirectory();
        let accessible = true;
        let blockedReason: string | null = null;
        if (isDirectory) {
          try {
            // Tenta listar a pasta para verificar permissão real de leitura.
            // accessSync sozinho não detecta EPERM de scandir em alguns ACLs (ex.: deny SYSTEM).
            fs.readdirSync(full);
          } catch (err: any) {
            const code = err && err.code ? String(err.code) : '';
            if (
              code === 'EACCES' ||
              code === 'EPERM' ||
              /access.*denied|operation not permitted/i.test(
                String(err.message || ''),
              )
            ) {
              accessible = false;
              blockedReason = 'Sem permissão de acesso';
            } else {
              // Qualquer falha de acesso em pasta é tratada como bloqueada para visibilidade,
              // sem tentar contornar permissão — apenas indica o bloqueio.
              accessible = false;
              blockedReason = 'Sem permissão de acesso';
              this.logger.debug(`Acesso negado para "${full}": ${err.message}`);
            }
          }
        }
        return {
          name: de.name,
          isDirectory,
          path: full,
          accessible,
          blockedReason,
        };
      });
      // Pastas de perfil de usuário podem ser ocultadas da enumeração quando o serviço
      // roda como LocalSystem (ex.: OneDrive em C:\Users\<usuario>). Se o diretório
      // listado é um perfil de usuário, verifica explicitamente por OneDrive e outras
      // pastas comuns que existam mas foram omitidas pelo readdir, e as adiciona como
      // bloqueadas/visíveis sem tentar contornar a permissão.
      try {
        const lower = dirToList.toLowerCase();
        const isUserProfile =
          /^c:\\users\\[^\\]+$/i.test(dirToList) ||
          (lower.endsWith('\\users') === false &&
            /^c:\\users\\/i.test(lower) &&
            dirToList.split(path.sep).length === 3);
        // Heurística simples: se dirToList é C:\Users\<nome>, checa OneDrive
        if (/^C:\\Users\\[^\\]+$/i.test(dirToList)) {
          const hiddenCandidates = [
            'OneDrive',
            'OneDrive - TOTVS',
            'Documentos',
            'Desktop',
            'Downloads',
          ];
          for (const cand of hiddenCandidates) {
            const candPath = path.join(dirToList, cand);
            const existing = entries.find(
              (e) => e.name.toLowerCase() === cand.toLowerCase(),
            );
            if (existing) {
              // OneDrive pode aparecer como arquivo (isDirectory=false) para LocalSystem devido a reparse point;
              // para o navegador em modo pasta, force isDirectory=true para que apareça na lista.
              if (!existing.isDirectory) {
                existing.isDirectory = true;
                // Reavalia acessibilidade já que agora será exibido em modo pasta
                try {
                  fs.readdirSync(candPath);
                  existing.accessible = true;
                  existing.blockedReason = null;
                } catch {
                  existing.accessible = false;
                  existing.blockedReason = 'Sem permissão de acesso';
                }
              }
              continue;
            }
            try {
              if (fs.existsSync(candPath)) {
                // Se existe mas não apareceu no readdir, foi ocultada por permissão/listagem
                let candAccessible = true;
                try {
                  fs.readdirSync(candPath);
                } catch {
                  candAccessible = false;
                }
                entries.push({
                  name: cand,
                  isDirectory: true,
                  path: candPath,
                  accessible: candAccessible,
                  blockedReason: candAccessible
                    ? null
                    : 'Sem permissão de acesso',
                });
              }
            } catch {}
          }
        }
      } catch {}
      // Filter for mode
      let filtered = entries;
      if (!fileMode) {
        // folder mode: only directories
        filtered = entries.filter((e) => e.isDirectory);
      }
      // Sort dirs first, then files, alphabetical
      filtered.sort((a, b) => {
        if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
        return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
      });

      return {
        ok: true,
        path: dirToList,
        parent: isRoot ? null : parent,
        entries: filtered,
      };
    } catch (e: any) {
      this.logger.warn(`fs/list falhou para "${target}": ${e.message}`);
      return { ok: false, error: e.message || 'Falha ao listar diretório' };
    }
  }

  private listDrives(): string[] {
    // Windows: wmic logicaldisk get name
    try {
      const out = execSync('wmic logicaldisk get name', { encoding: 'utf8' });
      const drives = out
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => /^[A-Z]:$/i.test(l))
        .map((d) => d.toUpperCase() + '\\');
      if (drives.length) return drives;
    } catch {
      // fallback
    }
    // Fallback: probe A-Z
    const drives: string[] = [];
    for (let c = 67; c <= 90; c++) {
      // C-Z
      const d = String.fromCharCode(c) + ':\\';
      try {
        if (fs.existsSync(d)) drives.push(d);
      } catch {}
    }
    if (fs.existsSync('C:\\')) drives.unshift('C:\\');
    return [...new Set(drives)];
  }
}
