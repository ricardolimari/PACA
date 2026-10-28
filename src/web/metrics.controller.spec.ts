import { MetricsController } from './metrics.controller';
import type { MetricsService } from '../protheus/metrics.service';
import type { ProtheusDiscoveryService } from '../protheus/discovery.service';
import type { SettingsRepository } from '../persistence';
import { ProtheusEnvironment } from '../protheus/protheus-environment';

function makeEnv(
  serviceName: string,
  state: 'RUNNING' | 'STOPPED',
  found: boolean,
) {
  const env = new ProtheusEnvironment({
    iniPath: `C:\\bin\\${serviceName}.ini`,
    serviceName,
    serviceDisplayName: undefined,
    type: 'appserver',
    config: {},
  });
  env.setState(state, found);
  return env;
}

function makeController(
  metrics: Partial<MetricsService>,
  discovery: Partial<ProtheusDiscoveryService>,
  binPath: string | null,
) {
  return new MetricsController(
    metrics as MetricsService,
    discovery as ProtheusDiscoveryService,
    { get: () => binPath } as unknown as SettingsRepository,
  );
}

const sysMetrics = {
  cpu: { loadPercent: 10, physicalCores: 2, logicalCores: 4 },
  memory: { totalBytes: 100, usedBytes: 40, freeBytes: 60, percentUsed: 40 },
  disks: [],
};

describe('MetricsController', () => {
  it('combina métricas do sistema com estados dos serviços do discovery', async () => {
    const ctl = makeController(
      { getSystemMetrics: () => Promise.resolve(sysMetrics) },
      {
        discoverFolder: () =>
          Promise.resolve([makeEnv('appserver1', 'RUNNING', true)]),
      },
      'C:\\bin',
    );
    const res = await ctl.overview();
    expect(res.ok).toBe(true);
    expect(res.cpu).toEqual(sysMetrics.cpu);
    expect(res.services).toEqual([
      { name: 'appserver1', state: 'RUNNING', found: true },
    ]);
    expect(typeof res.collectedAt).toBe('string');
  });

  it('sem pasta configurada devolve lista de serviços vazia (nunca 500)', async () => {
    const calls: string[] = [];
    const ctl = makeController(
      { getSystemMetrics: () => Promise.resolve(sysMetrics) },
      {
        discoverFolder: (p: string) => {
          calls.push(p);
          return Promise.resolve([]);
        },
      },
      null,
    );
    const res = await ctl.overview();
    expect(res.ok).toBe(true);
    expect(res.services).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it('falha no discovery ou métricas nulas não derrubam a resposta', async () => {
    const ctl = makeController(
      {
        getSystemMetrics: () =>
          Promise.resolve({ cpu: null, memory: null, disks: null }),
      },
      {
        discoverFolder: () => Promise.reject(new Error('sem acesso')),
      },
      'C:\\bin',
    );
    const res = await ctl.overview();
    expect(res).toMatchObject({
      ok: true,
      cpu: null,
      memory: null,
      disks: null,
      services: [],
    });
  });
});
