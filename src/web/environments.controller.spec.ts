import { EnvironmentsController } from './environments.controller';
import type { ScService } from '../protheus/sc.service';
import type { ProtheusDiscoveryService } from '../protheus/discovery.service';
import type {
  AuditLogService,
  SettingsRepository,
} from '../persistence';
import type { EnvironmentCreateService } from '../protheus/environment-create.service';

function makeController(fakeSc: Partial<ScService>) {
  const audit = { record: jest.fn() } as unknown as AuditLogService;
  return {
    ctl: new EnvironmentsController(
      {} as ProtheusDiscoveryService,
      fakeSc as ScService,
      audit,
      {} as SettingsRepository,
      {} as EnvironmentCreateService,
    ),
    audit: audit as unknown as { record: jest.Mock },
  };
}

describe('EnvironmentsController.runServiceAction', () => {
  it('start que termina STOPPED retorna ok:false com o motivo', async () => {
    const { ctl, audit } = makeController({
      start: () => Promise.resolve({ found: true, state: 'STOPPED' as const }),
    });
    const res = await ctl.startService('APPSERVER01');
    expect(res.ok).toBe(false);
    expect(String(res.error)).toContain('APPSERVER01');
    expect(String(res.error)).toContain('STOPPED');
    expect(String(res.error)).toContain('45s');
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ result: 'failure' }),
    );
  });

  it('stop que termina STOPPED retorna ok:true', async () => {
    const { ctl, audit } = makeController({
      stop: () => Promise.resolve({ found: true, state: 'STOPPED' as const }),
    });
    const res = await ctl.stopService('APPSERVER01');
    expect(res.ok).toBe(true);
    expect(res.error).toBeUndefined();
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ result: 'success' }),
    );
  });

  it('restart que termina RUNNING retorna ok:true', async () => {
    const { ctl } = makeController({
      restart: () =>
        Promise.resolve({ found: true, state: 'RUNNING' as const }),
    });
    const res = await ctl.restartService('APPSERVER01');
    expect(res.ok).toBe(true);
    expect(res.state).toBe('RUNNING');
  });

  it('stop que termina RUNNING retorna ok:false com o motivo', async () => {
    const { ctl } = makeController({
      stop: () => Promise.resolve({ found: true, state: 'RUNNING' as const }),
    });
    const res = await ctl.stopService('APPSERVER01');
    expect(res.ok).toBe(false);
    expect(String(res.error)).toContain('APPSERVER01');
    expect(String(res.error)).toContain('RUNNING');
  });
});

describe('EnvironmentsController.bulkServiceAction', () => {
  it('stop em massa: um único registro de auditoria com o agregado', async () => {
    const { ctl, audit } = makeController({
      stop: () => Promise.resolve({ found: true, state: 'STOPPED' as const }),
    });
    const res = await ctl.bulkServiceAction(
      { action: 'stop', serviceNames: ['A', 'B'] },
      undefined,
    );
    expect(res.ok).toBe(true);
    expect(res.results).toHaveLength(2);
    expect(audit.record).toHaveBeenCalledTimes(1);
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'Parada de todos os serviços',
        target: 'todos os serviços',
        result: 'success',
      }),
    );
  });

  it('bulk com uma falha: ok:false e detalhe com failed', async () => {
    const { ctl, audit } = makeController({
      stop: (name: string) =>
        name === 'A'
          ? Promise.resolve({ found: true, state: 'STOPPED' as const })
          : Promise.resolve({ found: true, state: 'RUNNING' as const }),
    });
    const res = await ctl.bulkServiceAction(
      { action: 'stop', serviceNames: ['A', 'B'] },
      undefined,
    );
    expect(res.ok).toBe(false);
    expect(audit.record).toHaveBeenCalledTimes(1);
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        result: 'failure',
        detail: expect.objectContaining({ services: ['A', 'B'] }),
      }),
    );
  });

  it('bulk rejeita ação inválida e lista vazia sem auditar', async () => {
    const { ctl, audit } = makeController({});
    await expect(
      ctl.bulkServiceAction({ action: 'x', serviceNames: ['A'] }, undefined),
    ).rejects.toThrow();
    await expect(
      ctl.bulkServiceAction({ action: 'stop', serviceNames: [] }, undefined),
    ).rejects.toThrow();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('bulk registra status/last-result para retomada', async () => {
    const { ctl } = makeController({
      stop: () => Promise.resolve({ found: true, state: 'STOPPED' as const }),
    });
    expect(ctl.bulkStatus()).toEqual(
      expect.objectContaining({ ok: true, busy: false }),
    );
    expect(ctl.bulkLastResult()).toEqual({ ok: true, last: null });

    const res = await ctl.bulkServiceAction(
      { action: 'stop', serviceNames: ['A', 'B'] },
      undefined,
    );
    expect(res.ok).toBe(true);
    expect(ctl.bulkStatus()).toEqual(
      expect.objectContaining({ ok: true, busy: false }),
    );
    const last = ctl.bulkLastResult();
    expect(last.last).toEqual(
      expect.objectContaining({ action: 'stop', ok: true }),
    );
    expect(last.last!.results).toHaveLength(2);
  });
});
