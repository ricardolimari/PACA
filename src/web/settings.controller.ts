import {
  Body,
  Controller,
  Get,
  Post,
  BadRequestException,
} from '@nestjs/common';
import { SettingsRepository } from '../persistence';

@Controller('api/settings')
export class SettingsController {
  constructor(private readonly settings: SettingsRepository) {}

  @Get()
  all() {
    return this.settings.all();
  }

  @Post()
  set(@Body() body: { key?: string; value?: string }) {
    const key = body.key?.trim();
    if (!key) {
      throw new BadRequestException('Informe "key".');
    }
    this.settings.set(key, body.value ?? '');
    return { ok: true, key };
  }
}
