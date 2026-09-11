import {
  Body,
  Controller,
  Get,
  Logger,
  Post,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { actorFromRequest } from '../auth/current-user';
import { GitService } from '../protheus/git.service';

/**
 * Base Git (MVP): configura pasta local + branch e executa `git pull`.
 * Ver limitações em `GitService`. Leitura exige só autenticação; pull e
 * salvamento exigem operador (mapa central: POST sob /api).
 */
@Controller('api/git')
export class GitController {
  private readonly logger = new Logger(GitController.name);

  constructor(private readonly git: GitService) {}

  @Get('status')
  async status() {
    const settings = this.git.getSettings();
    const { installed, version } = await this.git.gitAvailable();
    return {
      ok: true,
      installed,
      version,
      busy: this.git.isBusy(),
      settings,
      hint: installed
        ? undefined
        : 'Git não instalado no servidor.',
    };
  }

  @Post('settings')
  saveSettings(
    @Body() body: { repoUrl?: string; branch?: string; localPath?: string },
  ) {
    const settings = this.git.saveSettings({
      repoUrl: body.repoUrl,
      branch: body.branch,
      localPath: body.localPath,
    });
    this.logger.log(
      `Configuração Git salva: pasta "${settings.localPath}" branch "${settings.branch || '(padrão)'}".`,
    );
    return { ok: true, settings };
  }

  @Post('pull')
  async pull(@Req() req?: Request) {
    if (this.git.isBusy()) {
      return {
        ok: false,
        error:
          'Já existe uma operação Git em andamento. Aguarde ela terminar antes de tentar novamente.',
      };
    }
    this.logger.log('Git pull solicitado pela interface.');
    const result = await this.git.pull(actorFromRequest(req ?? {}));
    if (!result.ok) {
      return { ok: false, error: result.error ?? 'Falha no git pull.' };
    }
    return {
      ok: true,
      output: result.output,
      files: result.files,
      commit: result.commit,
      message:
        result.files && result.files.length > 0
          ? `Pull concluído (${result.files.length} arquivo(s) no último commit).`
          : 'Pull concluído (nada novo no último commit).',
    };
  }
}
