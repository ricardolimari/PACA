import { MaintenanceService } from './maintenance.service';
import { ProtheusDiscoveryService } from './discovery.service';
import { ScService } from './sc.service';
import { AuditLogService, SettingsRepository } from '../persistence';

function makeSettings(initial?: Record<string, string>) {
  const map = new Map<string, string>(Object.entries(initial ?? {}));
  const getArray = (key: string): string[] => {
    const raw = map.get(key);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  };
  return {
    get: (key: string) => map.get(key) ?? null,
    set: (key: string, value: string) => {
      map.set(key, value);
    },
    getArray,
    dbaPaths: () => {
      const arr = getArray('lastDbaPaths')
        .map((p) => String(p).trim())
        .filter(Boolean);
      if (arr.length) return arr;
      const legacy = String(map.get('lastDbaPath') ?? '').trim();
      return legacy ? [legacy] : [];
    },
    all: () => Object.fromEntries(map),
    binPath: () => (map.get('lastBinPath') ?? '').trim(),
    licensePath: () => (map.get('lastLicensePath') ?? '').trim(),
    _map: map,
  } as unknown as SettingsRepository & { _map: Map<string, string> };
}

function makeService(opts?: {
  envs?: Array<{ serviceName: string }>;
  states?: Record<string, 'RUNNING' | 'STOPPED'>;
  licenseService?: string | null;
  dbaccessService?: string | null;
  settingsExtra?: Record<string, string>;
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
  const licenseService =
    opts?.licenseService === undefined ? 'LIC_SRVC' : opts.licenseService;
  const dbaccessService =
    opts?.dbaccessService === undefined ? 'DBA_SRVC' : opts.dbaccessService;
  const startOrder: string[] = [];
  const discovery = {
    discoverFolder: jest.fn().mockResolvedValue(envs),
    discoverSpecial: jest.fn((kind: string) => {
      const name = kind === 'license' ? licenseService : dbaccessService;
      if (!name) return Promise.resolve(null);
      return Promise.resolve({ serviceName: name });
    }),
  } as unknown as ProtheusDiscoveryService & { discoverSpecial: jest.Mock };
  const sc = {
    query: jest.fn((name: string) =>
      Promise.resolve({
        found: true,
        state: states[name] ?? 'STOPPED',
      }),
    ),
    stop: jest.fn(() => Promise.resolve({ found: true, state: 'STOPPED' })),
    start: jest.fn((name: string) => {
      startOrder.push(name);
      return Promise.resolve({ found: true, state: 'RUNNING' });
    }),
  } as unknown as ScService & {
    query: jest.Mock;
    stop: jest.Mock;
    start: jest.Mock;
  };
  const settings = makeSettings({
    lastBinPath: 'C:\\TOTVS\\BIN',
    ...(licenseService ? { lastLicensePath: 'C:\\TOTVS\\LICENSE' } : {}),
    ...(dbaccessService ? { lastDbaPath: 'C:\\TOTVS\\DBACCESS' } : {}),
    ...(opts?.settingsExtra ?? {}),
  });
  const audit = { record: jest.fn() } as unknown as AuditLogService & {
    record: jest.Mock;
  };
  const service = new MaintenanceService(discovery, sc, settings, audit);
  return { service, discovery, sc, settings, audit, startOrder };
}

describe('MaintenanceService (modo exclusivo)', () => {
  it('on: snapshot dos estados e para tudo fora do trio (paralelo)', async () => {
    const { service, sc, audit } = makeService({
      licenseService: null,
      dbaccessService: null,
    });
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
        action: 'Ativação modo exclusivo',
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
      licenseService: null,
      dbaccessService: null,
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
    const { service, sc } = makeService({
      licenseService: null,
      dbaccessService: null,
    });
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

  it('reconcile: serviço excluído segue parado → continua ativo e lista quem falta', async () => {
    const { service, sc, audit } = makeService({
      licenseService: null,
      dbaccessService: null,
    });
    await service.setExclusive(true, 'APP_KEEP', 'tester');
    sc.query.mockImplementation((name: string) =>
      Promise.resolve({
        found: true,
        state: name === 'APP_A' ? 'RUNNING' : 'STOPPED',
      }),
    );
    audit.record.mockClear();
    const r = await service.reconcile();
    expect(r.active).toBe(true);
    expect(r.pendingStopped).toEqual(['APP_B']);
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('reconcile: todos os excluídos voltaram a rodar → encerra sozinho, audita e permite ativar de novo', async () => {
    const { service, sc, audit } = makeService({
      licenseService: null,
      dbaccessService: null,
    });
    await service.setExclusive(true, 'APP_KEEP', 'tester');
    sc.query.mockImplementation(() =>
      Promise.resolve({ found: true, state: 'RUNNING' }),
    );
    audit.record.mockClear();
    const r = await service.reconcile();
    expect(r.active).toBe(false);
    expect(r.pendingStopped).toEqual([]);
    expect(service.status().active).toBe(false);
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'Modo exclusivo encerrado automaticamente',
      }),
    );
    const again = await service.setExclusive(true, 'APP_KEEP', 'tester');
    expect(again.active).toBe(true);
  });

  it('reconcile sem modo ativo: não consulta nem audita', async () => {
    const { service, sc } = makeService();
    const r = await service.reconcile();
    expect(r).toEqual({ active: false, snapshot: null, pendingStopped: [] });
    expect(sc.query).not.toHaveBeenCalled();
  });

  it('off sem modo ativo falha com erro amigável', async () => {
    const { service } = makeService();
    await expect(
      service.setExclusive(false, undefined, 'tester'),
    ).rejects.toThrow(/Nenhum modo exclusivo ativo/);
  });

  it('on sem varredura prévia falha com erro amigável', async () => {
    const discovery = {
      discoverFolder: jest.fn().mockResolvedValue([]),
      discoverSpecial: jest.fn().mockResolvedValue(null),
    } as unknown as ProtheusDiscoveryService;
    const sc = {
      query: jest.fn(),
      stop: jest.fn(),
      start: jest.fn(),
    } as unknown as ScService;
    const settings = makeSettings({ lastBinPath: 'C:\\TOTVS\\BIN' });
    const audit = { record: jest.fn() } as unknown as AuditLogService;
    const service = new MaintenanceService(discovery, sc, settings, audit);
    await expect(
      service.setExclusive(true, 'APP_KEEP', 'tester'),
    ).rejects.toThrow(/escaneie a pasta bin/);
  });

  it('on sem keepService falha (obrigatório)', async () => {
    const { service } = makeService();
    await expect(service.setExclusive(true, '', 'tester')).rejects.toThrow(
      /keepService é obrigatório/,
    );
  });

  it('(a) tudo parado: sobe o trio na ordem License → DBAccess → keep', async () => {
    const { service, sc, startOrder, audit } = makeService({
      states: {
        APP_A: 'STOPPED',
        APP_B: 'STOPPED',
        APP_KEEP: 'STOPPED',
        LIC_SRVC: 'STOPPED',
        DBA_SRVC: 'STOPPED',
      },
    });
    const result = await service.setExclusive(true, 'APP_KEEP', 'tester');
    expect(result.ok).toBe(true);
    expect(result.stopped).toEqual([]);
    expect(sc.stop).not.toHaveBeenCalled();
    expect(result.started).toEqual(['LIC_SRVC', 'DBA_SRVC', 'APP_KEEP']);
    expect(startOrder).toEqual(['LIC_SRVC', 'DBA_SRVC', 'APP_KEEP']);
    expect(result.bootstrapped).toEqual([
      { service: 'LIC_SRVC', role: 'license', startedByExclusive: true },
      { service: 'DBA_SRVC', role: 'dbaccess', startedByExclusive: true },
      { service: 'APP_KEEP', role: 'keep', startedByExclusive: true },
    ]);
    // Auditoria registra stopped/started/bootstrapped.
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'Ativação modo exclusivo',
        detail: expect.objectContaining({
          stopped: [],
          started: ['LIC_SRVC', 'DBA_SRVC', 'APP_KEEP'],
          bootstrapped: expect.arrayContaining([
            expect.objectContaining({
              service: 'LIC_SRVC',
              startedByExclusive: true,
            }),
          ]),
        }),
      }),
    );
  });

  it('(b) 1 do trio parado + outro rodando fora: sobe o que falta, para o outro', async () => {
    const { service, sc } = makeService({
      states: {
        APP_A: 'RUNNING',
        APP_B: 'STOPPED',
        APP_KEEP: 'RUNNING',
        LIC_SRVC: 'STOPPED',
        DBA_SRVC: 'RUNNING',
      },
    });
    const result = await service.setExclusive(true, 'APP_KEEP', 'tester');
    expect(result.ok).toBe(true);
    expect(result.stopped).toEqual(['APP_A']);
    expect(sc.stop).toHaveBeenCalledTimes(1);
    expect(result.started).toEqual(['LIC_SRVC']);
    expect(result.bootstrapped).toEqual([
      { service: 'LIC_SRVC', role: 'license', startedByExclusive: true },
      { service: 'DBA_SRVC', role: 'dbaccess', startedByExclusive: false },
      { service: 'APP_KEEP', role: 'keep', startedByExclusive: false },
    ]);
  });

  it('(c) trio todo rodando: só para o que for diferente, sem subir nada', async () => {
    const { service, sc } = makeService({
      states: {
        APP_A: 'RUNNING',
        APP_B: 'STOPPED',
        APP_KEEP: 'RUNNING',
        LIC_SRVC: 'RUNNING',
        DBA_SRVC: 'RUNNING',
      },
    });
    const result = await service.setExclusive(true, 'APP_KEEP', 'tester');
    expect(result.ok).toBe(true);
    expect(result.stopped).toEqual(['APP_A']);
    expect(result.started).toEqual([]);
    expect(sc.start).not.toHaveBeenCalled();
    expect(result.bootstrapped?.every((b) => !b.startedByExclusive)).toBe(true);
  });

  it('(d) lastLicensePath/lastDbaPath vazios: segue só com appservers', async () => {
    const discovery = {
      discoverFolder: jest
        .fn()
        .mockResolvedValue([
          { serviceName: 'APP_A' },
          { serviceName: 'APP_KEEP' },
        ]),
      discoverSpecial: jest.fn(),
    } as unknown as ProtheusDiscoveryService & { discoverSpecial: jest.Mock };
    const sc = {
      query: jest.fn(() => Promise.resolve({ found: true, state: 'RUNNING' })),
      stop: jest.fn(() => Promise.resolve({ found: true, state: 'STOPPED' })),
      start: jest.fn(() => Promise.resolve({ found: true, state: 'RUNNING' })),
    } as unknown as ScService & { stop: jest.Mock; start: jest.Mock };
    const settings = makeSettings({ lastBinPath: 'C:\\TOTVS\\BIN' });
    const audit = { record: jest.fn() } as unknown as AuditLogService;
    const service = new MaintenanceService(discovery, sc, settings, audit);
    const result = await service.setExclusive(true, 'APP_KEEP', 'tester');
    expect(result.ok).toBe(true);
    expect(result.stopped).toEqual(['APP_A']);
    expect(discovery.discoverSpecial).not.toHaveBeenCalled();
    expect(result.bootstrapped).toEqual([
      { service: 'APP_KEEP', role: 'keep', startedByExclusive: false },
    ]);
  });

  it('liberação não derruba o trio que subiu só pelo modo exclusivo', async () => {
    const { service, sc } = makeService({
      states: {
        APP_A: 'STOPPED',
        APP_B: 'STOPPED',
        APP_KEEP: 'STOPPED',
        LIC_SRVC: 'STOPPED',
        DBA_SRVC: 'STOPPED',
      },
    });
    await service.setExclusive(true, 'APP_KEEP', 'tester');
    sc.start.mockClear();
    sc.stop.mockClear();
    const result = await service.setExclusive(false, undefined, 'tester2');
    expect(result.ok).toBe(true);
    // Nada estava rodando na foto: nada volta, e nada é parado.
    expect(result.started).toEqual([]);
    expect(sc.start).not.toHaveBeenCalled();
    expect(sc.stop).not.toHaveBeenCalled();
  });

  it('snapshot antigo sem started/bootstrapped: lê e libera sem quebrar', async () => {
    const { service, settings, sc } = makeService({
      licenseService: null,
      dbaccessService: null,
      states: { APP_A: 'RUNNING', APP_B: 'STOPPED', APP_KEEP: 'RUNNING' },
    });
    settings._map.set(
      'maintenance.exclusive',
      JSON.stringify({
        active: true,
        keepService: 'APP_KEEP',
        startedAt: new Date().toISOString(),
        actor: 'alguem',
        snapshot: [
          { service: 'APP_A', state: 'RUNNING', wasRunning: true },
          { service: 'APP_B', state: 'STOPPED', wasRunning: false },
          { service: 'APP_KEEP', state: 'RUNNING', wasRunning: true },
        ],
        stopped: ['APP_A'],
        failed: [],
      }),
    );
    const { active, snapshot } = service.status();
    expect(active).toBe(true);
    expect(snapshot?.started).toEqual([]);
    expect(snapshot?.bootstrapped).toEqual([]);
    const result = await service.setExclusive(false, undefined, 'tester2');
    expect(result.ok).toBe(true);
    expect(result.started).toEqual(['APP_A']);
    expect(sc.start).toHaveBeenCalledWith('APP_A');
  });
});
