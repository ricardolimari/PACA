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
import { ActivityService } from '../protheus/activity.service';

@Controller('api/maintenance')
export class MaintenanceController {
  constructor(
    private readonly maintenance: MaintenanceService,
    private readonly activity?: ActivityService,
  ) {}

  /**
   * Foto do modo exclusivo (para retomada manual se travar no meio):
   * quais estavam rodando, quais foram parados, quais falharam.
   */
  @Get('status')
  async status() {
    const { active, snapshot, pendingStopped } =
      await this.maintenance.reconcile();
    return { ok: true, active, snapshot, pendingStopped };
  }

  /**
   * Liga/desliga o modo exclusivo.
   * - on:true para tudo fora do trio {License, DBAccess, keepService} e
   *   garante os três rodando (sobe License → DBAccess → keep se parados).
   * - on:false (ou off) restaura exatamente a foto.
   */
  @Post('exclusive')
  async exclusive(
    @Body() body: { on?: boolean; off?: boolean; keepService?: string },
    @Req() req?: Request,
  ) {
    const on = body.on === true ? true : body.off === true ? false : body.on;
    if (typeof on !== 'boolean') {
      throw new BadRequestException(
        'Informe "on" (true para ativar, false para liberar).',
      );
    }
    const run = () =>
      this.maintenance.setExclusive(
        on,
        body.keepService,
        actorFromRequest(req ?? {}),
      );
    return this.activity
      ? this.activity.track(
          'maintenance',
          on ? 'Ativação do Modo Exclusivo' : 'Liberação do Modo Exclusivo',
          run,
        )
      : run();
  }
}
