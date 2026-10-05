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
  normalizeOracleServiceKind,
  OracleCloneService,
  ORACLE_CLONE_DEFAULT_PORT,
  ORACLE_CLONE_DEFAULT_SERVICE,
  type OracleCloneCreds,
} from '../protheus/oracle-clone.service';
import { SettingsRepository } from '../persistence';
import { sanitizeDbErrorMessage } from '../protheus/db-error-message';
import { resolveStagingKeep } from '../protheus/clone-artifacts';

/**
 * Réplica Oracle — Data Pump (`expdp` schemas + `impdp` remap_schema, com
 * DROP USER CASCADE + CREATE do destino).
 * Credenciais: explícitas na chamada ou salvas em Configurações
 * (`oracleclone.host/port/service/user/password`); senha via stdin/parfile,
 * nunca em argv, log ou auditoria.
 *
 * - GET /api/dbclone/oracle/databases?host=&service=&user=&password=[&port=]
 * - POST /api/dbclone/oracle/clone: EXPORT + IMPORT (fire-and-forget com
 *   polling em GET /api/dbclone/oracle/status|log|last-result, padrão do RPO).
 *
 * Leitura liberada para viewer (GET exige só autenticação); POST exige
 * operador (mutação sob /api, via `requiredPermFor`).
 */
@Controller('api/dbclone/oracle')
export class OraclecloneController {
  private readonly logger = new Logger(OraclecloneController.name);

  constructor(
    private readonly oracleclone: OracleCloneService,
    private readonly settings: SettingsRepository,
  ) {}

  private saved(key: string): string {
    return (this.settings.get(key) ?? '').trim();
  }

  private credsFrom(
    parts: Partial<
      Record<
        'host' | 'port' | 'service' | 'serviceKind' | 'user' | 'password',
        unknown
      >
    >,
  ): OracleCloneCreds {
    const explicit = (v: unknown) => String(v ?? '').trim();
    const host = explicit(parts.host) || this.saved('oracleclone.host');
    const user = explicit(parts.user) || this.saved('oracleclone.user');
    const password =
      String(parts.password ?? '') || this.saved('oracleclone.password');
    const service =
      explicit(parts.service) ||
      this.saved('oracleclone.service') ||
      ORACLE_CLONE_DEFAULT_SERVICE;
    const serviceKind =
      explicit(parts.serviceKind) ||
      this.saved('oracleclone.serviceKind');
    if (!host || !user || !password) {
      throw new BadRequestException(
        'Configure o acesso ao banco Oracle em Configurações (servidor, usuário e senha).',
      );
    }
    const rawPort = parts.port;
    const savedPort = this.saved('oracleclone.port');
    const port =
      rawPort === undefined || rawPort === null || rawPort === ''
        ? savedPort !== ''
          ? Number(savedPort)
          : ORACLE_CLONE_DEFAULT_PORT
        : Number(rawPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new BadRequestException('Porta inválida (1-65535).');
    }
    return {
      host,
      port,
      service,
      serviceKind: normalizeOracleServiceKind(serviceKind),
      user,
      password,
    };
  }

  @Get('databases')
  async databases(
    @Query('host') host?: string,
    @Query('port') port?: string,
    @Query('service') service?: string,
    @Query('user') user?: string,
    @Query('password') password?: string,
  ) {
    const creds = this.credsFrom({ host, port, service, user, password });
    try {
      const databases = await this.oracleclone.listDatabases(creds);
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
      sourceSchema?: string;
      destSchema?: string;
      sourceDb?: string;
      destDb?: string;
      host?: string;
      port?: number | string;
      service?: string;
      user?: string;
      password?: string;
      stagingDir?: string;
      dpDirectory?: string;
      destPassword?: string;
      stagingKeep?: number;
    },
    @Req() req?: Request,
  ) {
    const sourceSchema = (body.sourceSchema ?? body.sourceDb)?.trim();
    const destSchema = (body.destSchema ?? body.destDb)?.trim();
    if (!sourceSchema) throw new BadRequestException('Informe "sourceSchema".');
    if (!destSchema) throw new BadRequestException('Informe "destSchema".');
    const creds = this.credsFrom(body);
    const stagingDir = body.stagingDir?.trim() || undefined;
    const dpDirectory = body.dpDirectory?.trim() || undefined;
    const destPassword = body.destPassword?.trim() || undefined;
    if (this.oracleclone.isAnyBusy()) {
      return {
        ok: false,
        error:
          'Já existe um clone em andamento. Aguarde ele terminar antes de iniciar outro.',
        busyEnvironments: this.oracleclone.getBusyEnvironments(),
      };
    }
    this.logger.log(
      `Clone Oracle solicitado: "${sourceSchema}" -> "${destSchema}" em "${creds.host}:${creds.port}/${creds.service}".`,
    );
    const clonePromise = this.oracleclone.clone({
      sourceSchema,
      destSchema,
      creds,
      stagingDir,
      stagingKeep: resolveStagingKeep(
        body.stagingKeep,
        this.settings.get('oracleclone.stagingKeep'),
      ),
      dpDirectory,
      destPassword,
      actor: actorFromRequest(req ?? {}),
    });
    clonePromise.catch((e) =>
      this.logger.error(`Clone oracle em background falhou: ${String(e)}`),
    );
    const timeoutPromise = new Promise<{ timeout: true }>((resolve) =>
      setTimeout(() => resolve({ timeout: true }), 8000),
    );
    const raced = await Promise.race([clonePromise, timeoutPromise]);
    if (raced && typeof raced === 'object' && 'timeout' in raced) {
      return {
        ok: true,
        started: true,
        sourceSchema,
        destSchema,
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
      sourceSchema,
      destSchema,
      dumpPath: result?.dumpPath,
      destPassword: result?.destPassword,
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
        busy: this.oracleclone.isAnyBusy(),
        anyBusy: this.oracleclone.isAnyBusy(),
        busyEnvironments: this.oracleclone.getBusyEnvironments(),
      };
    }
    const s = this.oracleclone.getCloneStatus(destDb);
    return { ok: true, destDb, ...s };
  }

  @Get('log')
  async log(@Query('destDb') destDb?: string) {
    if (!destDb) {
      throw new BadRequestException('Informe "destDb".');
    }
    return this.oracleclone.cloneLog(destDb);
  }

  @Get('last-result')
  lastResult(@Query('destDb') destDb?: string) {
    if (!destDb) {
      throw new BadRequestException('Informe "destDb".');
    }
    const last = this.oracleclone.getLastResult(destDb);
    if (!last) {
      return { ok: true, destDb, last: null };
    }
    return { ok: true, destDb, last };
  }
}
