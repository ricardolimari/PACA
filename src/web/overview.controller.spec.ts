import Database from 'better-sqlite3';
import { OverviewController, sameRpo } from './overview.controller';
import { SettingsRepository } from '../persistence';
import { DatabaseService } from '../persistence/database.service';
import type { ProtheusDiscoveryService } from '../protheus/discovery.service';
import type {
  RpoDeployService,
  RpoSummary,
} from '../protheus/rpo-deploy.service';

function settings(): SettingsRepository {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  return new SettingsRepository({ instance: db } as unknown as DatabaseService);
}

const svc = (name: string, state: string, kind = 'appserver') => ({
  serviceName: name,
  state,
  kind,
  isFound: true,
});

function rpoSummary(env: string, size: number): RpoSummary {
  return {
    rpoEnv: env,
    folder: `C:/${env}`,
    files: [{ name: 'tttp120.rpo', size, mtime: '2026-11-01T10:00:00.000Z' }],
    latestMtime: '2026-11-01T10:00:00.000Z',
    lastDeploy: null,
  };
}

describe('OverviewController', () => {
  let s: SettingsRepository;
  beforeEach(() => {
    s = settings();
    s.writeEnvField('prod', 'binPath', 'C:/PROD/bin');
    s.writeEnvField('hml', 'binPath', 'C:/HML/bin');
    s.writeEnvField('prod', 'rpoEnv', 'PRODENV');
    s.writeEnvField('hml', 'rpoEnv', 'HMLENV');
  });

  const make = (rpo: Record<string, RpoSummary | null>) =>
    new OverviewController(
      {
        discoverFolder: (folder: string) =>
          Promise.resolve(
            folder === 'C:/PROD/bin'
              ? [svc('PROD_APP', 'RUNNING'), svc('PROD_JOB', 'STOPPED')]
              : folder === 'C:/HML/bin'
                ? [svc('HML_APP', 'RUNNING')]
                : [],
          ),
      } as unknown as ProtheusDiscoveryService,
      {
        getRpoSummary: (env: string) => Promise.resolve(rpo[env] ?? null),
      } as unknown as RpoDeployService,
      s,
    );

  it('agrupa serviços pela etiqueta das pastas e conta parados', async () => {
    const r = await make({
      PRODENV: rpoSummary('PRODENV', 100),
      HMLENV: rpoSummary('HMLENV', 100),
    }).environments();
    const [prod, hml, dev] = r.environments;
    expect(prod.services.map((x) => x.name)).toEqual(['PROD_APP', 'PROD_JOB']);
    expect(prod.running).toBe(1);
    expect(prod.stopped).toBe(1);
    expect(prod.alerts[0]).toMatchObject({ level: 'error' });
    expect(hml.services.map((x) => x.name)).toEqual(['HML_APP']);
    expect(hml.rpoVsProd).toBe('same');
    expect(hml.alerts).toEqual([]);
    expect(dev.configured).toBe(false);
    expect(dev.services).toEqual([]);
  });

  it('RPO diferente da Produção vira alerta de atenção (âmbar) em Hml', async () => {
    const r = await make({
      PRODENV: rpoSummary('PRODENV', 100),
      HMLENV: rpoSummary('HMLENV', 90),
    }).environments();
    const hml = r.environments[1];
    expect(hml.rpoVsProd).toBe('different');
    expect(hml.alerts).toEqual([expect.objectContaining({ level: 'warn' })]);
  });

  it('classificação manual (envTag) manda sobre a pasta que descobriu o serviço', async () => {
    s.set('envTag.PROD_JOB', 'Desenvolvimento');
    const r = await make({}).environments();
    expect(r.environments[0].services.map((x) => x.name)).toEqual(['PROD_APP']);
    expect(r.environments[2].services.map((x) => x.name)).toEqual(['PROD_JOB']);
    expect(r.environments[2].configured).toBe(true);
  });

  it('pasta herdada de Produção não repete os serviços compartilhados', async () => {
    s.setEnvInherit('hml', 'binPath', 'prod');
    s.writeEnvField('hml', 'binPath', ''); // sem valor próprio
    const r = await make({}).environments();
    expect(r.environments[1].services).toEqual([]);
    expect(r.environments[0].services).toHaveLength(2);
  });

  it('sameRpo compara nome e tamanho', () => {
    expect(sameRpo(rpoSummary('A', 5), rpoSummary('B', 5))).toBe(true);
    expect(sameRpo(rpoSummary('A', 5), rpoSummary('B', 6))).toBe(false);
  });
});
