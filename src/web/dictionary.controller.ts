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
import { dirname, join, resolve } from 'path';
import { existsSync, mkdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { pacaConfig } from '../config/paca.config';
import { uploadSpaceError } from './upload-space';

type MulterFile = Express.Multer.File;
import {
  DictionaryService,
  type DictionaryTarget,
} from '../protheus/dictionary.service';

/**
 * Fase 1 (backend) do Dicionário de Dados (UPDDISTR). Sem frontend nesta
 * fase. Upload do pacote via multipart num diretório temporário, mesmo
 * padrão dos fluxos de patch (/api/rpo/upload).
 */
@Controller('api/dictionary')
export class DictionaryController {
  private readonly logger = new Logger(DictionaryController.name);

  constructor(private readonly dictionary: DictionaryService) {}

  @Post('upload')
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
  // eslint-disable-next-line @typescript-eslint/require-await
  async upload(@UploadedFiles() files: { files?: MulterFile[] }) {
    const uploadedFiles = files?.files ?? [];
    if (uploadedFiles.length === 0) {
      throw new BadRequestException('Nenhum arquivo enviado.');
    }
    const paths = uploadedFiles.map((f) => f.path);
    return { ok: true, paths };
  }

  @Post('upload/cleanup')
  async cleanupUpload(
    @Body() body: { uploadDir?: string; patchPaths?: string[] },
  ) {
    const uploadDir = body.uploadDir?.trim();
    const fromPaths: string[] =
      Array.isArray(body.patchPaths) && body.patchPaths.length > 0
        ? body.patchPaths
        : [];
    const dirs = new Set<string>();
    if (uploadDir) dirs.add(uploadDir);
    for (const p of fromPaths) {
      if (p?.trim()) dirs.add(dirname(p.trim()));
    }
    if (dirs.size === 0) {
      throw new BadRequestException('Informe "uploadDir".');
    }
    const uploadsRoot = resolve(join(pacaConfig.workDir, 'uploads'));
    for (const dir of dirs) {
      const resolved = resolve(dir);
      if (
        resolved !== uploadsRoot &&
        !resolved.startsWith(`${uploadsRoot}\\`)
      ) {
        throw new BadRequestException(
          `Pasta fora da área de upload: "${dir}".`,
        );
      }
    }
    for (const dir of dirs) {
      this.logger.log(`Limpando upload do dicionário: "${dir}".`);
      await rm(resolve(dir), { recursive: true, force: true });
    }
    return { ok: true };
  }

  @Post('prepare')
  async prepare(
    @Body()
    body: {
      environmentId?: string;
      uploadDir?: string;
      uploadPaths?: string[];
      target?: DictionaryTarget;
    },
    @Req() req?: Request,
  ) {
    const environmentId = body.environmentId?.trim() || 'dictionary';
    let uploadDir = body.uploadDir?.trim() ?? '';
    if (!uploadDir && Array.isArray(body.uploadPaths)) {
      const first = body.uploadPaths.find((p) => p?.trim());
      if (first) uploadDir = dirname(first.trim());
    }
    if (!uploadDir) {
      throw new BadRequestException(
        'Informe "uploadDir" (ou "uploadPaths" do upload multipart).',
      );
    }
    if (!body.target || typeof body.target !== 'object') {
      throw new BadRequestException(
        'Informe "target" com as pastas do ambiente.',
      );
    }
    this.logger.log(
      `Preparação do dicionário solicitada: "${environmentId}" pacote em "${uploadDir}".`,
    );
    return this.dictionary.prepare(uploadDir, body.target, {
      environmentId,
      actor: actorFromRequest(req ?? {}),
    });
  }

  @Post('job-config')
  async jobConfig(@Body() body: { jobIniPath?: string; environment?: string }) {
    const jobIniPath = body.jobIniPath?.trim();
    const environment = body.environment?.trim();
    if (!jobIniPath || !environment) {
      throw new BadRequestException('Informe "jobIniPath" e "environment".');
    }
    this.logger.log(
      `Job config do dicionário solicitado: "${jobIniPath}" ambiente "${environment}".`,
    );
    const result = await this.dictionary.ensureJobConfig(
      jobIniPath,
      environment,
    );
    return { ok: true, jobIniPath, environment, ...result };
  }

  @Post('run')
  async run(
    @Body()
    body: {
      environmentId?: string;
      companies?: string[];
      jobService?: string;
      environment?: string;
      timeoutMs?: number;
    },
    @Req() req?: Request,
  ) {
    const environmentId = body.environmentId?.trim();
    if (!environmentId) {
      throw new BadRequestException('Informe "environmentId".');
    }
    if (this.dictionary.isAnyBusy()) {
      return {
        ok: false,
        error:
          'Já existe uma operação de dicionário em andamento. Aguarde ela terminar antes de iniciar outra.',
        busyEnvironments: this.dictionary.getBusyEnvironments(),
      };
    }
    this.logger.log(
      `Atualização do dicionário (UPDDISTR) solicitada: "${environmentId}" job="${body.jobService?.trim() || '(do target)'}" empresas="${(body.companies ?? []).join(', ')}".`,
    );
    // Mesma estratégia do deploy de RPO: falhas rápidas (pré-cheques,
    // validação) voltam direto no `error` da resposta; operação longa vira
    // background com acompanhamento via polling de status/log.
    const runPromise = this.dictionary.run(environmentId, {
      companies: Array.isArray(body.companies)
        ? body.companies.map(String)
        : undefined,
      jobService: body.jobService?.trim() || undefined,
      environment: body.environment?.trim() || undefined,
      timeoutMs:
        typeof body.timeoutMs === 'number' && body.timeoutMs > 0
          ? body.timeoutMs
          : undefined,
      actor: actorFromRequest(req ?? {}),
    });
    runPromise.catch((e) =>
      this.logger.error(`Dicionário em background falhou: ${String(e)}`),
    );
    const timeoutPromise = new Promise<{ timeout: true }>((resolve) =>
      setTimeout(() => resolve({ timeout: true }), 8000),
    );
    const raced = await Promise.race([runPromise, timeoutPromise]);
    if (raced && typeof raced === 'object' && 'timeout' in raced) {
      return {
        ok: true,
        started: true,
        environmentId,
        message:
          'Atualização do dicionário iniciada. Acompanhe o progresso pelo log (polling).',
      };
    }
    const result = raced;
    if (result && !result.ok) {
      return {
        ok: false,
        error: result.error || 'Falha na atualização do dicionário.',
        markers: result.markers,
        stamp: result.stamp,
      };
    }
    return {
      ok: true,
      environmentId,
      markers: result?.markers,
      stamp: result?.stamp,
      log: result?.log,
      message: 'Dicionário atualizado com sucesso.',
    };
  }

  @Get('status')
  status(@Query('environmentId') environmentId?: string) {
    if (!environmentId) {
      return {
        ok: true,
        busy: this.dictionary.isAnyBusy(),
        anyBusy: this.dictionary.isAnyBusy(),
        busyEnvironments: this.dictionary.getBusyEnvironments(),
      };
    }
    const s = this.dictionary.getDictionaryStatus(environmentId);
    return { ok: true, environmentId, ...s };
  }

  @Get('log')
  async log(@Query('environmentId') environmentId?: string) {
    if (!environmentId) {
      throw new BadRequestException('Informe "environmentId".');
    }
    return this.dictionary.dictionaryLog(environmentId);
  }

  @Get('last-result')
  lastResult(@Query('environmentId') environmentId?: string) {
    if (!environmentId) {
      throw new BadRequestException('Informe "environmentId".');
    }
    const last = this.dictionary.getLastResult(environmentId);
    if (!last) {
      return { ok: true, environmentId, last: null };
    }
    return { ok: true, environmentId, last };
  }
}
