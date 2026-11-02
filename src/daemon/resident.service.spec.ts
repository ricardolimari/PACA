import { ResidentService } from './resident.service';
import { stuckContext } from '../protheus/sc.service';
import type { ScQueryResult } from '../protheus/sc.service';

function makeResident(
  stop: (name: string) => Promise<ScQueryResult>,
  action = 'stop',
) {
  const schedules = {
    pendingDue: jest.fn(() => [
      {
        id: 7,
        environment_id: 'appserver_scdl',
        action,
        payload: null,
        created_by: 'lima',
      },
    ]),
    finish: jest.fn(),
    markRunning: jest.fn(),
    postpone: jest.fn(),
  };
  const audit = { record: jest.fn() };
  const sc = {
    stop: jest.fn(stop),
    start: jest.fn(),
    restart: jest.fn(stop),
  };
  const oplog = {
    log: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  };
  const service = new ResidentService(
    schedules as never,
    audit as never,
    {} as never,
    sc as never,
    { isAnyBusy: () => false, getBusyEnvironments: () => [] } as never,
    { isAnyBusy: () => false, getBusyEnvironments: () => [] } as never,
    {} as never,
    oplog as never,
    {} as never,
    {} as never,
  );
  const tick = () =>
    (service as unknown as { tick: () => Promise<void> }).tick();
  return { tick, schedules, audit, sc };
}

describe('ResidentService — agendamento com serviço travado em "Parando…"', () => {
  it('roda dentro do contexto de auto-kill e audita o encerramento forçado', async () => {
    let decision: string | undefined;
    const { tick, schedules, audit } = makeResident(async () => {
      const ctx = stuckContext.getStore();
      decision = await ctx?.onStuck({
        service: 'appserver_scdl',
        pid: 28716,
        waitedMs: 60_000,
      });
      ctx?.onForcedKill?.({
        service: 'appserver_scdl',
        pid: 28716,
        waitedMs: 60_000,
      });
      return {
        found: true,
        state: 'STOPPED',
        forcedKill: { pid: 28716, waitedMs: 60_000 },
      };
    });

    await tick();

    expect(decision).toBe('kill');
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'Encerramento forçado de serviço',
        target: 'appserver_scdl',
        detail: expect.objectContaining({
          pid: 28716,
          origin: 'agendamento',
        }) as unknown,
      }),
    );
    expect(schedules.finish).toHaveBeenCalledWith(
      7,
      'done',
      expect.objectContaining({
        forcedKill: { pid: 28716, waitedMs: 60_000 },
      }),
    );
  });

  it('stop que continua travado (sem kill) falha o agendamento em vez de contar como sucesso', async () => {
    const { tick, schedules } = makeResident(() =>
      Promise.resolve({
        found: true,
        state: 'STOP_PENDING',
        stuck: { pid: 5, waitedMs: 60_000 },
      }),
    );
    await tick();
    expect(schedules.finish).toHaveBeenCalledWith(
      7,
      'failed',
      expect.objectContaining({
        error: expect.stringContaining('Parando') as unknown,
      }),
    );
  });
});
