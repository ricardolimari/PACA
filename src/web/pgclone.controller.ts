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
  PgCloneService,
  PG_CLONE_DEFAULT_PORT,
  type PgCloneCreds,
} from '../protheus/pg-clone.service';
import { SettingsRepository } from '../persistence';
import { sanitizeDbErrorMessage } from '../protheus/db-error-message';
import { resolveStagingKeep } from '../protheus/clone-artifacts';

/**
 * Réplica Postgres — pg_dump (-Fc) + pg_restore (DROP + CREATE + RESTORE).
 * Credenciais: explícitas na chamada ou salvas em Configurações
 * (`pgclone.host/port/user/password`); senha só via PGPASSWORD env,
 * nunca logada. A listagem (`psql -tAc`) usa a origem quando informada e,
 * sem ela, tenta `postgres` e depois `template1`; detecção de versão e
 * DROP/CREATE usam o banco de origem (mesmo servidor) — o clone exige a
 * origem. Sem banco de manutenção separado.
 *
 * - GET /api/dbclone/pg/databases?host=&user=&password=[&sourceDb=][&port=]
 *   (sourceDb opcional na listagem; obrigatório no clone)
 * - POST /api/dbclone/pg/clone: DUMP + RESTORE (fire-and-forget com polling
 *   em GET /api/dbclone/pg/status|log|last-result, padrão do RPO/SQL).
 *
 * Leitura liberada para viewer (GET exige só autenticação); POST exige
 * operador (mutação sob /api, via `requiredPermFor`).
 */
@Controller('api/dbclone/pg')
export class PgcloneController {
  private readonly logger = new Logger(PgcloneController.name);

  constructor(
    private readonly pgclone: PgCloneService,
    private readonly settings: SettingsRepository,
  ) {}

  private saved(key: string): string {
    return (this.settings.get(key) ?? '').trim();
  }

  private credsFrom(
    parts: Partial<Record<'host' | 'port' | 'user' | 'password', unknown>>,
  ): PgCloneCreds {
    const explicit = (v: unknown) => String(v ?? '').trim();
    const host = explicit(parts.host) || this.saved('pgclone.host');
    const user = explicit(parts.user) || this.saved('pgclone.user');
    const password =
      String(parts.password ?? '') || this.saved('pgclone.password');
    if (!host || !user || !password) {
      throw new BadRequestException(
        'Configure o acesso ao banco Postgres em Configurações (servidor, usuário e senha).',
      );
    }
    const rawPort = parts.port;
    const savedPort = this.saved('pgclone.port');
    const port =
      rawPort === undefined || rawPort === null || rawPort === ''
        ? savedPort !== ''
          ? Number(savedPort)
          : PG_CLONE_DEFAULT_PORT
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
    @Query('sourceDb') sourceDb?: string,
  ) {
    const creds = this.credsFrom({ host, port, user, password });
    const source = sourceDb?.trim() ?? '';
    try {
      const databases = await this.pgclone.listDatabases(creds, source);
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
    if (this.pgclone.isAnyBusy()) {
      return {
        ok: false,
        error:
          'Já existe um clone em andamento. Aguarde ele terminar antes de iniciar outro.',
        busyEnvironments: this.pgclone.getBusyEnvironments(),
      };
    }
    this.logger.log(
      `Clone Postgres solicitado: "${sourceDb}" -> "${destDb}" em "${creds.host}".`,
    );
    const clonePromise = this.pgclone.clone({
      sourceDb,
      destDb,
      creds,
      stagingDir,
      stagingKeep: resolveStagingKeep(
        body.stagingKeep,
        this.settings.get('pgclone.stagingKeep'),
      ),
      actor: actorFromRequest(req ?? {}),
    });
    clonePromise.catch((e) =>
      this.logger.error(`Clone pg em background falhou: ${String(e)}`),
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
        error:
          sanitizeDbErrorMessage(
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
      dumpPath: result?.dumpPath,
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
        busy: this.pgclone.isAnyBusy(),
        anyBusy: this.pgclone.isAnyBusy(),
        busyEnvironments: this.pgclone.getBusyEnvironments(),
      };
    }
    const s = this.pgclone.getCloneStatus(destDb);
    return { ok: true, destDb, ...s };
  }

  @Get('log')
  async log(@Query('destDb') destDb?: string) {
    if (!destDb) {
      throw new BadRequestException('Informe "destDb".');
    }
    return this.pgclone.cloneLog(destDb);
  }

  @Get('last-result')
  lastResult(@Query('destDb') destDb?: string) {
    if (!destDb) {
      throw new BadRequestException('Informe "destDb".');
    }
    const last = this.pgclone.getLastResult(destDb);
    if (!last) {
      return { ok: true, destDb, last: null };
    }
    return { ok: true, destDb, last };
  }
}
