import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Logger,
  Post,
  Query,
  UploadedFiles,
  UseInterceptors,
} from '@nestjs/common';
import { FileFieldsInterceptor } from '@nestjs/platform-express';
import { createHash } from 'node:crypto';
import {
  RpoDeployService,
  type RpoAppliedSource,
} from '../protheus/rpo-deploy.service';

type MulterFile = Express.Multer.File;

/**
 * Comparador de Fontes: comparação por hashes SHA-256 de arquivos-fonte,
 * sem introspecção do binário .rpo (formato proprietário).
 *
 * - POST /api/compare/sources (multipart, campo "files" + "environmentId"):
 *   compara o upload contra o appliedSources do último manifest do ambiente.
 * - GET /api/compare/last?environmentId=: resumo gravado no último manifest.
 *
 * Permissão pelo mapa central (src/auth/roles.ts): GET basta autenticação
 * (viewer consulta), POST exige operador (mutação sob /api).
 */
@Controller('api/compare')
export class CompareController {
  private readonly logger = new Logger(CompareController.name);
  // Última comparação por ambiente — alimenta GET last-result para a
  // retomada exibir o resultado após F5.
  private lastCompareResult = new Map<
    string,
    { result: Record<string, unknown>; at: string }
  >();

  constructor(private readonly rpo: RpoDeployService) {}

  @Get('last')
  async last(@Query('environmentId') environmentId?: string) {
    if (!environmentId?.trim()) {
      throw new BadRequestException('Informe "environmentId".');
    }
    const env = environmentId.trim();
    const { stamp, appliedSources } =
      await this.rpo.getLastAppliedSources(env);
    return {
      ok: true,
      environmentId: env,
      stamp,
      appliedSources,
      count: appliedSources.length,
    };
  }

  @Post('sources')
  @UseInterceptors(FileFieldsInterceptor([{ name: 'files', maxCount: 50 }]))
  // eslint-disable-next-line @typescript-eslint/require-await
  async compare(
    @UploadedFiles() files: { files?: MulterFile[] },
    @Body() body: { environmentId?: string },
  ) {
    const environmentId = body.environmentId?.trim();
    if (!environmentId) {
      throw new BadRequestException(
        'Informe "environmentId" (campo do formulário).',
      );
    }
    const uploaded = files?.files ?? [];
    if (uploaded.length === 0) {
      throw new BadRequestException('Nenhum arquivo enviado.');
    }
    const incoming: RpoAppliedSource[] = uploaded.map((f) => ({
      name: f.originalname,
      sha256: createHash('sha256').update(f.buffer).digest('hex'),
      size: f.size ?? f.buffer.length,
    }));
    this.logger.log(
      `Comparador de fontes: "${environmentId}" ${incoming.length} arquivo(s) recebido(s) para comparar.`,
    );
    const compared = await this.rpo.compareSourceHashes(
      environmentId,
      incoming,
    );
    const result = {
      ok: true,
      environmentId,
      stamp: compared.stamp,
      hasBaseline: compared.hasBaseline,
      warning: compared.hasBaseline
        ? undefined
        : 'Nenhum deploy anterior com fontes registradas para este ambiente — todos os arquivos foram classificados como novos.',
      counts: {
        new: compared.new.length,
        modified: compared.modified.length,
        unchanged: compared.unchanged.length,
      },
      new: compared.new,
      modified: compared.modified,
      unchanged: compared.unchanged,
    };
    this.lastCompareResult.set(environmentId, {
      result,
      at: new Date().toISOString(),
    });
    return result;
  }

  @Get('last-result')
  // eslint-disable-next-line @typescript-eslint/require-await
  async lastResult(@Query('environmentId') environmentId?: string) {
    if (!environmentId?.trim()) {
      throw new BadRequestException('Informe "environmentId".');
    }
    const env = environmentId.trim();
    const last = this.lastCompareResult.get(env);
    if (!last) {
      return { ok: true, environmentId: env, last: null };
    }
    return { ok: true, environmentId: env, last };
  }
}
