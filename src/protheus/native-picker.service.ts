import { Injectable, Logger } from '@nestjs/common';
import { execFile } from 'node:child_process';
import { access, mkdir, readFile, rm } from 'node:fs/promises';
import { constants, existsSync } from 'node:fs';
import { join } from 'node:path';
import { pacaConfig } from '../config/paca.config';

export interface PickResult {
  ok: boolean;
  native: boolean;
  cancelled: boolean;
  path?: string;
  error?: string;
}

@Injectable()
export class NativePickerService {
  private readonly logger = new Logger(NativePickerService.name);
  private readonly scriptPath = join(
    __dirname,
    '..',
    '..',
    'scripts',
    'pick.native.ps1',
  );

  async pick(
    mode: 'folder' | 'file',
    startPath?: string,
    multi = false,
  ): Promise<PickResult> {
    try {
      await access(this.scriptPath, constants.F_OK);
    } catch {
      return {
        ok: false,
        native: false,
        cancelled: false,
        error: `Script do seletor nativo ausente: ${this.scriptPath}`,
      };
    }

    const pickersDir = join(pacaConfig.dataDir, 'pickers');
    await mkdir(pickersDir, { recursive: true });
    const outFile = join(pickersDir, `pick-${process.pid}-${Date.now()}.txt`);

    const args = [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      this.scriptPath,
      '-Mode',
      mode,
      '-OutFile',
      outFile,
    ];
    if (startPath?.trim()) {
      args.push('-StartPath', startPath.trim());
    }
    if (multi) {
      args.push('-Multi');
    }

    const exitCode = await new Promise<number>((resolve) => {
      execFile(
        'powershell.exe',
        args,
        { timeout: 15_000, windowsHide: true },
        (error) => {
          const code =
            error &&
            typeof (error as NodeJS.ErrnoException & { code?: number }).code ===
              'number'
              ? (error as NodeJS.ErrnoException & { code?: number }).code!
              : error
                ? 1
                : 0;
          resolve(code);
        },
      );
    });

    if (exitCode !== 0) {
      const msg =
        exitCode === 3
          ? 'Nenhuma sessão de usuário interativa ativa no servidor (use o navegador de pastas do painel).'
          : `Falha ao iniciar o seletor nativo (código ${exitCode}). Use o navegador de pastas do painel.`;
      this.logger.warn(msg);
      return { ok: false, native: false, cancelled: false, error: msg };
    }

    const deadline = Date.now() + 120_000;
    let content: string | null = null;
    while (Date.now() < deadline && content === null) {
      if (existsSync(outFile)) {
        content = await readFile(outFile, 'utf8').catch(() => null);
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 400));
    }

    void rm(outFile, { force: true }).catch(() => undefined);

    if (content === null) {
      return {
        ok: false,
        native: true,
        cancelled: false,
        error: 'Tempo esgotado aguardando a seleção.',
      };
    }

    const path = content.trim();
    return {
      ok: true,
      native: true,
      cancelled: path.length === 0,
      path: path.length > 0 ? path : undefined,
    };
  }
}
