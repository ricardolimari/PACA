import {
  Body,
  Controller,
  Delete,
  Get,
  Logger,
  Param,
  Post,
  BadRequestException,
  Req,
} from '@nestjs/common';
import { ScheduleRepository } from '../persistence';
import {
  currentEnvOrUndefined,
  envFromPayload,
} from '../persistence/env-context';
import { DEFAULT_ENV_KEY } from '../persistence/env-settings';
import { actorFromRequest, type RequestWithUser } from '../auth/current-user';
import { ScService } from '../protheus/sc.service';

/** Tolerância para "agora" (relógio do navegador x servidor) ao recusar datas passadas. */
const PAST_TOLERANCE_MS = 60_000;

const ALLOWED_ACTIONS = [
  'start',
  'stop',
  'restart',
  'rpoDeploy',
  'dictionaryRun',
];

@Controller('api/schedules')
export class SchedulesController {
  private readonly logger = new Logger(SchedulesController.name);

  constructor(
    private readonly schedules: ScheduleRepository,
    private readonly sc: ScService,
  ) {}

  @Get()
  list() {
    // Só os agendamentos da etiqueta ativa; os sem etiqueta (antigos) são de Produção.
    const active = currentEnvOrUndefined() ?? DEFAULT_ENV_KEY;
    return this.schedules
      .list()
      .filter(
        (s) => (envFromPayload(s.payload) ?? DEFAULT_ENV_KEY) === active,
      );
  }

  @Post()
  async create(
    @Body()
    body: {
      name?: string;
      environmentId?: string;
      action?: string;
      scheduledFor?: string;
      payload?: {
        patchPath?: string;
        patchPaths?: string[];
        dictPaths?: string[];
        targetPath?: string;
        environmentId?: string;
        description?: string;
        restartScope?: 'all' | 'separates';
        restart?: boolean;
        applyOldProgram?: boolean;
        role?: string;
        zipPath?: string;
        companies?: string[];
        jobService?: string;
      };
    },
    @Req() req?: RequestWithUser,
  ) {
    const environmentId = body.environmentId?.trim();
    const action = body.action?.trim();
    const scheduledFor = body.scheduledFor?.trim();

    if (!environmentId || !action || !scheduledFor) {
      throw new BadRequestException(
        'Informe "environmentId", "action" e "scheduledFor".',
      );
    }
    if (!ALLOWED_ACTIONS.includes(action)) {
      throw new BadRequestException(
        `Ação inválida: "${action}". Use: ${ALLOWED_ACTIONS.join(', ')}.`,
      );
    }
    if (Number.isNaN(Date.parse(scheduledFor))) {
      throw new BadRequestException('Data inválida em "scheduledFor".');
    }
    if (Date.parse(scheduledFor) < Date.now() - PAST_TOLERANCE_MS) {
      throw new BadRequestException(
        'A data/hora do agendamento já passou. Escolha um horário futuro.',
      );
    }
    // Iniciar/parar/reiniciar agendado para um serviço que não existe só falharia no dia.
    if (['start', 'stop', 'restart'].includes(action)) {
      const found = await this.sc.query(environmentId);
      if (!found.found) {
        throw new BadRequestException(
          `O serviço "${environmentId}" não existe neste Windows. Confira o nome em Serviços.`,
        );
      }
    }
    if (
      action === 'rpoDeploy' &&
      (!body.payload?.environmentId?.trim() ||
        (!body.payload?.patchPath?.trim() &&
          !(
            Array.isArray(body.payload?.patchPaths) &&
            body.payload.patchPaths.length > 0 &&
            body.payload.patchPaths.some((p) => p?.trim())
          )))
    ) {
      throw new BadRequestException(
        'Para a ação "rpoDeploy" informe payload.environmentId e payload.patchPath.',
      );
    }
    if (
      action === 'rpoDeploy' &&
      (typeof body.payload?.description !== 'string' ||
        !body.payload.description.trim())
    ) {
      throw new BadRequestException(
        'Para a ação "rpoDeploy" informe payload.description (obrigatória — aparece no histórico).',
      );
    }

    if (
      action === 'binary' &&
      (!body.payload?.role?.trim() || !body.payload?.zipPath?.trim())
    ) {
      throw new BadRequestException(
        'Para a ação "binary" informe payload.role (appserver/dbaccess/lib) e payload.zipPath.',
      );
    }

    if (action === 'dictionaryRun' && !body.payload?.environmentId?.trim()) {
      throw new BadRequestException(
        'Para a ação "dictionaryRun" informe payload.environmentId (empresas em payload.companies, serviço do job em payload.jobService).',
      );
    }

    const id = this.schedules.create({
      name: body.name?.trim() || `${action} ${environmentId}`,
      environmentId,
      action,
      scheduledFor: new Date(scheduledFor).toISOString(),
      createdBy: actorFromRequest(req ?? {}),
      // A etiqueta ativa quando o agendamento foi criado vai no payload: o
      // daemon executa na mesma etiqueta (nunca cai em Produção por padrão
      // quando foi criado em Homologação/Desenvolvimento).
      // Vale para todas as ações: a lista de Agendamentos filtra por esta etiqueta.
      payload: { ...body.payload, env: currentEnvOrUndefined() },
    });
    this.logger.log(
      `Agendamento #${id} criado: ${action} em ${environmentId} para ${scheduledFor}.`,
    );
    return { ok: true, id };
  }

  @Delete(':id')
  remove(@Param('id') id: string) {
    const numericId = Number(id);
    if (!Number.isInteger(numericId)) {
      throw new BadRequestException('Identificador inválido.');
    }
    const removed = this.schedules.remove(numericId);
    return { ok: removed, id: numericId };
  }
}
