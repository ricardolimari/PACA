import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { RpoDeployService, type RpoConfig } from './rpo-deploy.service';
import { ScService } from './sc.service';
import { AuditLogService, SettingsRepository } from '../persistence';
import { NotifyService } from './notify.service';
import { pacaConfig } from '../config/paca.config';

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

const fakeSc = {
  query: () => Promise.resolve({ found: true, state: 'RUNNING' as const }),
} as unknown as ScService;

function cfgJson(basePath: string): string {
  return JSON.stringify({
    compilaService: 'compila',
    compilaIni: join(basePath, 'compila', 'BIN', 'appserver.ini'),
    compilaServer: 'localhost',
    prodServices: [],
    prodInis: [],
    iniServices: {},
    advplsPath: join(basePath, 'advpls', 'advpls.exe'),
    advplsArgs: '{script}',
    validateAction: 'compile',
    applyAction: 'compile',
    tdsUser: 'admin',
    tdsPsw: 'senha',
    includesDir: '',
  } satisfies RpoConfig);
}

describe('RpoDeployService.compile', () => {
  let base: string;
  let realBase: string;
  let service: RpoDeployService;
  let audit: { record: jest.Mock };
  let settings: ReturnType<typeof makeSettings>;
  const scriptsSeen: string[] = [];

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'paca-compile-test-'));
    realBase = join(base, 'protheus-test');
    const absCompilaIni = join(realBase, 'compila', 'BIN', 'appserver.ini');
    const absCompilaRpo = join(realBase, 'compila', 'rpo');
    mkdirSync(join(realBase, 'compila', 'BIN'), { recursive: true });
    mkdirSync(absCompilaRpo, { recursive: true });
    writeFileSync(absCompilaRpo + '\\dominio.rpo', 'RPO-COMPILA');
    writeFileSync(
      absCompilaIni,
      '[General]\r\nPort=9001\r\n[ENV1]\r\nSourcePath=' +
        absCompilaRpo +
        '\r\n',
    );
    mkdirSync(join(realBase, 'advpls'), { recursive: true });
    writeFileSync(join(realBase, 'advpls', 'advpls.exe'), 'dummy');
    mkdirSync(join(realBase, 'fontes'), { recursive: true });

    settings = makeSettings({ 'rpo.ENV1': cfgJson(realBase) });
    audit = { record: jest.fn() };
    const notify = { notify: jest.fn().mockResolvedValue([]) };
    service = new RpoDeployService(
      fakeSc,
      audit as unknown as AuditLogService,
      settings,
      notify as unknown as NotifyService,
    );
    pacaConfig.dataDir = join(base, 'data');

    scriptsSeen.length = 0;
    service.runner = (command, args) => {
      const scriptPath = args.find((a) => a.endsWith('.ini')) ?? '';
      scriptsSeen.push(readFileSync(scriptPath, 'latin1'));
      return Promise.resolve({
        exitCode: 0,
        stdout: '[INFO] compilado com sucesso\n',
        stderr: '',
      });
    };
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it('compila fontes via ação compile com runner mockado', async () => {
    const src = join(realBase, 'fontes', 'minha.prw');
    writeFileSync(src, 'User Function Minha()');
    const result = await service.compile('ENV1', [src], 'tester');

    expect(result.ok).toBe(true);
    expect(result.action).toBe('compile');
    expect(result.stamp).toBeDefined();
    expect(result.files).toHaveLength(1);
    expect(result.files?.[0]).toMatchObject({ name: 'minha.prw', ok: true });
    expect(scriptsSeen).toHaveLength(1);
    expect(scriptsSeen[0]).toContain('action=compile');
    expect(scriptsSeen[0]).toContain('program=');
    expect(scriptsSeen[0]).toContain('minha.prw');
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'Compilação', result: 'success' }),
    );
    // log em arquivo no padrão do deploy
    expect(existsSync(join(pacaConfig.dataDir, 'compile-logs', 'ENV1'))).toBe(
      true,
    );
    const log = await service.compileLog('ENV1');
    expect(log.stamp).toBe(result.stamp);
    expect(log.lines).toContain('Compilando 1 fonte(s)');
    // status/last-result expõem o fim da operação
    expect(service.getCompileStatus('ENV1').anyBusy).toBe(false);
    expect(service.getLastCompileResult('ENV1')?.result.ok).toBe(true);
  });

  it('marca falha por fonte e devolve erro quando o advpls falha', async () => {
    const a = join(realBase, 'fontes', 'a.prw');
    const b = join(realBase, 'fontes', 'b.prw');
    writeFileSync(a, 'a');
    writeFileSync(b, 'b');
    service.runner = () =>
      Promise.resolve({
        exitCode: 1,
        stdout: '[ERROR] b.prw: syntax error on line 3\n',
        stderr: '',
      });
    const result = await service.compile('ENV1', [a, b], 'tester');

    expect(result.ok).toBe(false);
    expect(result.error).toContain('exit');
    const byName = Object.fromEntries(
      (result.files ?? []).map((f) => [f.name, f]),
    );
    expect(byName['b.prw'].ok).toBe(false);
    expect(byName['b.prw'].excerpt).toContain('b.prw');
    expect(byName['a.prw'].ok).toBe(false);
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'Compilação', result: 'failure' }),
    );
  });

  it('rejeita patch pronto (.ptm) com mensagem amigável', async () => {
    const patch = join(realBase, 'fontes', 'fix.ptm');
    writeFileSync(patch, 'dummy');
    const result = await service.compile('ENV1', [patch], 'tester');

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/fonte|patch/i);
    expect(scriptsSeen).toHaveLength(0);
  });

  it('buildScript aceita recompile como variante do compile', () => {
    const cfg = JSON.parse(cfgJson(realBase)) as RpoConfig;
    const src = join(realBase, 'fontes', 'x.prw');
    writeFileSync(src, 'x');
    const script = service.buildScript(
      { ...cfg, applyAction: 'recompile' },
      'recompile',
      'localhost:9001',
      'ENV1',
      [src],
    );
    expect(script).toContain('action=recompile');
    expect(script).toContain('program=');
    expect(script).toContain('recompile=T');
  });
});

