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
    const ip = (req.ip || (req.socket && (req.socket as any).remoteAddress) || '').toString().toLowerCase();
    // Normalize ::ffff: prefix
    const normalized = ip.replace(/^::ffff:/, '');
    if (normalized === '127.0.0.1' || normalized === '::1' || normalized === 'localhost') return true;
    // Also check remoteAddress directly
    const remote = ((req.socket as any)?.remoteAddress || '').toString().toLowerCase().replace(/^::ffff:/, '');
    if (remote === '127.0.0.1' || remote === '::1') return true;
    // Express may set req.hostname? fallback to remote
    return false;
  }

  @Get('detect')
  detect(@Req() req: Request) {
    const isLocal = this.isLocalRequest(req);
    return { isLocal, ip: req.ip, remoteAddress: (req.socket as any)?.remoteAddress || null };
  }

  @Get('list')
  list(@Query('path') rawPath?: string, @Query('mode') mode?: string) {
    const fileMode = mode === 'file';
    let target = (rawPath || '').trim();

    // Empty -> list drives
    if (!target) {
      try {
        const drives = this.listDrives();
        return { ok: true, path: '', parent: null, drives, entries: drives.map((d) => ({ name: d, isDirectory: true, path: d })) };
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
      const dirToList = stat.isDirectory() ? normalized : path.dirname(normalized);
      const dirStat = fs.statSync(dirToList);
      if (!dirStat.isDirectory()) {
        return { ok: false, error: `Não é um diretório: ${dirToList}` };
      }
      const parent = path.dirname(dirToList);
      const isRoot = parent === dirToList;
      const entries = fs.readdirSync(dirToList, { withFileTypes: true }).map((de) => {
        const full = path.join(dirToList, de.name);
        return { name: de.name, isDirectory: de.isDirectory(), path: full };
      });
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
    for (let c = 67; c <= 90; c++) { // C-Z
      const d = String.fromCharCode(c) + ':\\';
      try {
        if (fs.existsSync(d)) drives.push(d);
      } catch {}
    }
    if (fs.existsSync('C:\\')) drives.unshift('C:\\');
    return [...new Set(drives)];
  }
}
