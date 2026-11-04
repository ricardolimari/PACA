import {
  BadRequestException,
  Body,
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
import { actorFromRequest } from '../auth/current-user';
import { FileFieldsInterceptor } from '@nestjs/platform-express';
import { diskStorage } from 'multer';
import { v4 as uuidv4 } from 'uuid';
import { join } from 'path';
import { existsSync, mkdirSync } from 'node:fs';
import { pacaConfig } from '../config/paca.config';
import { uploadSpaceError } from './upload-space';
import { RpoDeployService } from '../protheus/rpo-deploy.service';

type MulterFile = Express.Multer.File;

/**
 * Compilação de fontes avulsas no ambiente de compila (ação oficial
 * `compile` do TDS-CLI, via runner com cache já usado pelo deploy).
 * Não toca em produção: só valida/compila no compila.
 *
 * - POST /api/compile: JSON {environmentId, sourcePaths|patchPaths} ou
 *   multipart (campo "files" + "environmentId"). Falhas rápidas voltam no
 *   `error` da resposta; compilação longa vira background com polling em
 *   GET /api/compile/status|log|last-result (mesmo padrão do deploy).
 */
@Controller('api/compile')
export class CompileController {
  private readonly logger = new Logger(CompileController.name);

  constructor(private readonly rpo: RpoDeployService) {}

  @Get('status')
  status(@Query('environmentId') environmentId?: string) {
    if (!environmentId) {
      return {
        ok: true,
        busy: this.rpo.isAnyBusy(),
        anyBusy: this.rpo.isAnyBusy(),
        busyEnvironments: this.rpo.getBusyEnvironments(),
      };
    }
    const s = this.rpo.getCompileStatus(environmentId);
    return { ok: true, environmentId, ...s };
  }

  @Get('log')
  async log(@Query('environmentId') environmentId?: string) {
    if (!environmentId) {
      throw new BadRequestException('Informe "environmentId".');
    }
    return this.rpo.compileLog(environmentId);
  }

  @Get('last-result')
  lastResult(@Query('environmentId') environmentId?: string) {
    if (!environmentId) {
      throw new BadRequestException('Informe "environmentId".');
    }
    const last = this.rpo.getLastCompileResult(environmentId);
    if (!last) {
      return { ok: true, environmentId, last: null };
    }
    return { ok: true, environmentId, last };
  }

  @Get('defrag-log')
  async defragLog(@Query('environmentId') environmentId?: string) {
    if (!environmentId) {
      throw new BadRequestException('Informe "environmentId".');
    }
    return this.rpo.defragLog(environmentId);
  }

  @Get('defrag-last-result')
  defragLastResult(@Query('environmentId') environmentId?: string) {
    if (!environmentId) {
      throw new BadRequestException('Informe "environmentId".');
    }
    const last = this.rpo.getLastDefragResult(environmentId);
    if (!last) {
      return { ok: true, environmentId, last: null };
    }
    return { ok: true, environmentId, last };
  }

  @Post('defrag')
  async defrag(@Body() body: { environmentId?: string }, @Req() req?: Request) {
    const environmentId = body.environmentId?.trim();
    if (!environmentId) {
      throw new BadRequestException('Informe "environmentId".');
    }
    if (this.rpo.isAnyBusy()) {
      const busy = this.rpo.getBusyEnvironments();
      this.logger.warn(
        `Desfragmentação bloqueada: operação em andamento para "${busy.join(', ')}", solicitada para "${environmentId}".`,
      );
      return {
        ok: false,
        error:
          'Já existe uma operação em andamento. Aguarde ela terminar antes de desfragmentar.',
        busyEnvironments: busy,
      };
    }
    this.logger.log(`Desfragmentação solicitada: "${environmentId}".`);
    const defragPromise = this.rpo.defragRpo(
      environmentId,
      actorFromRequest(req ?? {}),
    );
    defragPromise.catch((e) =>
      this.logger.error(`Desfragmentação em background falhou: ${String(e)}`),
    );
    const timeoutPromise = new Promise<{ timeout: true }>((resolve) =>
      setTimeout(() => resolve({ timeout: true }), 8000),
    );
    const raced = await Promise.race([defragPromise, timeoutPromise]);
    if (raced && typeof raced === 'object' && 'timeout' in raced) {
      return {
        ok: true,
        started: true,
        environmentId,
        message:
          'Desfragmentação iniciada. Acompanhe o progresso pelo log (polling).',
      };
    }
    const result = raced;
    if (result && !result.ok) {
      return {
        ok: false,
        error: result.error || 'Falha na desfragmentação.',
        log: result.log,
        stamp: result.stamp,
      };
    }
    return {
      ok: true,
      environmentId,
      stamp: result?.stamp,
      log: result?.log,
      message: 'Desfragmentação concluída.',
    };
  }

  @Post()
  @UseInterceptors(
    FileFieldsInterceptor([{ name: 'files', maxCount: 50 }], {
      storage: diskStorage({
        destination: (req: any, file, cb) => {
          // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
          if (!req.uploadUuid) req.uploadUuid = uuidv4();
          const spaceError = uploadSpaceError(req);
          if (spaceError) {
            cb(spaceError, '');
            return;
          }
          // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument
          const uploadDir = join(pacaConfig.workDir, 'uploads', req.uploadUuid);
          try {
            if (!existsSync(uploadDir))
              mkdirSync(uploadDir, { recursive: true });
            // eslint-disable-next-line no-empty
          } catch {}
          cb(null, uploadDir);
        },
        filename: (req, file, cb) => {
          cb(null, file.originalname);
        },
      }),
    }),
  )
  async compile(
    @UploadedFiles() files: { files?: MulterFile[] },
    @Body()
    body: {
      environmentId?: string;
      sourcePaths?: string[];
      sourcePath?: string;
      patchPaths?: string[];
      patchPath?: string;
    },
    @Req() req?: Request,
  ) {
    const environmentId = body.environmentId?.trim();
    if (!environmentId) {
      throw new BadRequestException('Informe "environmentId".');
    }
    const uploaded = files?.files ?? [];
    // Reaproveita o padrão de upload do patch: multipart grava em disco e o
    // advpls recebe caminhos do servidor (funciona local ou remoto).
    let sourcePaths: string[] =
      uploaded.length > 0
        ? uploaded.map((f) => f.path)
        : [
            ...(Array.isArray(body.sourcePaths) ? body.sourcePaths : []),
            ...(Array.isArray(body.patchPaths) ? body.patchPaths : []),
          ];
    if (body.sourcePath?.trim()) sourcePaths.push(body.sourcePath.trim());
    if (body.patchPath?.trim()) sourcePaths.push(body.patchPath.trim());
    sourcePaths = sourcePaths
      .map((p) => String(p ?? '').trim())
      .filter(Boolean);
    if (sourcePaths.length === 0) {
      throw new BadRequestException(
        'Informe "sourcePaths" ou envie arquivos (campo "files": .prw/.tlpp/.prx/.ch).',
      );
    }
    if (this.rpo.isAnyBusy()) {
      const busy = this.rpo.getBusyEnvironments();
      this.logger.warn(
        `Compilação bloqueada: operação em andamento para "${busy.join(', ')}", solicitada para "${environmentId}".`,
      );
      return {
        ok: false,
        error:
          'Já existe uma operação em andamento. Aguarde ela terminar antes de compilar.',
        busyEnvironments: busy,
      };
    }
    this.logger.log(
      `Compilação solicitada: "${environmentId}" fonte(s) "${sourcePaths.join(', ')}".`,
    );
    const compilePromise = this.rpo.compile(
      environmentId,
      sourcePaths,
      actorFromRequest(req ?? {}),
    );
    compilePromise.catch((e) =>
      this.logger.error(`Compilação em background falhou: ${String(e)}`),
    );
    const timeoutPromise = new Promise<{ timeout: true }>((resolve) =>
      setTimeout(() => resolve({ timeout: true }), 8000),
    );
    const raced = await Promise.race([compilePromise, timeoutPromise]);
    if (raced && typeof raced === 'object' && 'timeout' in raced) {
      return {
        ok: true,
        started: true,
        environmentId,
        message:
          'Compilação iniciada. Acompanhe o progresso pelo log (polling).',
      };
    }
    const result = raced;
    if (result && !result.ok) {
      return {
        ok: false,
        error: result.error || 'Falha na compilação.',
        files: result.files,
        log: result.log,
        stamp: result.stamp,
      };
    }
    return {
      ok: true,
      environmentId,
      action: result?.action,
      files: result?.files,
      stamp: result?.stamp,
      log: result?.log,
      message: 'Compilação concluída.',
    };
  }
}
