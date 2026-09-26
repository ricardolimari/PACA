import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync, existsSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as iconv from 'iconv-lite';
import { ProtheusDiscoveryService } from './discovery.service';
import { ProtheusEnvironment } from './protheus-environment';
import {
  UtilsService,
  validateDriveLetter,
  validateWindowsPathInput,
  HIGH_PERFORMANCE_GUID,
  SCPING_DOCS_URL,
} from './utils.service';
import { AuditLogService, SettingsRepository } from '../persistence';
import { pacaConfig } from '../config/paca.config';

jest.mock('node:child_process', () => ({
  execFile: jest.fn(),
}));

import { execFile } from 'node:child_process';

const mockedExecFile = execFile as jest.MockedFunction<typeof execFile>;

const POWER_BALANCED_PT =
  'ID do esquema de energia: 381b4222-f694-41f0-9685-ff5bb260df2e  (Equilibrado)';
const POWER_HIGH_PT =
  'ID do esquema de energia: 8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c  (Alto desempenho)';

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

interface EnvOptions {
  serviceName: string;
  binPath: string;
  rootPath?: string;
  sourcePath?: string;
  tcpPort?: number;
  dbServer?: string;
  dbPort?: number;
  type?: 'appserver' | 'dbaccess';
}

function makeEnv(opts: EnvOptions): ProtheusEnvironment {
  const config: Record<string, Record<string, string>> = {};
  const section: Record<string, string> = {};
  if (opts.rootPath) section['RootPath'] = opts.rootPath;
  if (opts.sourcePath) section['SourcePath'] = opts.sourcePath;
  if (Object.keys(section).length > 0) config['ENV1'] = section;
  if (opts.tcpPort) config['TCP'] = { Port: String(opts.tcpPort) };
  if (opts.dbServer) {
    config['DBAccess'] = {
      Server: opts.dbServer,
      ...(opts.dbPort ? { Port: String(opts.dbPort) } : {}),
    };
  }
  return new ProtheusEnvironment({
    iniPath: join(opts.binPath, opts.dbServer ? 'dbaccess.ini' : 'appserver.ini'),
    serviceName: opts.serviceName,
    serviceDisplayName: opts.serviceName,
    type: opts.type ?? 'appserver',
    config,
  });
}

function makeService(opts?: {
  envs?: ProtheusEnvironment[];
  settings?: Record<string, string>;
}) {
  const envs = opts?.envs ?? [];
  const discovery = {
    discoverFolder: jest.fn().mockResolvedValue(envs),
    discoverSpecial: jest.fn().mockResolvedValue(null),
  } as unknown as ProtheusDiscoveryService & { discoverFolder: jest.Mock };
  const settings = makeSettings({
    lastBinPath: join('C:', 'TOTVS', 'BIN'),
    ...(opts?.settings ?? {}),
  });
  const audit = { record: jest.fn() } as unknown as AuditLogService & {
    record: jest.Mock;
  };
  const service = new UtilsService(discovery, settings, audit);
  return { service, discovery, settings, audit };
}

/** Instala handler determinístico para execFile (nunca spawnar nada real). */
function installExec(handler: (file: string, argv: string[]) => string) {
  mockedExecFile.mockImplementation((...args: unknown[]) => {
    const file = String(args[0]);
    const argv = Array.isArray(args[1]) ? (args[1] as string[]) : [];
    const callback = args[args.length - 1] as (
      err: Error | null,
      result?: { stdout: string; stderr: string },
    ) => void;
    try {
      const stdout = handler(file, argv);
      callback(null, { stdout, stderr: '' });
    } catch (error) {
      callback(error as Error);
    }
    return {} as never;
  });
}

interface ExecScenario {
  power?: string;
  indexing?: string | null;
  defenderError?: boolean;
  exclusions?: string[];
}

/** Handler padrão: powercfg pt-BR + PowerShell (Win32_Volume / Defender). */
function scenarioExec(scenario: ExecScenario = {}) {
  return (file: string, argv: string[]): string => {
    if (file === 'powercfg') {
      if (argv[0] === '/getactivescheme') return scenario.power ?? POWER_BALANCED_PT;
      return '';
    }
    if (file === 'powershell.exe') {
      const cmd = argv[argv.length - 1] ?? '';
      if (cmd.includes('Add-MpPreference')) return '';
      if (cmd.includes('Get-MpPreference')) {
        if (scenario.defenderError) {
          throw new Error('Get-MpPreference : o cmdlet não existe');
        }
        const exclusions = (scenario.exclusions ?? ['C:\\Protheus']).join('\r\n');
        return cmd.includes('---PATH---')
          ? `---PATH---\r\n${exclusions}\r\n---PROCESS---\r\nappserver.exe\r\n`
          : `${exclusions}\r\n`;
      }
      if (cmd.includes('SetIndexing')) {
        return 'BEFORE=True\r\nAFTER=False\r\n';
      }
      if (cmd.includes('Win32_Volume')) {
        if (scenario.indexing === null) return 'ABSENT';
        return `TYPE=3\r\nINDEXING=${scenario.indexing ?? 'True'}`;
      }
      return '';
    }
    return '';
  };
}

function writeCp1252Ini(path: string, content: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, iconv.encode(content, 'cp1252'));
  return path;
}

