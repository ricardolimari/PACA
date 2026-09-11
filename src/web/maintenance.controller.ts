import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Post,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { actorFromRequest } from '../auth/current-user';
import { MaintenanceService } from '../protheus/maintenance.service';

@Controller('api/maintenance')
export class MaintenanceController {
  constructor(private readonly maintenance: MaintenanceService) {}

  /**
   * Foto do modo exclusivo (para retomada manual se travar no meio):
   * quais estavam rodando, quais foram parados, quais falharam.
   */
  @Get('status')
  status() {
    const { active, snapshot } = this.maintenance.status();
    return { ok: true, active, snapshot };
  }

  /**
   * Liga/desliga o modo exclusivo.
   * - on:true para TUDO exceto `keepService` (paralelo, padrão bulk).
   * - on:false (ou off) restaura exatamente a foto.
   */
  @Post('exclusive')
  async exclusive(
    @Body() body: { on?: boolean; off?: boolean; keepService?: string },
    @Req() req?: Request,
  ) {
    const on =
      body.on === true ? true : body.off === true ? false : body.on;
    if (typeof on !== 'boolean') {
      throw new BadRequestException(
        'Informe "on" (true para ativar, false para liberar).',
      );
    }
    return this.maintenance.setExclusive(
      on,
      body.keepService,
      actorFromRequest(req ?? {}),
    );
  }
}
