import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Post,
  Put,
  Query,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { actorFromRequest } from '../auth/current-user';
import { IniEditService, type IniWriteItem } from '../protheus/ini-edit.service';
import { ProtheusDiscoveryService } from '../protheus/discovery.service';

/**
 * Backend do futuro editor de `.ini` (sem frontend nesta fase).
 *
 * - Leitura (viewer liberado): `GET /api/ini/list`, `GET /api/ini/content`.
 * - Escrita (operator ou admin, vide `src/auth/roles.ts`): `PUT` com
 *   backup versionado automático e auditoria com o autor.
 */
@Controller('api/ini')
export class IniController {
  constructor(
    private readonly iniEdit: IniEditService,
    private readonly discovery: ProtheusDiscoveryService,
  ) {}

  @Get('list')
  async list(@Query('path') rawPath?: string) {
    const dir = rawPath?.trim() ?? '';
    if (!dir) {
      throw new BadRequestException(
        'Informe o parâmetro "path" com a pasta a listar.',
      );
    }
    const files = await this.discovery.listIniFiles(dir);
    return { ok: true, path: dir, count: files.length, files };
  }

  @Get('content')
  async content(@Query('path') rawPath?: string) {
    if (!rawPath?.trim()) {
      throw new BadRequestException('Informe o parâmetro "path".');
    }
    const result = await this.iniEdit.readContent(rawPath.trim());
    return { ok: true, ...result };
  }

  @Put('content')
  async write(
    @Body() body: { path?: string; content?: string },
    @Req() req?: Request,
  ) {
    return this.iniEdit.writeContent(
      body.path ?? '',
      body.content ?? '',
      actorFromRequest(req ?? {}),
    );
  }

  @Put('batch')
  async batch(
    @Body() body: { files?: IniWriteItem[] },
    @Req() req?: Request,
  ) {
    return this.iniEdit.writeBatch(
      body.files ?? [],
      actorFromRequest(req ?? {}),
    );
  }

  @Post('diff')
  async diff(@Body() body: { a?: string; b?: string }) {
    if (body.a === undefined || body.b === undefined) {
      throw new BadRequestException(
        'Informe "a" e "b" (cada um pode ser um caminho de arquivo ou o texto a comparar).',
      );
    }
    const rows = await this.iniEdit.diffInputs(String(body.a), String(body.b));
    return { ok: true, count: rows.length, rows };
  }
}
