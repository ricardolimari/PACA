import { Body, Controller, Logger, Post } from '@nestjs/common';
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
  async browse(@Body() body: { mode?: string; startPath?: string; multi?: boolean }) {
    const mode = body.mode === 'file' ? 'file' : 'folder';
    this.logger.log(`Seletor nativo solicitado (modo: ${mode}${body.multi ? ', multi' : ''}).`);
    const result = await this.picker.pick(mode, body.startPath, body.multi === true);
    this.audit.record({
      actor: 'web-ui',
      action: 'browse.native',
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