describe('UtilsService — validação de entrada', () => {
  it('valida forma de caminho Windows: drive ou UNC; rejeita "foo"', () => {
    expect(validateWindowsPathInput('C:\\dados', 'caminho')).toBe('C:\\dados');
    expect(validateWindowsPathInput('e:/pasta')).toBe('e:/pasta');
    expect(validateWindowsPathInput('\\\\servidor\\pasta')).toBe('\\\\servidor\\pasta');
    expect(() => validateWindowsPathInput('foo', 'caminho')).toThrow(
      /caminho inválido: "foo"/,
    );
    expect(() => validateWindowsPathInput('  ', 'caminho')).toThrow(
      /Informe "caminho"/,
    );
  });

  it('valida letra de unidade (A-Z)', () => {
    expect(validateDriveLetter('e')).toBe('E');
    expect(() => validateDriveLetter('EE')).toThrow(/única letra/);
    expect(() => validateDriveLetter('1')).toThrow(/única letra/);
    expect(() => validateDriveLetter(undefined)).toThrow(/única letra/);
  });
});

describe('UtilsService — checkup de performance', () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'paca-utils-'));
    mockedExecFile.mockReset();
  });

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('executa as 12 verificações sem rejeitar e classifica cada uma', async () => {
    const root = join(tmpRoot, 'protheus_data');
    const systemDir = join(root, 'system');
    mkdirSync(systemDir, { recursive: true });
    writeFileSync(join(systemDir, 'sc1.tmp'), 'tmp-content');
    writeFileSync(join(systemDir, 'sc2.log'), 'log-content');
    writeFileSync(join(systemDir, 'keep.txt'), 'keep-me');
    const licenseIni = writeCp1252Ini(
      join(tmpRoot, 'license', 'appserver.ini'),
      '[GENERAL]\r\nShowStatus=1\r\n',
    );
    const dbaccessIni = writeCp1252Ini(
      join(tmpRoot, 'dbaccess', 'dbaccess.ini'),
      '[DBAccess]\r\nServer=outro-host\r\nTraceIndex=0\r\n',
    );
    const env = makeEnv({
      serviceName: 'APP_PROD',
      binPath: join(tmpRoot, 'bin'),
      rootPath: root,
      sourcePath: join(root, 'rpo'),
    });
    const { service } = makeService({
      envs: [env],
      settings: { lastLicensePath: licenseIni, lastDbaPath: dbaccessIni },
    });
    installExec(
      scenarioExec({ power: POWER_BALANCED_PT, indexing: 'False', exclusions: [root] }),
    );

    const report = await service.getCheckup();

    expect(report.ok).toBe(true);
    expect(report.hostname).toBe(hostname());
    expect(report.results).toHaveLength(12);
    const byId = new Map(report.results.map((r) => [r.id, r]));
    // system-files: 3 arquivos, 2 limpáveis → ok (abaixo de 6000)
    expect(byId.get('system-files')?.status).toBe('ok');
    expect(byId.get('system-files')?.detail).toContain('3 arquivo(s)');
    expect(byId.get('system-files')?.detail).toContain('2 temporário');
    // power-plan: Equilibrado → warn com fixAction
    expect(byId.get('power-plan')?.status).toBe('warn');
    expect(byId.get('power-plan')?.fixAction).toBe('high-performance');
    // disk-indexing: False → ok
    expect(byId.get('disk-indexing')?.status).toBe('ok');
    // defender: RootPath coberto → ok
    expect(byId.get('defender-exclusions')?.status).toBe('ok');
    // showstatus: 1 → warn
    expect(byId.get('showstatus')?.status).toBe('warn');
    expect(byId.get('showstatus')?.detail).toContain('ShowStatus=1');
    // traceindex: 0 → ok
    expect(byId.get('traceindex')?.status).toBe('ok');
    // index-monitor: ausente → ok
    expect(byId.get('index-monitor')?.status).toBe('ok');
    // appserver-cohesion: 1 RootPath → ok
    expect(byId.get('appserver-cohesion')?.status).toBe('ok');
    // dbaccess-colocation: outro host → ok
    expect(byId.get('dbaccess-colocation')?.status).toBe('ok');
    // latency: sem porta TCP → ok sem alvos
    expect(byId.get('latency')?.status).toBe('ok');
    expect(byId.get('latency')?.detail).toContain('Nenhum alvo');
    // versions: só 1 appserver → ok sem comparação
    expect(byId.get('versions')?.status).toBe('ok');
    // smartclient-advice: dica informativa com docs do SCPing
    expect(byId.get('smartclient-advice')?.status).toBe('ok');
    expect(byId.get('smartclient-advice')?.fixAction).toBeNull();
    expect(byId.get('smartclient-advice')?.docsUrl).toBe(SCPING_DOCS_URL);
  });

  it(
    'system-files: acima do limite TOTVS (6000) é warn com fixAction de limpeza',
    async () => {
      const root = join(tmpRoot, 'protheus_data');
      const systemDir = join(root, 'system');
      mkdirSync(systemDir, { recursive: true });
      writeFileSync(join(systemDir, 'sc1.tmp'), 'x');
      writeFileSync(join(systemDir, 'sc2.log'), 'y');
      writeFileSync(join(systemDir, 'sc3'), 'z');
      // 5998 fora do padrão + 3 limpáveis = 6001 arquivos (> 6000)
      for (let i = 0; i < 5998; i++) {
        writeFileSync(join(systemDir, `dado${String(i).padStart(4, '0')}.txt`), '');
      }
      const env = makeEnv({
        serviceName: 'APP_PROD',
        binPath: join(tmpRoot, 'bin'),
        rootPath: root,
      });
      const { service } = makeService({ envs: [env] });
      installExec(scenarioExec());

      const report = await service.getCheckup();
      const item = report.results.find((r) => r.id === 'system-files');

      expect(item?.status).toBe('warn');
      expect(item?.fixAction).toBe('system-cleanup');
      expect(item?.detail).toContain('6001 arquivo(s)');
      expect(item?.detail).toContain('3 temporário');
    },
    30000,
  );

  it('system-files: pasta system inexistente → ok com "pasta system não encontrada"', async () => {
    const root = join(tmpRoot, 'protheus_data');
    const env = makeEnv({
      serviceName: 'APP_PROD',
      binPath: join(tmpRoot, 'bin'),
      rootPath: root,
    });
    const { service } = makeService({ envs: [env] });
    installExec(scenarioExec());

    const report = await service.getCheckup();
    const item = report.results.find((r) => r.id === 'system-files');

    expect(item?.status).toBe('ok');
    expect(item?.detail).toContain('pasta system não encontrada');
  });

  it('power-plan: Alto Desempenho é ok; Equilibrado é warn', async () => {
    const { service } = makeService();
    installExec(scenarioExec({ power: POWER_HIGH_PT }));
    let report = await service.getCheckup();
    let item = report.results.find((r) => r.id === 'power-plan');
    expect(item?.status).toBe('ok');
    expect(item?.fixAction).toBeNull();

    installExec(scenarioExec({ power: POWER_BALANCED_PT }));
    report = await service.getCheckup();
    item = report.results.find((r) => r.id === 'power-plan');
    expect(item?.status).toBe('warn');
    expect(item?.fixAction).toBe('high-performance');
  });

  it('disk-indexing: IndexingEnabled=True é warn; volume ausente é ok', async () => {
    const root = join('C:', 'Protheus', 'protheus_data');
    const env = makeEnv({
      serviceName: 'APP_PROD',
      binPath: join('C:', 'Protheus', 'bin'),
      rootPath: root,
    });
    const { service } = makeService({ envs: [env] });
    installExec(scenarioExec({ indexing: 'True' }));
    let report = await service.getCheckup();
    let item = report.results.find((r) => r.id === 'disk-indexing');
    expect(item?.status).toBe('warn');
    expect(item?.detail).toContain('C:');

    installExec(scenarioExec({ indexing: null }));
    report = await service.getCheckup();
    item = report.results.find((r) => r.id === 'disk-indexing');
    expect(item?.status).toBe('ok');
    expect(item?.detail).toContain('não encontrado');
  });

  it('defender-exclusions: caminho sem cobertura é warn listando os faltantes', async () => {
    const root = join('C:', 'Protheus', 'protheus_data');
    const env = makeEnv({
      serviceName: 'APP_PROD',
      binPath: join('C:', 'Protheus', 'bin'),
      rootPath: root,
      sourcePath: join(root, 'rpo'),
    });
    const { service } = makeService({ envs: [env] });
    installExec(scenarioExec({ exclusions: ['C:\\OutraPasta'] }));

    const report = await service.getCheckup();
    const item = report.results.find((r) => r.id === 'defender-exclusions');

    expect(item?.status).toBe('warn');
    expect(item?.fixAction).toBe('defender-exclusions');
    const missing = (item?.data as { missing?: string[] } | undefined)?.missing ?? [];
    expect(missing).toContain(root);
    expect(missing).toContain(join(root, 'rpo'));
  });

  it('defender-exclusions: antivírus não-Defender é ok com nota manual', async () => {
    const { service } = makeService();
    installExec(scenarioExec({ defenderError: true }));

    const report = await service.getCheckup();
    const item = report.results.find((r) => r.id === 'defender-exclusions');

    expect(item?.status).toBe('ok');
    expect(item?.detail).toContain('Antivírus não-Defender');
  });

  it('showstatus/traceindex/index-monitor: flags ligadas são warn (ini CP1252)', async () => {
    const licenseIni = writeCp1252Ini(
      join(tmpRoot, 'license', 'appserver.ini'),
      '[License]\r\nShowStatus=1\r\n',
    );
    const dbaccessIni = writeCp1252Ini(
      join(tmpRoot, 'dbaccess', 'dbaccess.ini'),
      '[DBAccess]\r\nTraceIndex=1\r\n[General]\r\nINDEXMONITOR=1\r\n',
    );
    const { service } = makeService({
      settings: { lastLicensePath: licenseIni, lastDbaPath: dbaccessIni },
    });
    installExec(scenarioExec());

    const report = await service.getCheckup();
    const byId = new Map(report.results.map((r) => [r.id, r]));

    expect(byId.get('showstatus')?.status).toBe('warn');
    expect(byId.get('traceindex')?.status).toBe('warn');
    expect(byId.get('index-monitor')?.status).toBe('warn');
  });

  it('dbaccess-colocation: banco na mesma máquina do DBAccess é crítico', async () => {
    const dbaccessIni = writeCp1252Ini(
      join(tmpRoot, 'dbaccess', 'dbaccess.ini'),
      `[DBAccess]\r\nServer=${hostname()}\r\n`,
    );
    const { service } = makeService({
      settings: { lastDbaPath: dbaccessIni },
    });
    installExec(scenarioExec());

    const report = await service.getCheckup();
    const item = report.results.find((r) => r.id === 'dbaccess-colocation');

    expect(item?.status).toBe('critical');
    expect(item?.detail).toContain('MESMA máquina');
  });

  it('appserver-cohesion: RootPaths divergentes são warn; iguais são ok', async () => {
    const envA = makeEnv({
      serviceName: 'APP_A',
      binPath: join('C:', 'bin'),
      rootPath: join('C:', 'protheus_data_a'),
    });
    const envB = makeEnv({
      serviceName: 'APP_B',
      binPath: join('C:', 'bin2'),
      rootPath: join('C:', 'protheus_data_b'),
    });
    const { service } = makeService({ envs: [envA, envB] });
    installExec(scenarioExec());

    let report = await service.getCheckup();
    let item = report.results.find((r) => r.id === 'appserver-cohesion');
    expect(item?.status).toBe('warn');
    expect(item?.detail).toContain('APP_A');

    const envC = makeEnv({
      serviceName: 'APP_C',
      binPath: join('C:', 'bin3'),
      rootPath: join('C:', 'protheus_data_a'),
    });
    const { service: service2 } = makeService({ envs: [envA, envC] });
    report = await service2.getCheckup();
    item = report.results.find((r) => r.id === 'appserver-cohesion');
    expect(item?.status).toBe('ok');
    expect(item?.detail).toContain('compartilham o RootPath');
  });

  it('versions: binários de tamanho divergente são warn; iguais são ok', async () => {
    const binA = join(tmpRoot, 'binA');
    const binB = join(tmpRoot, 'binB');
    mkdirSync(binA, { recursive: true });
    mkdirSync(binB, { recursive: true });
    const t = new Date('2024-01-15T10:00:00Z');
    writeFileSync(join(binA, 'appserver.exe'), Buffer.alloc(1024, 1));
    writeFileSync(join(binB, 'appserver.exe'), Buffer.alloc(2048, 1));
    utimesSync(join(binA, 'appserver.exe'), t, t);
    utimesSync(join(binB, 'appserver.exe'), t, t);
    const envA = makeEnv({ serviceName: 'APP_A', binPath: binA });
    const envB = makeEnv({ serviceName: 'APP_B', binPath: binB });
    const { service } = makeService({ envs: [envA, envB] });
    installExec(scenarioExec());

    let report = await service.getCheckup();
    let item = report.results.find((r) => r.id === 'versions');
    expect(item?.status).toBe('warn');
    expect(item?.detail).toContain('binários divergentes');

    writeFileSync(join(binB, 'appserver.exe'), Buffer.alloc(1024, 1));
    utimesSync(join(binB, 'appserver.exe'), t, t);
    report = await service.getCheckup();
    item = report.results.find((r) => r.id === 'versions');
    expect(item?.status).toBe('ok');
    expect(item?.detail).toContain('idênticos');
  });

  it('latency: conexão local dentro do limiar é ok; alvo sem escuta é crítico', async () => {
    const server = createServer((socket) => socket.end());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const env = makeEnv({
        serviceName: 'APP_LAT',
        binPath: join(tmpRoot, 'bin'),
        tcpPort: port,
      });
      const { service } = makeService({ envs: [env] });
      installExec(scenarioExec());

      const report = await service.getCheckup();
      const item = report.results.find((r) => r.id === 'latency');
      expect(item?.status).toBe('ok');
      expect(item?.detail).toContain(`porta ${port}`);
    } finally {
      server.close();
    }

    // Porta fechada (servidor acima encerrado): 3 amostras falham → crítico.
    const envDown = makeEnv({
      serviceName: 'APP_DOWN',
      binPath: join(tmpRoot, 'bin'),
      tcpPort: port,
    });
    const { service: service2 } = makeService({ envs: [envDown] });
    installExec(scenarioExec());
    const report2 = await service2.getCheckup();
    const item2 = report2.results.find((r) => r.id === 'latency');
    expect(item2?.status).toBe('critical');
    expect(item2?.detail).toContain('sem conexão');
  }, 15000);
});