describe('RpoDeployService.defragRpo', () => {
  let base: string;
  let realBase: string;
  let service: RpoDeployService;
  let audit: { record: jest.Mock };
  let settings: ReturnType<typeof makeSettings>;
  const scriptsSeen: string[] = [];

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'paca-defrag-test-'));
    realBase = join(base, 'protheus-test');
    const absCompilaIni = join(realBase, 'compila', 'BIN', 'appserver.ini');
    const absCompilaRpo = join(realBase, 'compila', 'rpo');
    mkdirSync(join(realBase, 'compila', 'BIN'), { recursive: true });
    mkdirSync(absCompilaRpo, { recursive: true });
    writeFileSync(absCompilaRpo + '\\dominio.rpo', 'RPO-COMPILA');
    writeFileSync(
      absCompilaIni,
      '[General]\r\nPort=9001\r\n[ENV1]\r\nSourcePath=' +
        absCompilaRpo +
        '\r\n',
    );
    settings = makeSettings({ 'rpo.ENV1': cfgJson(realBase) });
    audit = { record: jest.fn() };
    const notify = { notify: jest.fn().mockResolvedValue([]) };
    service = new RpoDeployService(
      fakeSc,
      audit as unknown as AuditLogService,
      settings,
      notify as unknown as NotifyService,
    );
    pacaConfig.dataDir = join(base, 'data');

    scriptsSeen.length = 0;
    service.runner = (command, args) => {
      const scriptPath = args.find((a) => a.endsWith('.ini')) ?? '';
      scriptsSeen.push(readFileSync(scriptPath, 'latin1'));
      return Promise.resolve({
        exitCode: 0,
        stdout:
          '[INFO] Starting RPO defragmentation.\n[LOG] RPO successfully defragged.\n',
        stderr: '',
      });
    };
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it('monta script com ação defragRPO sem patchFile', () => {
    const cfg = JSON.parse(cfgJson(realBase)) as RpoConfig;
    const script = service.buildScript(
      cfg,
      'defragRPO',
      'localhost:9001',
      'ENV1',
      [],
    );
    expect(script).toContain('[defragRPO]');
    expect(script).toContain('action=defragRPO');
    expect(script).not.toContain('patchFile=');
  });

  it('desfragmenta via runner mockado, com lock, log e last-result', async () => {
    const result = await service.defragRpo('ENV1', 'tester');

    expect(result.ok).toBe(true);
    expect(result.action).toBe('defragRPO');
    expect(result.stamp).toBeDefined();
    expect(scriptsSeen).toHaveLength(1);
    expect(scriptsSeen[0]).toContain('action=defragRPO');
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'Desfragmentação de RPO',
        result: 'success',
      }),
    );
    const log = await service.defragLog('ENV1');
    expect(log.stamp).toBe(result.stamp);
    expect(log.lines).toContain('Desfragmentando RPO do compila');
    expect(service.getLastDefragResult('ENV1')?.result.ok).toBe(true);
    expect(service.getBusyKinds()).toEqual({});
  });

  it('falha do advpls vira erro com log e last-result', async () => {
    service.runner = () =>
      Promise.resolve({
        exitCode: 3,
        stdout: '[ERROR] RPO em uso\n',
        stderr: '',
      });
    const result = await service.defragRpo('ENV1', 'tester');

    expect(result.ok).toBe(false);
    expect(result.error).toContain('exit');
    expect(service.getLastDefragResult('ENV1')?.result.ok).toBe(false);
  });
});
