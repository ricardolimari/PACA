import { Controller, Get } from '@nestjs/common';
import { ActivityService, describeBusy } from '../protheus/activity.service';

@Controller('api/activity')
export class ActivityController {
  constructor(private readonly activity: ActivityService) {}

  /** O que está em andamento e mexe nos serviços (o painel pergunta antes de abrir confirmações). */
  @Get()
  current() {
    const tasks = this.activity.current();
    return {
      ok: true,
      busy: tasks.length > 0,
      tasks,
      message: tasks.length ? describeBusy(tasks) : '',
    };
  }
}
