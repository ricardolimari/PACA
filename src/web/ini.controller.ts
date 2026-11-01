import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Post,
  Put,
  Query,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { actorFromRequest, type RequestWithUser } from '../auth/current-user';
import { SettingsRepository } from '../persistence';
import { isAllowedIniPath } from './ini-path-policy';
import {
  IniEditService,
  type IniGuidedSection,
  type IniWriteItem,
} from '../protheus/ini-edit.service';
import { ProtheusDiscoveryService } from '../protheus/discovery.service';

/**
 * Backend do futuro editor de `.ini` (sem frontend nesta fase).
 *
 * - Leitura (viewer liberado): `GET /api/ini/list`, `GET /api/ini/content`,
 *   `GET /api/ini/backups`.
 * - Escrita (operator ou admin, vide `src/auth/roles.ts`): `PUT` com
 *   backup versionado automático e auditoria com o autor,
 *   `POST /api/ini/restore` (restauração a quente, sem mexer em serviços).
 */
@Controller('api/ini')
export class IniController {
  constructor(
    private readonly iniEdit: IniEditService,
    private readonly discovery: ProtheusDiscoveryService,
    private readonly settings?: SettingsRepository,
  ) {}

  /**
   * Quem não é admin só mexe em .ini dentro das pastas configuradas (bin, License, DBAccess, TSS);
   * antes, qualquer usuário logado lia qualquer .ini do disco.
   */
  private assertIniPath(req: Request | undefined, target: string): void {
    const user = (req as RequestWithUser | undefined)?.user;
    if (!this.settings || !user || user.role === 'admin') return;
    const roots = [
      this.settings.get('lastBinPath') ?? '',
      this.settings.get('lastLicensePath') ?? '',
      ...this.settings.dbaPaths(),
      ...this.settings.tssPaths(),
    ];
    if (!isAllowedIniPath(target, roots)) {
      throw new ForbiddenException(
        'Esta pasta/arquivo está fora das pastas configuradas do Protheus.',
      );
    }
  }

  @Get('list')
  async list(@Query('path') rawPath?: string, @Req() req?: Request) {
    const dir = rawPath?.trim() ?? '';
    if (!dir) {
      throw new BadRequestException(
        'Informe o parâmetro "path" com a pasta a listar.',
      );
    }
    this.assertIniPath(req, dir);
    const files = await this.discovery.listIniFiles(dir);
    return { ok: true, path: dir, count: files.length, files };
  }

  @Get('content')
  async content(@Query('path') rawPath?: string, @Req() req?: Request) {
    if (!rawPath?.trim()) {
      throw new BadRequestException('Informe o parâmetro "path".');
    }
    this.assertIniPath(req, rawPath.trim());
    const result = await this.iniEdit.readContent(rawPath.trim());
    return { ok: true, ...result };
  }

  @Put('content')
  async write(
    @Body() body: { path?: string; content?: string },
    @Req() req?: Request,
  ) {
    this.assertIniPath(req, body.path ?? '');
    return this.iniEdit.writeContent(
      body.path ?? '',
      body.content ?? '',
      actorFromRequest(req ?? {}),
    );
  }

  @Get('sections')
  async sections(
    @Query('path') rawPath?: string,
    @Query('sections') rawSections?: string,
    @Req() req?: Request,
  ) {
    if (!rawPath?.trim()) {
      throw new BadRequestException('Informe o parâmetro "path".');
    }
    this.assertIniPath(req, rawPath.trim());
    const names = (rawSections ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (names.length === 0) {
      throw new BadRequestException(
        'Informe o parâmetro "sections" (nomes separados por vírgula).',
      );
    }
    return this.iniEdit.readSections(rawPath.trim(), names);
  }

  @Put('guided-keys')
  async writeGuidedKeys(
    @Body() body: { path?: string; sections?: IniGuidedSection[] },
    @Req() req?: Request,
  ) {
    this.assertIniPath(req, body.path ?? '');
    return this.iniEdit.writeGuidedKeys(
      body.path ?? '',
      body.sections ?? [],
      actorFromRequest(req ?? {}),
    );
  }

  @Put('batch')
  async batch(@Body() body: { files?: IniWriteItem[] }, @Req() req?: Request) {
    for (const item of body.files ?? [])
      this.assertIniPath(req, item?.path ?? '');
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

  @Get('backups')
  async backups() {
    return this.iniEdit.listBackups();
  }

  @Get('themes')
  async themes() {
    return this.iniEdit.listThemes();
  }

  @Post('theme')
  async setTheme(
    @Body() body: { ini?: string; section?: string; theme?: string },
    @Req() req?: Request,
  ) {
    return this.iniEdit.setTheme(
      body.ini ?? '',
      body.section ?? '',
      body.theme ?? '',
      actorFromRequest(req ?? {}),
    );
  }

  @Post('restore')
  async restore(
    @Body() body: { backupPath?: string; targetPath?: string },
    @Req() req?: Request,
  ) {
    try {
      return await this.iniEdit.restoreBackup(
        body.backupPath ?? '',
        body.targetPath,
        actorFromRequest(req ?? {}),
      );
    } catch (error) {
      if (error instanceof BadRequestException) {
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new BadRequestException(
        `Falha ao restaurar o backup de .ini: ${message} Confira o backup e o caminho de destino e tente novamente.`,
      );
    }
  }
}