describe('UtilsService — limpeza da pasta system', () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'paca-utils-cleanup-'));
    mockedExecFile.mockReset();
  });

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('preview lista só os padrões limpáveis do topo da pasta (não desce subpastas)', async () => {
    const root = join(tmpRoot, 'root');
    const systemDir = join(root, 'system');
    mkdirSync(join(systemDir, 'sub'), { recursive: true });
    writeFileSync(join(systemDir, 'sc1.tmp'), 'aaa');
    writeFileSync(join(systemDir, 'sc2.log'), 'bb');
    writeFileSync(join(systemDir, 'sc3'), 'c');
    writeFileSync(join(systemDir, 'keep.txt'), 'keep');
    writeFileSync(join(systemDir, 'sub', 'sc_dentro.tmp'), 'dentro');
    const { service } = makeService();

    const preview = await service.previewSystemCleanup(root);

    expect(preview.ok).toBe(true);
    expect(preview.path).toBe(systemDir);
    expect(preview.totalFiles).toBe(3);
    expect(preview.totalBytes).toBe(6);
    expect(preview.files.map((f) => f.name)).toEqual(['sc1.tmp', 'sc2.log', 'sc3']);
    const byPattern = Object.fromEntries(
      preview.byPattern.map((b) => [b.pattern, b.count]),
    );
    expect(byPattern['*.tmp']).toBe(1);
    expect(byPattern['sc*.log']).toBe(1);
    expect(byPattern['sc*']).toBe(1);
    expect(preview.byPattern.find((b) => b.pattern === 'sc*.dtc')?.count).toBe(0);
  });

  it('preview com pasta system inexistente rejeita com BadRequest PT-BR', async () => {
    const { service } = makeService();
    await expect(
      service.previewSystemCleanup(join(tmpRoot, 'nao-existe')),
    ).rejects.toThrow(/pasta system não foi encontrada/);
  });

  it('runSystemCleanup apaga padrões antigos, preserva recentes (15 min) e fora do padrão', async () => {
    const root = join(tmpRoot, 'root');
    const systemDir = join(root, 'system');
    mkdirSync(systemDir, { recursive: true });
    const oldTime = new Date(Date.now() - 60 * 60 * 1000);
    writeFileSync(join(systemDir, 'sc1.tmp'), 'aaa');
    writeFileSync(join(systemDir, 'sc2.log'), 'bb');
    writeFileSync(join(systemDir, 'sc3'), 'c');
    writeFileSync(join(systemDir, 'scfresh.tmp'), 'recente');
    writeFileSync(join(systemDir, 'keep.txt'), 'keep');
    for (const name of ['sc1.tmp', 'sc2.log', 'sc3', 'keep.txt']) {
      utimesSync(join(systemDir, name), oldTime, oldTime);
    }
    const { service, audit } = makeService();

    const result = await service.runSystemCleanup(root, 'tester');

    expect(result.ok).toBe(true);
    expect(result.removed).toBe(3);
    expect(result.bytes).toBe(6);
    expect(result.skipped).toBe(1);
    expect(result.skippedFiles).toEqual(['scfresh.tmp']);
    expect(result.failed).toEqual([]);
    expect(existsSync(join(systemDir, 'sc1.tmp'))).toBe(false);
    expect(existsSync(join(systemDir, 'sc2.log'))).toBe(false);
    expect(existsSync(join(systemDir, 'sc3'))).toBe(false);
    expect(existsSync(join(systemDir, 'scfresh.tmp'))).toBe(true);
    expect(existsSync(join(systemDir, 'keep.txt'))).toBe(true);
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        actor: 'tester',
        action: 'Limpeza da pasta system',
        result: 'success',
        detail: expect.objectContaining({
          path: systemDir,
          removed: 3,
          skipped: 1,
        }),
      }),
    );
  });

  it('runSystemCleanup sem arquivos limpáveis retorna zero sem falhar', async () => {
    const root = join(tmpRoot, 'root');
    mkdirSync(join(root, 'system'), { recursive: true });
    const { service } = makeService();

    const result = await service.runSystemCleanup(root, 'tester');

    expect(result.ok).toBe(true);
    expect(result.removed).toBe(0);
    expect(result.skipped).toBe(0);
    expect(result.failed).toEqual([]);
  });

  it('resolveCleanupRootPath resolve RootPath pelo serviço (case-insensitive) e rejeita desconhecido', async () => {
    const root = join('C:', 'protheus_data');
    const env = makeEnv({
      serviceName: 'APP_PROD',
      binPath: join('C:', 'bin'),
      rootPath: root,
    });
    const { service } = makeService({ envs: [env] });

    const resolved = await service.resolveCleanupRootPath('app_prod', undefined);
    expect(resolved).toBe(root);

    await expect(
      service.resolveCleanupRootPath('SEM_ROOT', undefined),
    ).rejects.toThrow(/não encontrado/);
    await expect(
      service.resolveCleanupRootPath(undefined, undefined),
    ).rejects.toThrow(/Informe "rootPath"/);
  });
});

