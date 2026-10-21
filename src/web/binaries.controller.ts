import {
  Body,
  BadRequestException,
  Controller,
  Get,
  Logger,
  Post,
  Query,
  Req,
  UploadedFiles,
  UseInterceptors,
} from '@nestjs/common';
import type { Request } from 'express';
import { FileFieldsInterceptor } from '@nestjs/platform-express';
import { diskStorage } from 'multer';
import { v4 as uuidv4 } from 'uuid';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'path';
import { pacaConfig } from '../config/paca.config';
import { actorFromRequest } from '../auth/current-user';
import { BinariesService } from '../protheus/binaries.service';
import type { BinaryPageRole } from '../protheus/binaries.service';
import { AuditLogService } from '../persistence';

type MulterFile = Express.Multer.File;

const ROLES: BinaryPageRole[] = ['appserver', 'dbaccess', 'lib'];

function parseRole(raw?: string): BinaryPageRole {
  const value = String(raw ?? '')
    .trim()
    .toLowerCase();
  if (!ROLES.includes(value as BinaryPageRole)) {
    throw new BadRequestException(
      'Informe "role" válida: appserver, dbaccess ou lib.',
    );
  }
  return value as BinaryPageRole;
}

/**
 * Página Binários — upload de ZIP + Inspecionar + Atualizar Agora por
 * papel (AppServer / DBAccess / LIB). A proteção de arquivos do cliente
 * (appserver.ini, dbaccess.ini, *.pem, *.crt) vive no BinariesService.
 */
@Controller('api/binaries')
export class BinariesController {
  private readonly logger = new Logger(BinariesController.name);

  constructor(
    private readonly binaries: BinariesService,
    private readonly audit: AuditLogService,
  ) {}

  @Post('upload')
  @UseInterceptors(
    FileFieldsInterceptor([{ name: 'files', maxCount: 1 }], {
      storage: diskStorage({
        destination: (req: any, file, cb) => {
          // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
          if (!req.uploadUuid) req.uploadUuid = uuidv4();
          // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument
          const uploadDir = join(pacaConfig.dataDir, 'uploads', req.uploadUuid);
          try {
            if (!existsSync(uploadDir))
              mkdirSync(uploadDir, { recursive: true });
          } catch {
            /* pasta já criada por outro arquivo do mesmo upload */
          }
          cb(null, uploadDir);
        },
        filename: (req, file, cb) => {
          cb(null, file.originalname);
        },
      }),
    }),
  )
  // eslint-disable-next-line @typescript-eslint/require-await
  async upload(
    @Body() body: { role?: string },
    @UploadedFiles() files: { files?: MulterFile[] },
  ) {
    const role = parseRole(body?.role);
    const uploaded = files?.files ?? [];
    if (uploaded.length === 0) {
      throw new BadRequestException('Nenhum arquivo enviado.');
    }
    const file = uploaded[0];
    if (!/\.zip$/i.test(file.originalname)) {
      throw new BadRequestException(
        'Envie um arquivo .zip — pacote de binários/LIB.',
      );
    }
    this.logger.log(
      `Upload de binário (${role}): "${file.originalname}" (${file.size} bytes).`,
    );
    return {
      ok: true,
      role,
      zipName: file.originalname,
      zipPath: file.path,
      size: file.size,
    };
  }

  @Get('inspect')
  async inspect(
    @Query('role') role?: string,
    @Query('zipPath') zipPath?: string,
  ) {
    if (!zipPath?.trim()) {
      throw new BadRequestException('Informe "zipPath".');
    }
    return this.binaries.inspect(parseRole(role), zipPath);
  }

  @Get('status')
  status() {
    const busy = this.binaries.isBusy();
    return { ok: true, busy };
  }

  @Get('log')
  log() {
    return this.binaries.getLog();
  }

  @Post('update')
  async update(
    @Body() body: { role?: string; zipPath?: string },
    @Req() req?: Request,
  ) {
    const role = parseRole(body?.role);
    const zipPath = body?.zipPath?.trim();
    if (!zipPath) {
      throw new BadRequestException('Informe "zipPath".');
    }
    const actor = actorFromRequest(req ?? {});
    this.logger.log(
      `Atualização de binários (${role}) a partir de "${zipPath}".`,
    );
    const result = await this.binaries.update(role, zipPath, actor);

    this.audit.record({
      actor,
      action: 'Atualização de binários',
      target: zipPath,
      result: result.ok ? 'success' : 'failure',
      detail: {
        role,
        zipPath,
        zipName: result.zipName,
        targets: result.results.map((r) => ({
          id: r.id,
          ok: r.ok,
          copied: r.copied,
          replaced: r.replaced,
          backupPath: r.backupPath,
          error: r.error,
        })),
      },
    });

    return result;
  }
}
