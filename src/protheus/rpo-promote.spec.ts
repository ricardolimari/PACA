import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { RpoDeployService } from './rpo-deploy.service';
import { ScService } from './sc.service';
import { NotifyService } from './notify.service';
import { AuditLogService, SettingsRepository } from '../persistence';
import { DatabaseService } from '../persistence/database.service';
import { pacaConfig } from '../config/paca.config';

function realSettings(): SettingsRepository {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  return new SettingsRepository({ instance: db } as unknown as DatabaseService);
}

function cfg(ini: string, svc: string): string {
  return JSON.stringify({
    compilaService: 'compila',
    compilaIni: '',
    compilaServer: 'localhost',
    prodServices: [svc],
    prodInis: [ini],
    iniServices: { [ini]: svc },
    advplsPath: '',
    advplsArgs: '{script}',
    validateAction: 'patchValidate',
    applyAction: 'patchApply',
    includesDir: '',
  });
}

describe('RpoDeployService — Promover RPO', () => {
  let base: string;
  let prodRpo: string;
  let hmlRpo: string;
  let settings: SettingsRepository;
  let audit: { record: jest.Mock };
  let sc: { query: jest.Mock; stop: jest.Mock; restart: jest.Mock };
  let service: RpoDeployService;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'paca-promote-'));
    prodRpo = join(base, 'prod', 'rpo');
    hmlRpo = join(base, 'hml', 'rpo');
    mkdirSync(prodRpo, { recursive: true });
    mkdirSync(hmlRpo, { recursive: true });
    mkdirSync(join(base, 'prod', 'BIN'), { recursive: true });
    mkdirSync(join(base, 'hml', 'BIN'), { recursive: true });
    const prodIni = join(base, 'prod', 'BIN', 'appserver.ini');
    const hmlIni = join(base, 'hml', 'BIN', 'appserver.ini');
    writeFileSync(prodIni, `[ENVP]\r\nSourcePath=${prodRpo}\r\n`);
    writeFileSync(hmlIni, `[ENVH]\r\nSourcePath=${hmlRpo}\r\n`);
    writeFileSync(join(prodRpo, 'tttp120.rpo'), 'RPO-DE-PRODUCAO');
    writeFileSync(join(prodRpo, 'tttm120.rpo'), 'MENUS-PROD');
    writeFileSync(join(hmlRpo, 'tttp120.rpo'), 'RPO-ANTIGO-HML');
    writeFileSync(join(hmlRpo, 'notas.txt'), 'não mexer');

    settings = realSettings();
    settings.set('rpo.PRODENV', cfg(prodIni, 'svcprod'));
    settings.set('rpo.HMLENV', cfg(hmlIni, 'svchml'));
    settings.writeEnvField('prod', 'rpoEnv', 'PRODENV');
    settings.writeEnvField('hml', 'rpoEnv', 'HMLENV');

    audit = { record: jest.fn() };
    sc = {
      query: jest.fn().mockResolvedValue({ found: true, state: 'RUNNING' }),
      stop: jest.fn().mockResolvedValue({ found: true, state: 'STOPPED' }),
      restart: jest.fn().mockResolvedValue({ found: true, state: 'RUNNING' }),
    };
    service = new RpoDeployService(
      sc as unknown as ScService,
      audit as unknown as AuditLogService,
      settings,
      { notify: jest.fn().mockResolvedValue([]) } as unknown as NotifyService,
    );
    pacaConfig.dataDir = join(base, 'data');
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it('plano: origem, arquivos .rpo e destinos com serviço', async () => {
    const r = await service.planPromote('prod', 'hml');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.plan.sourceFolder).toBe(prodRpo);
    expect(r.plan.rpoFiles.map((f) => f.name).sort()).toEqual([
      'tttm120.rpo',
      'tttp120.rpo',
    ]);
    expect(r.plan.targets).toHaveLength(1);
    expect(r.plan.targets[0].folder).toBe(hmlRpo);
    expect(r.plan.targets[0].services).toEqual(['svchml']);
  });

  it('recusa mesma etiqueta e etiqueta sem ambiente de RPO', async () => {
    expect((await service.planPromote('hml', 'hml')).ok).toBe(false);
    const noEnv = await service.planPromote('prod', 'dev');
    expect(noEnv.ok).toBe(false);
    expect(noEnv.ok === false && noEnv.error).toContain('Desenvolvimento');
  });

  it('permite promover para Produção (a confirmação reforçada fica na tela)', async () => {
    const r = await service.planPromote('hml', 'prod');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.plan.to).toBe('prod');
    expect(r.plan.targets[0].folder).toBe(prodRpo);
  });

  it('escolhe RPO padrão, custom ou ambos', async () => {
    writeFileSync(join(prodRpo, 'custom.rpo'), 'CUSTOM-PROD');
    const names = async (k: 'standard' | 'custom' | 'both') => {
      const r = await service.planPromote('prod', 'hml', k);
      return r.ok ? r.plan.rpoFiles.map((f) => f.name).sort() : r.error;
    };
    expect(await names('both')).toEqual(['custom.rpo', 'tttm120.rpo', 'tttp120.rpo']);
    expect(await names('standard')).toEqual(['tttm120.rpo', 'tttp120.rpo']);
    expect(await names('custom')).toEqual(['custom.rpo']);
    rmSync(join(prodRpo, 'custom.rpo'));
    expect(await names('custom')).toContain('não tem RPO custom');
  });

  it('promove: Homologação passa a ter o RPO da Produção, sem sobras e sem histórico', async () => {
    const r = await service.promoteRpo('prod', 'hml', 'ana');
    expect(r.ok).toBe(true);
    expect(readFileSync(join(hmlRpo, 'tttp120.rpo'), 'utf8')).toBe(
      'RPO-DE-PRODUCAO',
    );
    expect(readFileSync(join(hmlRpo, 'tttm120.rpo'), 'utf8')).toBe(
      'MENUS-PROD',
    );
    // arquivo alheio ao RPO intocado; nenhum resto da troca
    expect(readFileSync(join(hmlRpo, 'notas.txt'), 'utf8')).toBe('não mexer');
    expect(readdirSync(hmlRpo).filter((n) => n.includes('.paca-'))).toEqual([]);
    // Produção (origem) intocada
    expect(readFileSync(join(prodRpo, 'tttp120.rpo'), 'utf8')).toBe(
      'RPO-DE-PRODUCAO',
    );
    // serviço de Homologação parado e religado; o de Produção nem foi tocado
    expect(sc.stop).toHaveBeenCalledWith('svchml');
    expect(sc.restart).toHaveBeenCalledWith('svchml');
    expect(sc.stop).not.toHaveBeenCalledWith('svcprod');
    // sem histórico de versões
    expect(await service.listHistory('HMLENV')).toEqual([]);
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        actor: 'ana',
        action: 'Promoção de RPO',
        target: 'prod → hml',
        result: 'success',
      }),
    );
  });

  it('serviço que já estava parado continua parado', async () => {
    sc.query.mockResolvedValue({ found: true, state: 'STOPPED' });
    const r = await service.promoteRpo('prod', 'hml');
    expect(r.ok).toBe(true);
    expect(sc.stop).not.toHaveBeenCalled();
    expect(sc.restart).not.toHaveBeenCalled();
    expect(readFileSync(join(hmlRpo, 'tttp120.rpo'), 'utf8')).toBe(
      'RPO-DE-PRODUCAO',
    );
  });

  it('falha ao parar o serviço: destino fica como estava, sem sobras', async () => {
    sc.stop.mockResolvedValue({
      found: true,
      state: 'STOP_PENDING',
      stuck: { pid: 4321 },
    });
    const r = await service.promoteRpo('prod', 'hml');
    expect(r.ok).toBe(false);
    expect(readFileSync(join(hmlRpo, 'tttp120.rpo'), 'utf8')).toBe(
      'RPO-ANTIGO-HML',
    );
    expect(existsSync(join(hmlRpo, 'tttm120.rpo'))).toBe(false);
    expect(readdirSync(hmlRpo).filter((n) => n.includes('.paca-'))).toEqual([]);
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'Promoção de RPO', result: 'failure' }),
    );
  });
  describe('escolha de ambientes (origem e destino)', () => {
    let limaRpo: string;
    let exclRpo: string;
    let compRpo: string;
    let wsRpo: string;
    let hmlIni: string;

    beforeEach(() => {
      limaRpo = join(base, 'prod', 'lima');
      exclRpo = join(base, 'prod', 'excl');
      compRpo = join(base, 'prod', 'compila');
      wsRpo = join(base, 'prod', 'ws');
      for (const d of [limaRpo, exclRpo, compRpo, wsRpo]) {
        mkdirSync(d, { recursive: true });
        writeFileSync(join(d, 'tttp120.rpo'), `RPO-${d.split(/[\/]/).pop()}`);
      }
      const iniA = join(base, 'prod', 'BIN', 'a.ini');
      const iniB = join(base, 'prod', 'BIN', 'b.ini');
      writeFileSync(iniA, `[LIMA]
SourcePath=${limaRpo}
`);
      writeFileSync(
        iniB,
        `[LIMA_EXCLUSIVO]
SourcePath=${exclRpo}
[COMPILA]
SourcePath=${compRpo}
[LIMA_WS]
SourcePath=${wsRpo}
`,
      );
      settings.set(
        'rpo.PRODENV',
        JSON.stringify({
          ...JSON.parse(cfg(iniA, 'svcA')),
          prodInis: [iniA, iniB],
          iniServices: { [iniA]: 'svcA', [iniB]: 'svcB' },
          compilaIni: iniB,
          compilaEnvironment: 'COMPILA',
        }),
      );
      hmlIni = join(base, 'hml', 'BIN', 'appserver.ini');
    });

    it('lista todos os ambientes dos appservers, menos o compila', async () => {
      const r = await service.listPromoteEnvironments('prod');
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.environments.map((e) => e.name)).toEqual([
        'LIMA',
        'LIMA_EXCLUSIVO',
        'LIMA_WS',
      ]);
      const excl = r.environments.find((e) => e.name === 'LIMA_EXCLUSIVO');
      expect(excl?.sharedWith).toEqual(['COMPILA', 'LIMA_WS']);
      expect(excl?.services).toEqual(['svcB']);
    });

    it('inclui ambientes de .ini da pasta bin que não estão cadastrados como produção', async () => {
      const extraRpo = join(base, 'prod', 'extra');
      mkdirSync(extraRpo, { recursive: true });
      writeFileSync(
        join(base, 'prod', 'BIN', 'c.ini'),
        `[EXTRA]
SourcePath=${extraRpo}
`,
      );
      const before = await service.listPromoteEnvironments('prod');
      expect(before.ok && before.environments.map((e) => e.name)).not.toContain(
        'EXTRA',
      );
      settings.writeEnvField('prod', 'binPath', join(base, 'prod', 'BIN'));
      const r = await service.listPromoteEnvironments('prod');
      expect(r.ok && r.environments.map((e) => e.name)).toContain('EXTRA');
      expect(r.ok && r.environments.map((e) => e.name)).not.toContain(
        'COMPILA',
      );
    });

    it('origem escolhida: copia o RPO daquele ambiente', async () => {
      const envs = await service.listPromoteEnvironments('prod');
      if (!envs.ok) throw new Error(envs.error);
      const ws = envs.environments.find((e) => e.name === 'LIMA_WS')!;
      const r = await service.planPromote('prod', 'hml', 'both', {
        fromEnv: ws.id,
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.plan.sourceFolder).toBe(wsRpo);
      expect(r.plan.sourceEnvName).toBe('LIMA_WS');
    });

    it('recusa o compila como origem', async () => {
      const r = await service.planPromote('prod', 'hml', 'both', {
        fromEnv: `${join(base, 'prod', 'BIN', 'b.ini')}::COMPILA`,
      });
      expect(r.ok).toBe(false);
    });

    it('destino escolhido: só aquele ambiente e avisa o reinício colateral', async () => {
      const envs = await service.listPromoteEnvironments('prod');
      if (!envs.ok) throw new Error(envs.error);
      const lima = envs.environments.find((e) => e.name === 'LIMA')!;
      const excl = envs.environments.find((e) => e.name === 'LIMA_EXCLUSIVO')!;
      // hml → prod, só LIMA_EXCLUSIVO como destino
      const r = await service.planPromote('hml', 'prod', 'both', {
        toEnvs: [excl.id],
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.plan.targets.map((t) => t.folder)).toEqual([exclRpo]);
      expect(r.plan.targetEnvNames).toEqual(['LIMA_EXCLUSIVO']);
      expect(r.plan.alsoRestarted).toEqual(['COMPILA', 'LIMA_WS']);
      expect(lima.folder).toBe(limaRpo);
      void hmlIni;
    });
  });
});