describe('UtilsService — ações do servidor Windows', () => {
  beforeEach(() => {
    mockedExecFile.mockReset();
  });

  it('setPowerPlan: já em Alto Desempenho não executa setactive nem audita', async () => {
    const { service, audit } = makeService();
    installExec(scenarioExec({ power: POWER_HIGH_PT }));

    const result = await service.setPowerPlan('tester');

    expect(result.already).toBe(true);
    expect(result.ok).toBe(true);
    const powercfgCalls = mockedExecFile.mock.calls.filter(
      (c) => c[0] === 'powercfg',
    );
    expect(powercfgCalls.length).toBeGreaterThan(0);
    for (const call of powercfgCalls) {
      expect((call[1] as string[])[0]).toBe('/getactivescheme');
    }
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('setPowerPlan: aplica o GUID oficial de Alto Desempenho e audita', async () => {
    let plan = POWER_BALANCED_PT;
    installExec((file, argv) => {
      if (file === 'powercfg') {
        if (argv[0] === '/getactivescheme') return plan;
        plan = POWER_HIGH_PT;
        return '';
      }
      return '';
    });
    const { service, audit } = makeService();

    const result = await service.setPowerPlan('tester');

    expect(result.ok).toBe(true);
    expect(result.before).toMatch(/Equilibrado/);
    expect(result.after).toMatch(/Alto desempenho/);
    expect(mockedExecFile).toHaveBeenCalledWith(
      'powercfg',
      ['/setactive', HIGH_PERFORMANCE_GUID],
      expect.anything(),
      expect.anything(),
    );
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        actor: 'tester',
        action: 'Plano de energia (Alto Desempenho)',
        result: 'success',
      }),
    );
  });

  it('addDefenderExclusions: uma única chamada Add-MpPreference com array e lista atual', async () => {
    let addCommand = '';
    installExec((file, argv) => {
      if (file === 'powershell.exe') {
        const cmd = argv[argv.length - 1] ?? '';
        if (cmd.includes('Add-MpPreference')) {
          addCommand = cmd;
          return '';
        }
        if (cmd.includes('Get-MpPreference')) {
          return 'C:\\Protheus\r\nD:\\rpo\r\n';
        }
      }
      return '';
    });
    const { service, audit } = makeService();

    const result = await service.addDefenderExclusions(
      ['C:\\Protheus', 'D:\\rpo\\apo'],
      'tester',
    );

    expect(result.ok).toBe(true);
    expect(result.exclusions).toEqual(['C:\\Protheus', 'D:\\rpo']);
    expect(addCommand).toContain(
      "Add-MpPreference -ExclusionPath @('C:\\Protheus','D:\\rpo\\apo')",
    );
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        actor: 'tester',
        action: 'Exclusões do antivírus (Defender)',
        result: 'success',
      }),
    );
  });

  it('addDefenderExclusions: sem Defender responde BadRequest PT-BR', async () => {
    installExec(() => {
      throw new Error('Get-MpPreference : o cmdlet não existe');
    });
    const { service } = makeService();

    await expect(
      service.addDefenderExclusions(['C:\\Protheus'], 'tester'),
    ).rejects.toThrow(/Defender não disponível — configure as exclusões manualmente/);
  });

  it('disableVolumeIndexing: desabilita via SetIndexing e devolve o novo estado', async () => {
    const { service, audit } = makeService();
    installExec(scenarioExec());

    const result = await service.disableVolumeIndexing('e', 'tester');

    expect(result.ok).toBe(true);
    expect(result.drive).toBe('E');
    expect(result.before).toBe('True');
    expect(result.after).toBe('False');
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        actor: 'tester',
        action: 'Indexação do disco (desabilitada)',
        target: 'E:',
        detail: expect.objectContaining({ drive: 'E', before: 'True', after: 'False' }),
      }),
    );
  });

  it('disableVolumeIndexing: volume ausente rejeita com BadRequest PT-BR', async () => {
    installExec((file, argv) => {
      if (file === 'powershell.exe' && (argv[argv.length - 1] ?? '').includes('Win32_Volume')) {
        return 'ABSENT';
      }
      return '';
    });
    const { service } = makeService();

    await expect(service.disableVolumeIndexing('Q', 'tester')).rejects.toThrow(
      /Volume Q: não encontrado/,
    );
  });
});

