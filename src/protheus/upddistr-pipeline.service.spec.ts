import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { UpddistrPipelineService } from './upddistr-pipeline.service';
import { DictionaryService } from './dictionary.service';
import { MaintenanceService } from './maintenance.service';
import { RpoDeployService } from './rpo-deploy.service';
import { AuditLogService, SettingsRepository } from '../persistence';
import { pacaConfig } from '../config/paca.config';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('UpddistrPipelineService (UPDDISTR encadeado ao deploy)', () => {
  let base: string;
  let service: UpddistrPipelineService;
  let dictionary: {
    prepare: jest.Mock;
    run: jest.Mock;
  };
  let maintenance: {
    reconcile: jest.Mock;
    setExclusive: jest.Mock;
  };
  let rpo: {
    resolveDictTarget: jest.Mock;
    getConfig: jest.Mock;
  };
  let settingsStore: Record<string, string>;
  let settings: SettingsRepository;
  let audit: { record: jest.Mock };

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'paca-pipeline-test-'));
    pacaConfig.dataDir = join(base, 'data');

    dictionary = {
      prepare: jest.fn(() =>
        Promise.resolve({
          ok: true,
          backupDir: join(base, 'backup'),
          removed: [],
          copied: [],
          log: 'preparado',
        }),
      ),
      run: jest.fn(() =>
        Promise.resolve({ ok: true, stamp: 's1', markers: ['M'] }),
      ),
    };
    maintenance = {
      reconcile: jest.fn(() =>
        Promise.resolve({ active: false, snapshot: null, pendingStopped: [] }),
      ),
      setExclusive: jest.fn(() => Promise.resolve({ ok: true })),
    };
    rpo = {
      resolveDictTarget: jest.fn(() =>
        Promise.resolve({
          systemLoadPath: join(base, 'protheus_data', 'systemload'),
          divergent: [],
        }),
      ),
      getConfig: jest.fn(() => ({ iniServices: {} })),
    };
    settingsStore = {};
    settings = {
      get: jest.fn((key: string) => settingsStore[key] ?? null),
    } as unknown as SettingsRepository;
    audit = { record: jest.fn() };

    service = new UpddistrPipelineService(
      dictionary as unknown as DictionaryService,
      maintenance as unknown as MaintenanceService,
      rpo as unknown as RpoDeployService,
      settings,
      audit as unknown as AuditLogService,
    );
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it('resolveJobService: override vence, senão usa o exclusivo da Config', () => {
    settingsStore['maintenance.exclusiveService'] = 'EXCL_SVC';
    expect(service.resolveJobService('JOB_X')).toBe('JOB_X');
    expect(service.resolveJobService()).toBe('EXCL_SVC');
    expect(service.defaultJobService()).toBe('EXCL_SVC');
  });

  it('resolveJobService: sem override nem Config, lança erro amigável', () => {
    expect(() => service.resolveJobService()).toThrow(
      /Nenhum serviço do job definido/,
    );
    expect(service.defaultJobService()).toBe('');
  });

  it('runAfterDeploy: exclusivo → prepare → run → libera (ordem garantida)', async () => {
    settingsStore['maintenance.exclusiveService'] = 'EXCL_SVC';
    const uploadDir = join(base, 'uploads', 'u1');
    mkdirSync(join(uploadDir, '_dicionario'), { recursive: true });
    const dictPaths = [join(uploadDir, '_dicionario', 'sxsbra.txt')];

    const result = await service.runAfterDeploy(
      'ENV1',
      dictPaths,
      {},
      'tester',
    );

    expect(result.ok).toBe(true);
    expect(result.jobService).toBe('EXCL_SVC');
    // Ativou no job e liberou no finally (2 chamadas: on + off).
    expect(maintenance.setExclusive).toHaveBeenNthCalledWith(
      1,
      true,
      'EXCL_SVC',
      'tester',
    );
    expect(maintenance.setExclusive).toHaveBeenNthCalledWith(
      2,
      false,
      undefined,
      'tester',
    );
    expect(dictionary.prepare).toHaveBeenCalledTimes(1);
    expect(dictionary.run).toHaveBeenCalledTimes(1);
    // Run recebe o backup recém-criado (sem depender de memória).
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    expect(dictionary.run.mock.calls[0][1]).toMatchObject({
      backupDir: join(base, 'backup'),
      jobService: 'EXCL_SVC',
    });
  });

  it('runAfterDeploy: exclusivo já ativo — não ativa nem libera, só roda', async () => {
    maintenance.reconcile.mockResolvedValue({
      active: true,
      snapshot: {},
      pendingStopped: [],
    });
    settingsStore['maintenance.exclusiveService'] = 'EXCL_SVC';
    const uploadDir = join(base, 'uploads', 'u1');
    mkdirSync(uploadDir, { recursive: true });
    const dictPaths = [join(uploadDir, 'sxsbra.txt')];

    const result = await service.runAfterDeploy(
      'ENV1',
      dictPaths,
      {},
      'tester',
    );

    expect(result.ok).toBe(true);
    expect(result.exclusiveAlreadyActive).toBe(true);
    expect(maintenance.setExclusive).not.toHaveBeenCalled();
  });

  it('runAfterDeploy: falha no prepare libera o exclusivo e retorna ok:false', async () => {
    settingsStore['maintenance.exclusiveService'] = 'EXCL_SVC';
    dictionary.prepare.mockResolvedValueOnce({
      ok: false,
      error: 'falha simulada',
      log: 'log',
    });
    const uploadDir = join(base, 'uploads', 'u1');
    mkdirSync(uploadDir, { recursive: true });

    const result = await service.runAfterDeploy(
      'ENV1',
      [join(uploadDir, 'x.txt')],
      {},
      'tester',
    );

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/falha simulada/);
    expect(dictionary.run).not.toHaveBeenCalled();
    // Liberou mesmo na falha (senão produção amanhece parada).
    expect(maintenance.setExclusive).toHaveBeenCalledTimes(2);
    expect(maintenance.setExclusive).toHaveBeenNthCalledWith(
      2,
      false,
      undefined,
      'tester',
    );
  });

  it('runAfterDeploy: sem job e sem Config, falha sem tocar no exclusivo', async () => {
    const result = await service.runAfterDeploy('ENV1', [], {});
    expect(result.ok).toBe(false);
    expect(maintenance.setExclusive).not.toHaveBeenCalled();
    expect(dictionary.prepare).not.toHaveBeenCalled();
  });

  it('pruneOldBackups: mantém os últimos 10 do ambiente', async () => {
    const root = join(pacaConfig.dataDir, 'backups', 'dictionary');
    mkdirSync(root, { recursive: true });
    for (let i = 1; i <= 12; i++) {
      mkdirSync(join(root, `dict_ENV1_2026-01-${String(i).padStart(2, '0')}`), {
        recursive: true,
      });
    }
    service.pruneOldBackups('ENV1');
    await sleep(500);
    const remaining = readdirSync(root)
      .filter((d) => d.startsWith('dict_ENV1_'))
      .sort();
    expect(remaining).toHaveLength(10);
    expect(existsSync(join(root, 'dict_ENV1_2026-01-01'))).toBe(false);
    expect(existsSync(join(root, 'dict_ENV1_2026-01-02'))).toBe(false);
    expect(existsSync(join(root, 'dict_ENV1_2026-01-12'))).toBe(true);
  });
});
