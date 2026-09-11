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
