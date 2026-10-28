import { Injectable, Logger } from '@nestjs/common';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { AuditLogService, SettingsRepository } from '../persistence';

const execFileAsync = promisify(execFile);

export const GIT_NOT_INSTALLED_MSG = 'Git não instalado no servidor.';

export interface GitSettings {
  repoUrl: string;
  branch: string;
  localPath: string;
}

export interface GitPullResult {
  ok: boolean;
  error?: string;
  /** Saída combinada do `git pull` (cortada). */
  output?: string;
  /** Arquivos do último commit trazido (melhor esforço). */
  files?: string[];
  /** Hash curto do HEAD após o pull. */
  commit?: string;
}

/**
 * Base Git — mínimo viável (MVP).
 *
 * Limitações documentadas desta fase:
 * - Não faz `git clone`: o repositório precisa já existir em `localPath`
 *   (clonado manualmente com as credenciais do servidor). Só executa pull.
 * - Sem gestão de credenciais: usa as credenciais já armazenadas no servidor
 *   (credential manager / chave SSH da conta do serviço).
 * - Lista de arquivos alterados é o `git log --name-only` do HEAD após o
 *   pull (melhor esforço); não há diff contra o RPO nem comparação com o
 *   último deploy — o botão "Comparar" da UI reaproveita o comparador de
 *   fontes por upload quando preciso.
 * - Uma operação por vez (trava própria); pull não compete com deploy/RPO.
 */
@Injectable()
export class GitService {
  private readonly logger = new Logger(GitService.name);
  private busy = false;

  constructor(
    private readonly settings: SettingsRepository,
    private readonly audit: AuditLogService,
  ) {}

  getSettings(): GitSettings {
    return {
      repoUrl: this.settings.get('git.repoUrl') ?? '',
      branch: this.settings.get('git.branch') ?? '',
      localPath: this.settings.get('git.localPath') ?? '',
    };
  }

  saveSettings(patch: Partial<GitSettings>): GitSettings {
    const current = this.getSettings();
    const next: GitSettings = {
      repoUrl: patch.repoUrl?.trim() ?? current.repoUrl,
      branch: patch.branch?.trim() ?? current.branch,
      localPath: patch.localPath?.trim() ?? current.localPath,
    };
    this.settings.set('git.repoUrl', next.repoUrl);
    this.settings.set('git.branch', next.branch);
    this.settings.set('git.localPath', next.localPath);
    return next;
  }

  isBusy(): boolean {
    return this.busy;
  }

  async gitAvailable(): Promise<{ installed: boolean; version?: string }> {
    try {
      const { stdout } = await execFileAsync('git', ['--version'], {
        timeout: 15000,
      });
      return { installed: true, version: String(stdout ?? '').trim() };
    } catch {
      return { installed: false };
    }
  }

  async pull(actor = 'web-ui'): Promise<GitPullResult> {
    if (this.busy) {
      return {
        ok: false,
        error:
          'Já existe uma operação Git em andamento. Aguarde ela terminar antes de tentar novamente.',
      };
    }
    const { installed } = await this.gitAvailable();
    if (!installed) {
      return { ok: false, error: GIT_NOT_INSTALLED_MSG };
    }
    const { localPath, branch } = this.getSettings();
    if (!localPath) {
      return {
        ok: false,
        error:
          'Pasta local do repositório não configurada. Informe "localPath" antes de puxar.',
      };
    }
    if (!existsSync(localPath)) {
      return {
        ok: false,
        error: `A pasta local "${localPath}" não existe no servidor.`,
      };
    }
    this.busy = true;
    try {
      return await this.pullLocked(localPath, branch.trim(), actor);
    } finally {
      this.busy = false;
    }
  }

  private async pullLocked(
    localPath: string,
    branch: string,
    actor: string,
  ): Promise<GitPullResult> {
    this.logger.log(
      `Git pull solicitado em "${localPath}"${branch ? ` (branch ${branch})` : ''}.`,
    );
    let output: string;
    try {
      const args = branch ? ['pull', 'origin', branch] : ['pull'];
      const { stdout, stderr } = await execFileAsync('git', args, {
        cwd: localPath,
        timeout: 5 * 60 * 1000,
        maxBuffer: 10 * 1024 * 1024,
      });
      output = `${String(stdout ?? '')}\n${String(stderr ?? '')}`.trim();
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      this.logger.warn(`Git pull falhou em "${localPath}": ${message}`);
      this.audit.record({
        actor,
        action: 'Atualização Git',
        target: localPath,
        result: 'failure',
        detail: { branch: branch || undefined, error: message.slice(0, 500) },
      });
      return {
        ok: false,
        error: `Falha no git pull: ${message.slice(0, 500)}`,
      };
    }
    const files = await this.changedFiles(localPath);
    const commit = await this.headShort(localPath);
    const result: GitPullResult = {
      ok: true,
      output: output.slice(-4000) || '(sem saída)',
      files,
      commit,
    };
    this.audit.record({
      actor,
      action: 'Atualização Git',
      target: localPath,
      result: 'success',
      detail: {
        branch: branch || undefined,
        commit,
        files: files.length,
      },
    });
    return result;
  }

  private async changedFiles(localPath: string): Promise<string[]> {
    try {
      const { stdout } = await execFileAsync(
        'git',
        ['log', '-1', '--name-only', '--pretty=format:'],
        { cwd: localPath, timeout: 15000 },
      );
      return String(stdout ?? '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  private async headShort(localPath: string): Promise<string | undefined> {
    try {
      const { stdout } = await execFileAsync(
        'git',
        ['rev-parse', '--short', 'HEAD'],
        {
          cwd: localPath,
          timeout: 15000,
        },
      );
      return String(stdout ?? '').trim() || undefined;
    } catch {
      return undefined;
    }
  }
}
