import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Logger,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { actorFromRequest } from '../auth/current-user';
import {
  DbCloneService,
  type DbCloneCreds,
} from '../protheus/db-clone.service';
import { SettingsRepository } from '../persistence';
import { sanitizeDbErrorMessage } from '../protheus/db-error-message';
import { resolveStagingKeep } from '../protheus/clone-artifacts';

/**
 * Réplica SQL Server — fase backend (sem frontend, sem agendamento).
 * Credenciais: explícitas na chamada ou salvas em Configurações
 * (`dbclone.host/port/user/password`); senha nunca logada.
 *
 * - GET /api/dbclone/databases?host=&user=&password=[&port=]: lista bancos.
 * - POST /api/dbclone/clone: BACKUP + RESTORE com MOVE (fire-and-forget com
 *   polling em GET /api/dbclone/status|log|last-result, padrão do RPO).
 */
@Controller('api/dbclone')
export class DbcloneController {
  private readonly logger = new Logger(DbcloneController.name);

  constructor(
    private readonly dbclone: DbCloneService,
    private readonly settings: SettingsRepository,
  ) {}

  private saved(key: string): string {
    return (this.settings.get(key) ?? '').trim();
  }

  private credsFrom(
    parts: Partial<Record<'host' | 'port' | 'user' | 'password', unknown>>,
  ): DbCloneCreds {
    const explicit = (v: unknown) => String(v ?? '').trim();
    const host = explicit(parts.host) || this.saved('dbclone.host');
    const user = explicit(parts.user) || this.saved('dbclone.user');
    const password =
      String(parts.password ?? '') || this.saved('dbclone.password');
    if (!host || !user || !password) {
      throw new BadRequestException(
        'Configure o acesso ao banco SQL Server em Configurações (servidor, usuário e senha).',
      );
    }
    const rawPort = parts.port;
    const savedPort = this.saved('dbclone.port');
    const port =
      rawPort === undefined || rawPort === null || rawPort === ''
        ? savedPort !== ''
          ? Number(savedPort)
          : 1433
        : Number(rawPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new BadRequestException('Porta inválida (1-65535).');
    }
    return { host, port, user, password };
  }

  @Get('databases')
  async databases(
    @Query('host') host?: string,
    @Query('port') port?: string,
    @Query('user') user?: string,
    @Query('password') password?: string,
  ) {
    const creds = this.credsFrom({ host, port, user, password });
    try {
      const databases = await this.dbclone.listDatabases(creds);
      return { ok: true, databases };
    } catch (err) {
      return {
        ok: false,
        error: sanitizeDbErrorMessage(
          err instanceof Error ? err.message : String(err),
          creds.host,
          creds.port,
        ),
      };
    }
  }

  @Post('clone')
  async clone(
    @Body()
    body: {
      sourceDb?: string;
      destDb?: string;
      host?: string;
      port?: number | string;
      user?: string;
      password?: string;
      stagingDir?: string;
      stagingKeep?: number;
    },
    @Req() req?: Request,
  ) {
    const sourceDb = body.sourceDb?.trim();
    const destDb = body.destDb?.trim();
    if (!sourceDb) throw new BadRequestException('Informe "sourceDb".');
    if (!destDb) throw new BadRequestException('Informe "destDb".');
    const creds = this.credsFrom(body);
    const stagingDir = body.stagingDir?.trim() || undefined;
    if (this.dbclone.isAnyBusy()) {
      return {
        ok: false,
        error:
          'Já existe um clone em andamento. Aguarde ele terminar antes de iniciar outro.',
        busyEnvironments: this.dbclone.getBusyEnvironments(),
      };
    }
    this.logger.log(
      `Clone SQL solicitado: "${sourceDb}" -> "${destDb}" em "${creds.host}".`,
    );
    const clonePromise = this.dbclone.clone({
      sourceDb,
      destDb,
      creds,
      stagingDir,
      stagingKeep: resolveStagingKeep(
        body.stagingKeep,
        this.settings.get('dbclone.stagingKeep'),
      ),
      actor: actorFromRequest(req ?? {}),
    });
    clonePromise.catch((e) =>
      this.logger.error(`Clone em background falhou: ${String(e)}`),
    );
    const timeoutPromise = new Promise<{ timeout: true }>((resolve) =>
      setTimeout(() => resolve({ timeout: true }), 8000),
    );
    const raced = await Promise.race([clonePromise, timeoutPromise]);
    if (raced && typeof raced === 'object' && 'timeout' in raced) {
      return {
        ok: true,
        started: true,
        sourceDb,
        destDb,
        message: 'Clone iniciado. Acompanhe o progresso pelo log (polling).',
      };
    }
    const result = raced;
    if (result && !result.ok) {
      return {
        ok: false,
        error: sanitizeDbErrorMessage(
          result.error || 'Falha no clone.',
          creds.host,
          creds.port,
        ),
        log: result.log,
        stamp: result.stamp,
      };
    }
    return {
      ok: true,
      sourceDb,
      destDb,
      backupPath: result?.backupPath,
      stamp: result?.stamp,
      log: result?.log,
      message: 'Clone concluído.',
    };
  }

  @Get('status')
  status(@Query('destDb') destDb?: string) {
    if (!destDb) {
      return {
        ok: true,
        busy: this.dbclone.isAnyBusy(),
        anyBusy: this.dbclone.isAnyBusy(),
        busyEnvironments: this.dbclone.getBusyEnvironments(),
      };
    }
    const s = this.dbclone.getCloneStatus(destDb);
    return { ok: true, destDb, ...s };
  }

  @Get('log')
  async log(@Query('destDb') destDb?: string) {
    if (!destDb) {
      throw new BadRequestException('Informe "destDb".');
    }
    return this.dbclone.cloneLog(destDb);
  }

  @Get('last-result')
  lastResult(@Query('destDb') destDb?: string) {
    if (!destDb) {
      throw new BadRequestException('Informe "destDb".');
    }
    const last = this.dbclone.getLastResult(destDb);
    if (!last) {
      return { ok: true, destDb, last: null };
    }
    return { ok: true, destDb, last };
  }
}
