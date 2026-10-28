import { Body, Controller, Logger, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { actorFromRequest } from '../auth/current-user';
import { NativePickerService } from '../protheus/native-picker.service';
import { AuditLogService } from '../persistence';

@Controller('api/browse')
export class BrowseController {
  private readonly logger = new Logger(BrowseController.name);

  constructor(
    private readonly picker: NativePickerService,
    private readonly audit: AuditLogService,
  ) {}

  @Post()
  async browse(
    @Body() body: { mode?: string; startPath?: string; multi?: boolean },
    @Req() req?: Request,
  ) {
    const mode = body.mode === 'file' ? 'file' : 'folder';
    this.logger.log(
      `Seletor nativo solicitado (modo: ${mode}${body.multi ? ', multi' : ''}).`,
    );
    const result = await this.picker.pick(
      mode,
      body.startPath,
      body.multi === true,
    );
    this.audit.record({
      actor: actorFromRequest(req ?? {}),
      action: 'Navegação de arquivos',
      target: result.path ?? '',
      result: result.ok && !result.cancelled ? 'success' : 'aborted',
      detail: {
        mode,
        multi: body.multi === true,
        native: result.native,
        cancelled: result.cancelled,
        error: result.error,
      },
    });
    return result;
  }
}