describe('UtilsService — toggles de diagnóstico .ini (IXBLOG / DebugThreadUsedMemory / NetTest)', () => {
  let tmpRoot: string;
  let oldDataDir: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'paca-toggles-'));
    oldDataDir = pacaConfig.dataDir;
    pacaConfig.dataDir = join(tmpRoot, 'paca-data');
    mockedExecFile.mockReset();
  });

  afterEach(() => {
    pacaConfig.dataDir = oldDataDir;
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  /** Appserver com .ini CP1252 real no disco e seções de ambiente no config. */
  function makeAppserverIni(
    serviceName: string,
    iniContent: string,
    envNames: string[] = ['ENV1'],
  ): ProtheusEnvironment {
    const iniPath = writeCp1252Ini(
      join(tmpRoot, 'bin', serviceName, 'appserver.ini'),
      iniContent,
    );
    const config: Record<string, Record<string, string>> = {};
    for (const name of envNames) {
      config[name] = { SourcePath: 'C:\\protheus_data\\apo' };
    }
    return new ProtheusEnvironment({
      iniPath,
      serviceName,
      serviceDisplayName: serviceName,
      type: 'appserver',
      config,
    });
  }

  function readIni(fullPath: string): string {
    return iconv.decode(readFileSync(fullPath), 'cp1252');
  }

  it('getIniToggles reporta IXBLOG por ambiente, DebugThreadUsedMemory e NetTest', async () => {
    const env1 = makeAppserverIni(
      'APP_PROD',
      '[General]\r\nApp_Environment=ENV1\r\nDebugThreadUsedMemory=1\r\n' +
        '[ENV1]\r\nSourcePath=C:\\protheus_data\\apo\r\nIXBLOG=NORUN\r\n' +
        '[ENV2]\r\nSourcePath=C:\\protheus_data\\apo2\r\n' +
        '[NetTest]\r\nEnable=1\r\nLatencyWarning=250\r\nPingInterval=500\r\n',
      ['ENV1', 'ENV2'],
    );
    const env2 = makeAppserverIni(
      'APP_REST',
      '[General]\r\n' + '[ENV1]\r\nSourcePath=C:\\protheus_data\\apo\r\n',
    );
    const { service } = makeService({ envs: [env1, env2] });

    const report = await service.getIniToggles();

    expect(report.ok).toBe(true);
    expect(report.balanced).toBe(true); // >1 appserver: recomendação
    expect(report.servers).toHaveLength(2);
    const prod = report.servers.find((s) => s.serviceName === 'APP_PROD');
    expect(prod?.error).toBeUndefined();
    expect(prod?.debugThreadUsedMemory).toBe(true);
    expect(prod?.netTest).toEqual({
      enabled: true,
      latencyWarning: 250,
      pingInterval: 500,
    });
    expect(prod?.environments).toEqual([
      { name: 'ENV1', ixblog: true },
      { name: 'ENV2', ixblog: false },
    ]);
    const rest = report.servers.find((s) => s.serviceName === 'APP_REST');
    expect(rest?.debugThreadUsedMemory).toBe(false);
    expect(rest?.netTest.enabled).toBe(false);
    expect(rest?.environments).toEqual([{ name: 'ENV1', ixblog: false }]);
  });

  it('getIniToggles: .ini ilegível vira item com erro sem derrubar o relatório', async () => {
    const ok = makeAppserverIni(
      'APP_OK',
      '[ENV1]\r\nSourcePath=C:\\protheus_data\\apo\r\nIXBLOG=NORUN\r\n',
    );
    const broken = new ProtheusEnvironment({
      iniPath: join(tmpRoot, 'bin', 'ausente', 'appserver.ini'),
      serviceName: 'APP_BROKEN',
      serviceDisplayName: 'APP_BROKEN',
      type: 'appserver',
      config: {},
    });
    const { service } = makeService({ envs: [ok, broken] });

    const report = await service.getIniToggles();

    expect(report.ok).toBe(true);
    const brokenItem = report.servers.find((s) => s.serviceName === 'APP_BROKEN');
    expect(brokenItem?.error).toMatch(/não foi possível ler o .ini/);
    const okItem = report.servers.find((s) => s.serviceName === 'APP_OK');
    expect(okItem?.error).toBeUndefined();
    expect(okItem?.environments).toEqual([{ name: 'ENV1', ixblog: true }]);
  });

  it('setIxblog ativa IXBLOG=NORUN na seção do ambiente preservando o resto e o EOL', async () => {
    const original =
      '[GENERAL]\r\nApp_Environment=ENV1\r\n\r\n' +
      '[ENV1]\r\nSourcePath=C:\\protheus_data\\apo\r\nRootPath=C:\\protheus_data\r\n\r\n' +
      '[ENV2]\r\nSourcePath=C:\\protheus_data\\apo2\r\n';
    const env = makeAppserverIni('APP_PROD', original, ['ENV1', 'ENV2']);
    const { service, audit } = makeService({ envs: [env] });

    const result = await service.setIxblog('APP_PROD', 'env1', true, 'tester');

    expect(result.ok).toBe(true);
    expect(result.already).toBeUndefined();
    expect(result.enabled).toBe(true);
    expect(result.restartRequired).toBe(true);
    expect(result.restartMessage).toMatch(/REINICIAR o serviço APP_PROD/);
    const content = readIni(env.iniPath);
    expect(content).toContain('\r\n'); // EOL dominante preservado
    expect(content.replace(/\r\n/g, '')).not.toContain('\n'); // sem LF solto
    // linhas não tocadas preservadas byte-a-byte
    for (const line of original.split('\r\n').filter(Boolean)) {
      expect(content.split('\r\n')).toContain(line);
    }
    // IXBLOG inserido dentro de [ENV1], antes de [ENV2]
    const env1Block = content.split('[ENV2]')[0];
    expect(env1Block).toContain('\r\nIXBLOG=NORUN\r\n');
    expect(content).not.toMatch(/\[ENV2\][\s\S]*IXBLOG/);
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        actor: 'tester',
        action: 'Modo diagnóstico (IXBLOG=NORUN)',
        target: 'APP_PROD / env1',
        detail: expect.objectContaining({ ativado: true }),
      }),
    );
  });

  it('setIxblog desativa removendo só a linha IXBLOG', async () => {
    const original =
      '[ENV1]\r\nSourcePath=C:\\protheus_data\\apo\r\nIXBLOG=NORUN\r\nRootPath=C:\\protheus_data\r\n';
    const env = makeAppserverIni('APP_PROD', original);
    const { service, audit } = makeService({ envs: [env] });

    const result = await service.setIxblog('APP_PROD', 'ENV1', false, 'tester');

    expect(result.ok).toBe(true);
    expect(result.enabled).toBe(false);
    const content = readIni(env.iniPath);
    expect(content).toBe(
      '[ENV1]\r\nSourcePath=C:\\protheus_data\\apo\r\nRootPath=C:\\protheus_data\r\n',
    );
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'Modo diagnóstico (IXBLOG=NORUN)',
        detail: expect.objectContaining({ ativado: false }),
      }),
    );
  });

  it('setIxblog idempotente: já ativo retorna already sem segunda escrita', async () => {
    const original = '[ENV1]\r\nSourcePath=C:\\protheus_data\\apo\r\nIXBLOG=NORUN\r\n';
    const env = makeAppserverIni('APP_PROD', original);
    const { service, audit } = makeService({ envs: [env] });
    // mtime no passado: qualquer reescrita mudaria o mtime
    const past = new Date(Date.now() - 60_000);
    utimesSync(env.iniPath, past, past);
    const before = readIni(env.iniPath);

    const result = await service.setIxblog('APP_PROD', 'ENV1', true, 'tester');

    expect(result.already).toBe(true);
    expect(readIni(env.iniPath)).toBe(before);
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('setIxblog com ambiente inexistente rejeita BadRequest PT-BR', async () => {
    const env = makeAppserverIni(
      'APP_PROD',
      '[ENV1]\r\nSourcePath=C:\\protheus_data\\apo\r\n',
    );
    const { service } = makeService({ envs: [env] });

    await expect(
      service.setIxblog('APP_PROD', 'NAO_EXISTE', true, 'tester'),
    ).rejects.toThrow(/Ambiente "NAO_EXISTE" não encontrado/);
    await expect(
      service.setIxblog('SERVICO_FANTASMA', 'ENV1', true, 'tester'),
    ).rejects.toThrow(/Serviço "SERVICO_FANTASMA" não encontrado/);
  });

  it('setDebugThreadUsedMemory cria [General] no fim quando ausente; remove ao desativar; idempotente', async () => {
    const original = '[ENV1]\r\nSourcePath=C:\\protheus_data\\apo\r\n';
    const env = makeAppserverIni('APP_PROD', original);
    const { service, audit } = makeService({ envs: [env] });

    const on = await service.setDebugThreadUsedMemory('APP_PROD', true, 'tester');
    expect(on.ok).toBe(true);
    expect(on.restartRequired).toBe(true);
    expect(readIni(env.iniPath)).toBe(
      '[ENV1]\r\nSourcePath=C:\\protheus_data\\apo\r\n[General]\r\nDebugThreadUsedMemory=1\r\n',
    );
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'Monitor de memória (DebugThreadUsedMemory)',
        detail: expect.objectContaining({ ativado: true }),
      }),
    );

    // idempotente: já ativo
    audit.record.mockClear();
    const again = await service.setDebugThreadUsedMemory('APP_PROD', true, 'tester');
    expect(again.already).toBe(true);
    expect(audit.record).not.toHaveBeenCalled();

    // desativar remove só a chave (resto preservado)
    const off = await service.setDebugThreadUsedMemory('APP_PROD', false, 'tester');
    expect(off.ok).toBe(true);
    const after = readIni(env.iniPath);
    expect(after).not.toContain('DebugThreadUsedMemory');
    expect(after).toContain('[ENV1]\r\nSourcePath=C:\\protheus_data\\apo\r\n');
  });

  it('setNetTest ativa com padrões TDN sem sobrescrever custom; desativar grava só Enable=0; idempotente', async () => {
    const original =
      '[ENV1]\r\nSourcePath=C:\\protheus_data\\apo\r\n\r\n' +
      '[NetTest]\r\nEnable=0\r\nLatencyWarning=250\r\n';
    const env = makeAppserverIni('APP_PROD', original);
    const { service, audit } = makeService({ envs: [env] });

    const on = await service.setNetTest('APP_PROD', true, 'tester');
    expect(on.ok).toBe(true);
    expect(on.enabled).toBe(true);
    expect(on.docUrl).toContain('SCPing');
    expect(on.note).toMatch(/totvssmartclient_nettest/);
    const content = readIni(env.iniPath);
    const nettestBlock = content.split('[NetTest]')[1];
    expect(nettestBlock).toContain('Enable=1'); // 0 → 1 (Enable é sempre ajustado)
    expect(nettestBlock).toContain('LatencyWarning=250'); // custom preservado
    expect(nettestBlock).toContain('Warning=1'); // ausente → padrão TDN
    expect(nettestBlock).toContain('PingInterval=1000');
    expect(nettestBlock).toContain('MaxPingCount=1000');
    expect(nettestBlock).toContain('Shortcut=1');
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'SCPing / NetTest',
        detail: expect.objectContaining({ ativado: true }),
      }),
    );

    // idempotente: já ativo
    audit.record.mockClear();
    const again = await service.setNetTest('APP_PROD', true, 'tester');
    expect(again.already).toBe(true);
    expect(audit.record).not.toHaveBeenCalled();

    // desativar: só Enable=0, demais chaves mantidas
    const off = await service.setNetTest('APP_PROD', false, 'tester');
    expect(off.ok).toBe(true);
    const afterOff = readIni(env.iniPath);
    const offBlock = afterOff.split('[NetTest]')[1];
    expect(offBlock).toContain('Enable=0');
    expect(offBlock).toContain('LatencyWarning=250');
    expect(offBlock).toContain('PingInterval=1000');
  });
});
