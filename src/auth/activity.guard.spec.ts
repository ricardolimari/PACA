import { ConflictException } from '@nestjs/common';
import { ActivityGuard, needsIdle } from './activity.guard';
import type { ActivityService } from '../protheus/activity.service';

describe('needsIdle (quais ações dependem dos serviços)', () => {
  it('barra iniciar/parar/reiniciar (individual e em massa), force-kill, modo exclusivo, RPO e dicionário', () => {
    for (const path of [
      '/api/services/bulk',
      '/api/services/appserver/start',
      '/api/services/appserver/stop',
      '/api/services/appserver/restart',
      '/api/services/appserver/force-kill',
      '/api/maintenance/exclusive',
      '/api/rpo/deploy',
      '/api/rpo/remove',
      '/api/rpo/defrag',
      '/api/rpo/rollback',
      '/api/rpo/restart',
      '/api/compile/defrag',
      '/api/dictionary/run',
    ]) {
      expect([path, needsIdle('POST', path)]).toEqual([path, true]);
    }
  });

  it('não barra leituras, a resposta ao alerta de serviço travado, o Inspetor de Objetos nem as demais rotas', () => {
    expect(needsIdle('GET', '/api/services/scan')).toBe(false);
    expect(needsIdle('GET', '/api/rpo/history')).toBe(false);
    expect(
      needsIdle('POST', '/api/services/appserver/force-kill-decision'),
    ).toBe(false);
    expect(needsIdle('POST', '/api/rpo/objects')).toBe(false);
    expect(needsIdle('POST', '/api/rpo/upload')).toBe(false);
    expect(needsIdle('POST', '/api/schedules')).toBe(false);
    expect(needsIdle('POST', '/api/settings')).toBe(false);
    expect(needsIdle('POST', '/api/services/appserver/start?x=1/')).toBe(true);
  });

  it('limpeza de logs só conta quando é de verdade e com reinício do serviço', () => {
    const p = '/api/svc-logs/cleanup';
    expect(needsIdle('POST', p, { dryRun: true, restart: true })).toBe(false);
    expect(needsIdle('POST', p, { restart: false })).toBe(false);
    expect(needsIdle('POST', p, {})).toBe(false);
    expect(needsIdle('POST', p, { restart: true })).toBe(true);
  });
});

describe('ActivityGuard', () => {
  const ctx = (method: string, path: string, body?: unknown) =>
    ({
      switchToHttp: () => ({
        getRequest: () => ({ method, path, url: path, body }),
      }),
    }) as never;

  it('ocioso: libera tudo', () => {
    const guard = new ActivityGuard({
      current: () => [],
    } as unknown as ActivityService);
    expect(guard.canActivate(ctx('POST', '/api/services/x/restart'))).toBe(
      true,
    );
  });

  it('ocupado: 409 TASK_IN_PROGRESS com a tarefa, só nas rotas que dependem dos serviços', () => {
    const guard = new ActivityGuard({
      current: () => [
        {
          kind: 'deploy',
          label: 'Aplicação de patch/fonte',
          environmentId: 'appserver_exc',
        },
      ],
    } as unknown as ActivityService);
    expect(guard.canActivate(ctx('GET', '/api/services/scan'))).toBe(true);
    expect(guard.canActivate(ctx('POST', '/api/rpo/objects'))).toBe(true);
    let error: ConflictException | undefined;
    try {
      guard.canActivate(ctx('POST', '/api/services/x/restart'));
    } catch (e) {
      error = e as ConflictException;
    }
    expect(error).toBeInstanceOf(ConflictException);
    expect(error?.getResponse()).toMatchObject({
      statusCode: 409,
      code: 'TASK_IN_PROGRESS',
      task: { label: 'Aplicação de patch/fonte' },
    });
    expect(JSON.stringify(error?.getResponse())).toContain(
      'Não é possível agora',
    );
  });
});
