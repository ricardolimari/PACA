import { MaintenanceService } from './maintenance.service';
import { ProtheusDiscoveryService } from './discovery.service';
import { ScService } from './sc.service';
import { AuditLogService, SettingsRepository } from '../persistence';

function makeSettings(initial?: Record<string, string>) {
  const map = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    get: (key: string) => map.get(key) ?? null,
    set: (key: string, value: string) => {
      map.set(key, value);
    },
    all: () => Object.fromEntries(map),
  } as unknown as SettingsRepository;
}

function makeService(opts?: {
  envs?: Array<{ serviceName: string }>;
  states?: Record<string, 'RUNNING' | 'STOPPED'>;
}) {
  const envs = opts?.envs ?? [
    { serviceName: 'APP_A' },
    { serviceName: 'APP_B' },
    { serviceName: 'APP_KEEP' },
  ];
  const states = opts?.states ?? {
    APP_A: 'RUNNING',
    APP_B: 'RUNNING',
    APP_KEEP: 'RUNNING',
  };
  const discovery = {
    discoverFolder: jest.fn().mockResolvedValue(envs),
  } as unknown as ProtheusDiscoveryService;
  const sc = {
    query: jest.fn((name: string) =>
      Promise.resolve({
        found: true,
        state: states[name] ?? 'STOPPED',
      }),
    ),
    stop: jest.fn(() => Promise.resolve({ found: true, state: 'STOPPED' })),
    start: jest.fn(() => Promise.resolve({ found: true, state: 'RUNNING' })),
  } as unknown as ScService & {
    query: jest.Mock;
    stop: jest.Mock;
    start: jest.Mock;
  };
  const settings = makeSettings({ lastBinPath: 'C:\\TOTVS\\BIN' });
  const audit = { record: jest.fn() } as unknown as AuditLogService & {
    record: jest.Mock;
  };
  const service = new MaintenanceService(discovery, sc, settings, audit);
  return { service, discovery, sc, settings, audit };
}

describe('MaintenanceService (modo exclusivo)', () => {
  it('on: snapshot dos estados e para tudo exceto o mantido (paralelo)', async () => {
    const { service, sc, audit } = makeService();
    const result = await service.setExclusive(true, 'APP_KEEP', 'tester');
    expect(result.ok).toBe(true);
    expect(result.active).toBe(true);
    expect(result.stopped.sort()).toEqual(['APP_A', 'APP_B']);
    // Mantido nunca é parado.
    expect(sc.stop).toHaveBeenCalledTimes(2);
    expect(sc.stop).not.toHaveBeenCalledWith('APP_KEEP');
    // Auditoria com actor.
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        actor: 'tester',
        action: 'maintenance.exclusive.on',
      }),
    );
    // Foto persistida para retomada manual.
    const { active, snapshot } = service.status();
    expect(active).toBe(true);
    expect(snapshot?.keepService).toBe('APP_KEEP');
    expect(snapshot?.snapshot).toHaveLength(3);
  });

  it('off: restaura exatamente a foto (só quem estava rodando)', async () => {
    const { service, sc } = makeService({
      states: { APP_A: 'RUNNING', APP_B: 'STOPPED', APP_KEEP: 'RUNNING' },
    });
    await service.setExclusive(true, 'APP_KEEP', 'tester');
    // Limpa o mock de start para contar só a restauração.
    sc.start.mockClear();
    const result = await service.setExclusive(false, undefined, 'tester2');
    expect(result.ok).toBe(true);
    expect(result.active).toBe(false);
    // APP_B estava parado na foto: não volta. APP_KEEP nunca parou.
    expect(result.started).toEqual(['APP_A']);
    expect(sc.start).toHaveBeenCalledTimes(1);
    expect(sc.start).toHaveBeenCalledWith('APP_A');
    expect(service.status().active).toBe(false);
  });

  it('status mostra a foto para retomada manual após falha parcial', async () => {
    const { service, sc } = makeService();
    sc.stop.mockImplementation((name: string) => {
      if (name === 'APP_B') return Promise.reject(new Error('sc travou'));
      return Promise.resolve({ found: true, state: 'STOPPED' });
    });
    const result = await service.setExclusive(true, 'APP_KEEP', 'tester');
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/retomada manual/);
    const { active, snapshot } = service.status();
    expect(active).toBe(true);
    // Foto completa preservada mesmo com falha no meio.
    expect(snapshot?.snapshot).toHaveLength(3);
    expect(snapshot?.stopped).toEqual(['APP_A']);
    expect(snapshot?.failed).toEqual([
      expect.objectContaining({ service: 'APP_B' }),
    ]);
  });

  it('off sem modo ativo falha com erro amigável', async () => {
    const { service } = makeService();
    await expect(service.setExclusive(false, undefined, 'tester')).rejects.toThrow(
      /Nenhum modo exclusivo ativo/,
    );
  });

  it('on sem varredura prévia falha com erro amigável', async () => {
    const discovery = {
      discoverFolder: jest.fn().mockResolvedValue([]),
    } as unknown as ProtheusDiscoveryService;
    const sc = {
      query: jest.fn(),
      stop: jest.fn(),
      start: jest.fn(),
    } as unknown as ScService;
    const settings = makeSettings({ lastBinPath: 'C:\\TOTVS\\BIN' });
    const audit = { record: jest.fn() } as unknown as AuditLogService;
    const service = new MaintenanceService(discovery, sc, settings, audit);
    await expect(service.setExclusive(true, '', 'tester')).rejects.toThrow(
      /escaneie a pasta bin/,
    );
  });
});
