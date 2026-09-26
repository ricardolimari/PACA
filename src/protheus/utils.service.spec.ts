import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync, existsSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as iconv from 'iconv-lite';
import { ProtheusDiscoveryService } from './discovery.service';
import { ProtheusEnvironment } from './protheus-environment';
import { IniFile } from './ini-file';
import {
  UtilsService,
  validateDriveLetter,
  validateWindowsPathInput,
  HIGH_PERFORMANCE_GUID,
  SCPING_DOCS_URL,
  detectDbTargetFromIni,
  validateMssqlIdentifier,
  validateOracleSchema,
  validatePgDatabaseName,
  bracketQuoteIdent,
  dbErrorTail,
} from './utils.service';
import Database from 'better-sqlite3';
import {
  AuditLogService,
  SettingsRepository,
  UtilSamplesRepository,
} from '../persistence';
import { DatabaseService, UTIL_SAMPLES_DDL } from '../persistence/database.service';
import { MaintenanceService } from './maintenance.service';
import { ScService } from './sc.service';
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
  // Amostras (Fase 3): SQLite em memória com o mesmo DDL do DatabaseService.
  const sampleDb = new Database(':memory:');
  sampleDb.exec(UTIL_SAMPLES_DDL);
  const samples = new UtilSamplesRepository({
    instance: sampleDb,
  } as unknown as DatabaseService);
  const sc = {
    query: jest.fn(),
    queryex: jest.fn(),
  } as unknown as ScService;
  const maintenance = new MaintenanceService(discovery, sc, settings, audit);
  const service = new UtilsService(discovery, settings, audit, samples, maintenance);
  return { service, discovery, settings, audit, samples, sampleDb, maintenance };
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
  bustype?: string | null;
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
      if (cmd.includes('Get-Partition')) {
        const bustype =
          scenario.bustype === null
            ? 'UNKNOWN'
            : (scenario.bustype ?? 'NVMe');
        if (cmd.includes('Win32_Volume')) {
          if (scenario.indexing === null) return 'ABSENT';
          return `TYPE=3\r\nINDEXING=${scenario.indexing ?? 'True'}\r\nBUSTYPE=${bustype}\r\n`;
        }
        return `BUSTYPE=${bustype}\r\n`;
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

  it('disk-indexing: disco USB configurado como fixo é ok (falso positivo evitado)', async () => {
    const root = join('C:', 'Protheus', 'protheus_data');
    const env = makeEnv({
      serviceName: 'APP_PROD',
      binPath: join('C:', 'Protheus', 'bin'),
      rootPath: root,
    });
    const { service } = makeService({ envs: [env] });
    installExec(scenarioExec({ indexing: 'True', bustype: 'USB' }));

    const report = await service.getCheckup();
    const item = report.results.find((r) => r.id === 'disk-indexing');

    expect(item?.status).toBe('ok');
    expect(item?.detail).toContain('USB/removível');
    expect(item?.data?.bustype).toBe('USB');
    expect(item?.fixAction).toBeNull();
  });

  it('disk-indexing: BusType Virtual (VHD) com indexação ativa permanece warn', async () => {
    const root = join('C:', 'Protheus', 'protheus_data');
    const env = makeEnv({
      serviceName: 'APP_PROD',
      binPath: join('C:', 'Protheus', 'bin'),
      rootPath: root,
    });
    const { service } = makeService({ envs: [env] });
    installExec(scenarioExec({ indexing: 'True', bustype: 'Virtual' }));

    const report = await service.getCheckup();
    const item = report.results.find((r) => r.id === 'disk-indexing');

    expect(item?.status).toBe('warn');
  });

  it('disk-indexing: BUSTYPE=UNKNOWN mantém comportamento atual (warn)', async () => {
    const root = join('C:', 'Protheus', 'protheus_data');
    const env = makeEnv({
      serviceName: 'APP_PROD',
      binPath: join('C:', 'Protheus', 'bin'),
      rootPath: root,
    });
    const { service } = makeService({ envs: [env] });
    installExec(scenarioExec({ indexing: 'True', bustype: null }));

    const report = await service.getCheckup();
    const item = report.results.find((r) => r.id === 'disk-indexing');

    expect(item?.status).toBe('warn');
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

describe('UtilsService — amostradores de histórico (Fase 3)', () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'paca-utils-samples-'));
    mockedExecFile.mockReset();
  });

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('sampleLatencies: alvo acessível (TCP efêmero real) grava row com value >= 0', async () => {
    const server = createServer((socket) => socket.end());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const env = makeEnv({
        serviceName: 'APP_LAT',
        binPath: join(tmpRoot, 'bin'),
        tcpPort: port,
      });
      const { service, samples } = makeService({ envs: [env] });

      const count = await service.sampleLatencies();

      expect(count).toBe(1); // 1 alvo: svc:APP_LAT (porta [TCP])
      const rows = samples.recent('latency', new Date(0).toISOString());
      expect(rows).toHaveLength(1);
      expect(rows[0].target).toBe('svc:APP_LAT');
      expect(rows[0].value).toBeGreaterThanOrEqual(0);
      expect(JSON.parse(rows[0].extra ?? '{}')).toEqual({ ok: true, connected: true });
    } finally {
      server.close();
    }
  }, 15000);

  it('sampleLatencies: porta fechada grava row value=-1 com erro (nunca lança)', async () => {
    // Reserva e libera uma porta efêmera para garantir que está fechada.
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const env = makeEnv({
      serviceName: 'APP_DOWN',
      binPath: join(tmpRoot, 'bin'),
      tcpPort: port,
    });
    const { service, samples } = makeService({ envs: [env] });

    const count = await service.sampleLatencies();

    expect(count).toBe(1);
    const rows = samples.recent('latency', new Date(0).toISOString());
    expect(rows).toHaveLength(1);
    expect(rows[0].target).toBe('svc:APP_DOWN');
    expect(rows[0].value).toBe(-1);
    const extra = JSON.parse(rows[0].extra ?? '{}') as Record<string, unknown>;
    expect(extra.ok).toBe(false);
    expect(extra.connected).toBe(false);
    expect(typeof extra.error).toBe('string');
    expect((extra.error as string).length).toBeGreaterThan(0);
  }, 15000);

  it('sampleMemory: grava rows com value=bytes e extra {pid, cpuPct, stopped, state}', async () => {
    const { service, maintenance, samples } = makeService();
    const snapSpy = jest
      .spyOn(maintenance, 'snapshotProcessMetrics')
      .mockResolvedValue([
        {
          serviceName: 'APP_PROD',
          state: 'Running',
          pid: 4242,
          memoryBytes: 512 * 1024 * 1024,
          cpuPct: 12.5,
        },
        { serviceName: 'APP_STOP', state: 'Stopped', pid: 0, memoryBytes: 0, cpuPct: null },
      ]);

    const count = await service.sampleMemory();

    expect(snapSpy).toHaveBeenCalledTimes(1); // 1 PowerShell por tick
    expect(count).toBe(2);
    const rows = samples.recent('memory', new Date(0).toISOString());
    expect(rows).toHaveLength(2);
    const byTarget = new Map(rows.map((r) => [r.target, r]));
    const prod = byTarget.get('svc:APP_PROD');
    expect(prod?.value).toBe(536870912);
    expect(JSON.parse(prod?.extra ?? '{}')).toEqual({
      pid: 4242,
      cpuPct: 12.5,
      stopped: false,
      state: 'Running',
    });
    const stopped = byTarget.get('svc:APP_STOP');
    expect(stopped?.value).toBe(0);
    expect(JSON.parse(stopped?.extra ?? '{}')).toEqual({
      pid: 0,
      cpuPct: null,
      stopped: true,
      state: 'Stopped',
    });
  });

  it('getLatencyHistory: avg só com sucessos, p95, max, fails, last, janela e clamp de minutes', () => {
    const { service, samples } = makeService();
    const target = 'svc:APP_HIST';
    const now = Date.now();
    // 23 pontos em ordem cronológica: 20 sucessos (1..20 ms) + 3 falhas.
    const timeline: Array<{ v: number; err?: string }> = [
      { v: 1 }, { v: 2 }, { v: 3 }, { v: 4 }, { v: 5 }, { v: 6 },
      { v: -1, err: 'connect ECONNREFUSED' },
      { v: 7 }, { v: 8 }, { v: 9 }, { v: 10 }, { v: 11 }, { v: 12 },
      { v: -1, err: 'timeout de 2000 ms' },
      { v: 13 }, { v: 14 }, { v: 15 }, { v: 16 },
      { v: -1, err: 'connect ECONNREFUSED' },
      { v: 17 }, { v: 18 }, { v: 19 }, { v: 20 },
    ];
    const base = now - timeline.length * 60_000;
    timeline.forEach((point, i) => {
      samples.insert({
        kind: 'latency',
        target,
        value: point.v,
        extra: point.v < 0 ? { ok: false, error: point.err } : { ok: true },
        sampledAt: new Date(base + i * 60_000).toISOString(),
      });
    });
    // Sucesso antigo (90 min): fora da janela de 60 min, dentro da de 120 min.
    samples.insert({
      kind: 'latency',
      target,
      value: 999,
      extra: { ok: true },
      sampledAt: new Date(now - 90 * 60_000).toISOString(),
    });

    const report = service.getLatencyHistory(60);

    expect(report.ok).toBe(true);
    expect(report.kind).toBe('latency');
    expect(report.minutes).toBe(60);
    expect(report.targets).toHaveLength(1);
    const series = report.targets[0];
    expect(series.target).toBe(target);
    expect(series.points).toHaveLength(23); // row de 90 min fora da janela
    expect(series.avg).toBe(10.5); // (1+..+20)/20 — falhas (-1) não entram
    expect(series.p95).toBe(19); // sorted[ceil(20*0.95)-1] = sorted[18]
    expect(series.max).toBe(20);
    expect(series.fails).toBe(3);
    expect(series.points.map((p) => p.err)).toEqual(
      timeline.map((p) => p.err ?? null),
    );
    const lastPoint = series.points[series.points.length - 1];
    expect(lastPoint.v).toBe(20);
    expect(series.last).toEqual({ v: 20, t: lastPoint.t });
    expect(series.lastExtra).toEqual({ ok: true });

    // Janela mais ampla inclui o row antigo.
    const wide = service.getLatencyHistory(120);
    expect(wide.minutes).toBe(120);
    expect(wide.targets[0].points).toHaveLength(24);
    expect(wide.targets[0].max).toBe(999);

    // Clamp: minutes<=0 usa 60; acima de 24h vira 1440.
    expect(service.getLatencyHistory(0).minutes).toBe(60);
    expect(service.getLatencyHistory(99999).minutes).toBe(1440);
  });

  it('getMemoryHistory: séries por serviço com avg/p95/max/last/lastExtra; kind latency não vaza', () => {
    const { service, samples } = makeService();
    const target = 'svc:APP_MEMO';
    const now = Date.now();
    const bytes = [100, 200, 300, 400, 500];
    bytes.forEach((v, i) => {
      samples.insert({
        kind: 'memory',
        target,
        value: v,
        extra: { pid: 111, cpuPct: i + 1, stopped: false, state: 'Running' },
        sampledAt: new Date(now - (bytes.length - i) * 60_000).toISOString(),
      });
    });
    // Amostra de latência de outro alvo: não pode vazar para o histórico de memória.
    samples.insert({
      kind: 'latency',
      target: 'svc:OUTRO',
      value: 5,
      sampledAt: new Date(now - 60_000).toISOString(),
    });

    const report = service.getMemoryHistory(60);

    expect(report.ok).toBe(true);
    expect(report.kind).toBe('memory');
    expect(report.minutes).toBe(60);
    expect(report.targets).toHaveLength(1);
    const series = report.targets[0];
    expect(series.target).toBe(target);
    expect(series.points).toHaveLength(5);
    expect(series.avg).toBe(300);
    expect(series.p95).toBe(500); // ceil(5*0.95)-1 = 4 → sorted[4] = max
    expect(series.max).toBe(500);
    expect(series.fails).toBe(0);
    expect(series.last).toEqual({ v: 500, t: series.points[4].t });
    expect(series.lastExtra).toEqual({
      pid: 111,
      cpuPct: 5,
      stopped: false,
      state: 'Running',
    });
  });

  it('pruneOlderThanDays (default 7 dias): row antigo some, recente fica', () => {
    const { samples } = makeService();
    const now = Date.now();
    samples.insert({
      kind: 'latency',
      target: 'svc:APP',
      value: 1,
      sampledAt: new Date(now - 10 * 24 * 60 * 60 * 1000).toISOString(),
    });
    samples.insert({
      kind: 'memory',
      target: 'svc:APP',
      value: 2,
      sampledAt: new Date(now - 30 * 24 * 60 * 60 * 1000).toISOString(),
    });
    samples.insert({
      kind: 'latency',
      target: 'svc:APP',
      value: 3,
      sampledAt: new Date(now - 60 * 60 * 1000).toISOString(),
    });

    const removed = samples.pruneOlderThanDays();

    expect(removed).toBe(2);
    const latencyRows = samples.recent('latency', new Date(0).toISOString());
    expect(latencyRows).toHaveLength(1);
    expect(latencyRows[0].value).toBe(3);
    expect(samples.recent('memory', new Date(0).toISOString())).toHaveLength(0);
  });

  it('sampleNow: dispara ambos os amostradores e devolve contagens + rows dos dois kinds', async () => {
    const server = createServer((socket) => socket.end());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const env = makeEnv({
        serviceName: 'APP_NOW',
        binPath: join(tmpRoot, 'bin'),
        tcpPort: port,
      });
      const { service, maintenance, samples } = makeService({ envs: [env] });
      const snapSpy = jest
        .spyOn(maintenance, 'snapshotProcessMetrics')
        .mockResolvedValue([
          { serviceName: 'APP_NOW', state: 'Running', pid: 99, memoryBytes: 2048, cpuPct: 3 },
        ]);
      const latencySpy = jest.spyOn(service, 'sampleLatencies');
      const memorySpy = jest.spyOn(service, 'sampleMemory');

      const result = await service.sampleNow();

      expect(result.ok).toBe(true);
      expect(new Date(result.sampledAt).getTime()).not.toBeNaN();
      expect(result.latency).toBe(1);
      expect(result.memory).toBe(1);
      expect(latencySpy).toHaveBeenCalledTimes(1);
      expect(memorySpy).toHaveBeenCalledTimes(1);
      expect(snapSpy).toHaveBeenCalledTimes(1);
      const latRows = samples.recent('latency', new Date(0).toISOString());
      expect(latRows).toHaveLength(1);
      expect(latRows[0].target).toBe('svc:APP_NOW');
      expect(latRows[0].value).toBeGreaterThanOrEqual(0);
      const memRows = samples.recent('memory', new Date(0).toISOString());
      expect(memRows).toHaveLength(1);
      expect(memRows[0].value).toBe(2048);
    } finally {
      server.close();
    }
  }, 15000);
});

describe('UtilsService — banco de dados (Fase 4)', () => {
  let tmpRoot: string;
  let oldDataDir: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'paca-utils-db-'));
    // runSqlplusScript grava o script temporário em dataDir/utils-db.
    oldDataDir = pacaConfig.dataDir;
    pacaConfig.dataDir = join(tmpRoot, 'paca-data');
    mockedExecFile.mockReset();
  });

  afterEach(() => {
    pacaConfig.dataDir = oldDataDir;
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  /** dbaccess.ini CP1252 real no disco → settings.lastDbaPath. */
  function writeDbaccessIni(content: string): string {
    return writeCp1252Ini(join(tmpRoot, 'dbaccess', 'dbaccess.ini'), content);
  }

  /** appserver descoberto com seções de ambiente arbitrárias do .ini. */
  function makeAppserverEnv(
    config: Record<string, Record<string, string>>,
  ): ProtheusEnvironment {
    return new ProtheusEnvironment({
      iniPath: join(tmpRoot, 'bin', 'appserver.ini'),
      serviceName: 'APP_PROD',
      serviceDisplayName: 'APP_PROD',
      type: 'appserver',
      config,
    });
  }

  /** Chamadas mockadas de um binário: [argv, options] por chamada. */
  function execCallsOf(bin: string): Array<{ argv: string[]; options: Record<string, unknown> }> {
    return mockedExecFile.mock.calls
      .filter((c) => String(c[0]) === bin || String(c[0]).endsWith(bin))
      .map((c) => ({
        argv: (Array.isArray(c[1]) ? c[1] : []) as string[],
        options: (c[2] ?? {}) as Record<string, unknown>,
      }));
  }

  /** Valor que segue uma flag (-Q sql / -c sql). */
  function argAfter(argv: string[], flag: string): string {
    const idx = argv.indexOf(flag);
    return idx >= 0 ? String(argv[idx + 1] ?? '') : '';
  }

  it('detectDbTargetFromIni classifica MSSQL/PPOSTGRES/ORACLE de forma case-insensitive', async () => {
    const mssqlIni = writeCp1252Ini(
      join(tmpRoot, 'dba1', 'dbaccess.ini'),
      '[dbaccess_MSSQL]\r\ntype=mssql2012\r\nserver=SQLSRV,1434\r\ndatabase=PROTHEUS12\r\n',
    );
    const t1 = detectDbTargetFromIni((await IniFile.read(mssqlIni)).document, mssqlIni);
    expect(t1?.type).toBe('mssql');
    expect(t1?.host).toBe('SQLSRV');
    expect(t1?.port).toBe(1434);
    expect(t1?.name).toBe('PROTHEUS12');

    const pgIni = writeCp1252Ini(
      join(tmpRoot, 'dba2', 'dbaccess.ini'),
      '[PPOSTGRES]\r\nSeRvEr=PGSRV\r\nPoRt=5433\r\ndatabase="protheus"\r\n',
    );
    const t2 = detectDbTargetFromIni((await IniFile.read(pgIni)).document, pgIni);
    expect(t2?.type).toBe('postgres');
    expect(t2?.host).toBe('PGSRV');
    expect(t2?.port).toBe(5433);
    expect(t2?.name).toBe('protheus'); // aspas externas removidas

    const oraIni = writeCp1252Ini(
      join(tmpRoot, 'dba3', 'dbaccess.ini'),
      '[DBAccess]\r\nTyPe=OrAcLe\r\nSERVER=ORASRV\r\nDATABASE=ORCL\r\n',
    );
    const t3 = detectDbTargetFromIni((await IniFile.read(oraIni)).document, oraIni);
    expect(t3?.type).toBe('oracle');
    expect(t3?.host).toBe('ORASRV');
    expect(t3?.port).toBe(1521); // default quando o ini não informa
    expect(t3?.name).toBe('ORCL');

    // Inclassificável (ODBC genérico) → null, sem host.
    const odbcIni = writeCp1252Ini(
      join(tmpRoot, 'dba4', 'dbaccess.ini'),
      '[DBAccess]\r\nTYPE=ODBC\r\nSERVER=x\r\n',
    );
    expect(detectDbTargetFromIni((await IniFile.read(odbcIni)).document, odbcIni)).toBeNull();
  });

  it('detectDbTargetFromIni formato NOVO da TOTVS: [POSTGRES/alias] + environments=, host da seção do ambiente do appserver.ini', async () => {
    const dbaIni = writeDbaccessIni(
      '[POSTGRES/protheus]\r\nUser=protheus\r\nPassword=segredo\r\nTableSpace=protheus_ts\r\nDisable=0\r\n' +
        '[POSTGRESE]\r\nEnViRoNmEnTs=protheus\r\n',
    );
    const doc = (await IniFile.read(dbaIni)).document;

    // Seção do ambiente casada por DBAlias → host do banco + alias como nome.
    const appserverEnv = makeAppserverEnv({
      GENERAL: { App_Environment: 'LIMA' },
      LIMA: { DBServer: 'DB01', DBAlias: 'protheus' },
    });
    const t1 = detectDbTargetFromIni(doc, dbaIni, [appserverEnv]);
    expect(t1?.type).toBe('postgres');
    expect(t1?.host).toBe('DB01');
    expect(t1?.port).toBe(5432); // default do tipo sem DBPort/Port na seção
    expect(t1?.name).toBe('protheus');
    expect(t1?.source).toBe(dbaIni);

    // DBPort da seção do ambiente é porta do SERVIÇO DBAccess (topologia
    // clássica: appserver -> DBAccess:7890 -> banco), NÃO do SGBD — ignorado,
    // default do tipo prevalece.
    const withDbPort = makeAppserverEnv({
      GENERAL: { App_Environment: 'LIMA' },
      LIMA: { DBServer: 'DB01', DBPort: '7890', DBAlias: 'protheus' },
    });
    expect(detectDbTargetFromIni(doc, dbaIni, [withDbPort])?.port).toBe(5432);

    // Porta embutida no próprio host (DBServer=db01:5433) prevalece.
    const withEmbeddedPort = makeAppserverEnv({
      GENERAL: { App_Environment: 'LIMA' },
      LIMA: { DBServer: 'db01:5433', DBAlias: 'protheus' },
    });
    const embedded = detectDbTargetFromIni(doc, dbaIni, [withEmbeddedPort]);
    expect(embedded?.host).toBe('db01');
    expect(embedded?.port).toBe(5433);

    // Chave explícita de porta do SGBD no dbaccess.ini (DBMSPORT, na seção
    // vendor) também prevalece sobre o default do tipo.
    const dbaIniPort = writeCp1252Ini(
      join(tmpRoot, 'dba-port', 'dbaccess.ini'),
      '[POSTGRES/protheus]\r\nUser=protheus\r\nDBMSPORT=5433\r\n' +
        '[POSTGRESE]\r\nenvironments=protheus\r\n',
    );
    const withDocPort = detectDbTargetFromIni(
      (await IniFile.read(dbaIniPort)).document,
      dbaIniPort,
      [appserverEnv],
    );
    expect(withDocPort?.host).toBe('DB01');
    expect(withDocPort?.port).toBe(5433);

    // Ambiente casado pelo NOME da seção (sem DBAlias) também serve.
    const byName = makeAppserverEnv({ PROTHEUS: { DBServer: 'DB02' } });
    const t2 = detectDbTargetFromIni(doc, dbaIni, [byName]);
    expect(t2?.host).toBe('DB02');
    expect(t2?.name).toBe('protheus');

    // Seção casada por DBAlias mas SEM DBServer → fallback localhost.
    const noDbServer = makeAppserverEnv({ LIMA: { DBAlias: 'protheus' } });
    const t3 = detectDbTargetFromIni(doc, dbaIni, [noDbServer]);
    expect(t3?.host).toBe('localhost');
    expect(t3?.port).toBe(5432);
    expect(t3?.name).toBe('protheus');

    // Nenhum ambiente descoberto → mesmo fallback localhost com o alias de nome.
    const t4 = detectDbTargetFromIni(doc, dbaIni, []);
    expect(t4?.host).toBe('localhost');
    expect(t4?.name).toBe('protheus');

    // Formato antigo intacto: SERVER na seção do SGBD continua vencendo.
    const oldIni = writeCp1252Ini(
      join(tmpRoot, 'dba-old', 'dbaccess.ini'),
      '[PPOSTGRES]\r\nSeRvEr=PGSRV\r\nPoRt=5433\r\ndatabase="protheus"\r\n',
    );
    const old = detectDbTargetFromIni(
      (await IniFile.read(oldIni)).document,
      oldIni,
      [appserverEnv],
    );
    expect(old?.host).toBe('PGSRV');
    expect(old?.port).toBe(5433);
  });

  it('getDbStatus (postgres, formato NOVO): host/porta/nome do ambiente do appserver.ini e consultas via psql', async () => {
    const dbaIni = writeDbaccessIni(
      '[POSTGRES/protheus]\r\nUser=protheus\r\nPassword=segredo\r\nTableSpace=protheus_ts\r\n' +
        '[POSTGRESE]\r\nenvironments=protheus\r\n',
    );
    const appserverEnv = makeAppserverEnv({
      GENERAL: { App_Environment: 'LIMA' },
      LIMA: { DBServer: 'DB01', DBAlias: 'protheus' },
    });
    const { service } = makeService({
      envs: [appserverEnv],
      settings: { lastDbaPath: dbaIni },
    });
    installExec((file, argv) => {
      if (file === 'where') return 'C:\\Tools\\psql.exe\r\n';
      if (/psql(\.exe)?$/i.test(file)) {
        const q = String(argv[argv.length - 1] ?? '');
        if (q.includes('server_version_num')) return '150004\r\n';
        if (q.includes('version()')) return 'PostgreSQL 15.8 on x86_64\r\n';
        if (q.includes('n_dead_tup')) {
          return 'public|SC7|120|800|2026-09-20 10:00:00|nunca\r\n';
        }
        return '';
      }
      return '';
    });

    const report = await service.getDbStatus();

    expect(report.ok).toBe(true);
    expect(report.db).toEqual({
      type: 'postgres',
      host: 'DB01',
      port: 5432,
      name: 'protheus',
      source: dbaIni,
    });
    expect(report.tool.available).toBe(true);
    const byId = new Map(report.items.map((i) => [i.id, i]));
    expect(byId.get('db-version')?.status).toBe('ok');
    expect(byId.get('db-version')?.detail).toContain('base "protheus"');
    expect(byId.get('db-deadtuples')?.status).toBe('ok');
    const psqlCalls = mockedExecFile.mock.calls
      .filter((c) => /psql(\.exe)?$/i.test(String(c[0])))
      .map((c) => (Array.isArray(c[1]) ? c[1] : []) as string[]);
    expect(psqlCalls.length).toBeGreaterThanOrEqual(3); // probe + versão + tuplas mortas
    for (const argv of psqlCalls) {
      expect(argAfter(argv, '-h')).toBe('DB01');
      expect(argAfter(argv, '-p')).toBe('5432');
      expect(argAfter(argv, '-d')).toBe('protheus');
    }
  });

  it('getDbStatus (mssql): com sqlcmd disponível consulta versão/fragmentação/estatísticas/flags', async () => {
    const dbaIni = writeDbaccessIni(
      '[DBACCESS_MSSQL]\r\nTYPE=MSSQL2012\r\nSERVER=SQLSRV,1434\r\nDATABASE=PROTHEUS12\r\n',
    );
    const { service } = makeService({ settings: { lastDbaPath: dbaIni } });
    installExec((file, argv) => {
      if (file === 'where') return 'C:\\Tools\\sqlcmd.exe\r\n';
      if (file === 'sqlcmd') {
        const q = argAfter(argv, '-Q');
        if (q.includes('DB_NAME()')) return 'PROTHEUS12|Microsoft SQL Server 2019 (RTM-CU15)\r\n';
        if (q.includes('dm_db_index_physical_stats')) return 'dbo.SC7|45.2\r\ndbo.SA1|5.1\r\n';
        if (q.includes('STATS_DATE')) return 'dbo.SC7.PK_SC7|2020-01-15 08:00:00\r\n';
        if (q.includes('is_auto_update_stats_on')) return 'PROTHEUS12|0|0\r\n';
        return '';
      }
      return '';
    });

    const report = await service.getDbStatus();

    expect(report.ok).toBe(true);
    expect(report.db?.type).toBe('mssql');
    expect(report.db?.host).toBe('SQLSRV');
    expect(report.db?.port).toBe(1434);
    expect(report.tool.available).toBe(true);
    expect(report.tool.name).toBe('C:\\Tools\\sqlcmd.exe');
    const byId = new Map(report.items.map((i) => [i.id, i]));
    expect(byId.get('db-version')?.status).toBe('ok');
    expect(byId.get('db-version')?.detail).toContain('PROTHEUS12');
    expect(byId.get('db-version')?.detail).toContain('SQLSRV:1434');
    // pior fragmentação 45.2% > 30% → warn
    expect(byId.get('db-fragmentation')?.status).toBe('warn');
    expect(byId.get('db-fragmentation')?.detail).toContain('45.2');
    // estatísticas de 2020 → mais de 30 dias → warn
    expect(byId.get('db-statistics')?.status).toBe('warn');
    // AUTO_*_STATISTICS desligados → warn
    expect(byId.get('db-autostats')?.status).toBe('warn');
  });

  it('getDbStatus sem sqlcmd no servidor: status informativo sem rejeitar (item warn db-tool)', async () => {
    const dbaIni = writeDbaccessIni(
      '[DBACCESS_MSSQL]\r\nTYPE=MSSQL\r\nSERVER=SQLSRV\r\n',
    );
    const { service } = makeService({ settings: { lastDbaPath: dbaIni } });
    installExec((file) => {
      if (file === 'where') throw new Error('INFO: Could not find files for the given pattern(s).');
      return '';
    });

    const report = await service.getDbStatus();

    expect(report.ok).toBe(true); // nunca rejeita o relatório
    expect(report.db?.type).toBe('mssql');
    expect(report.tool.available).toBe(false);
    expect(report.items).toHaveLength(1);
    expect(report.items[0].id).toBe('db-tool');
    expect(report.items[0].status).toBe('warn');
    expect(report.items[0].detail).toContain('sqlcmd');
  });

  it('getDbStatus sem dbaccess.ini e sem [DBACCESS]/[ORACLE] embutida: item db-not-detected ok', async () => {
    const { service } = makeService({ envs: [] });

    const report = await service.getDbStatus();

    expect(report.ok).toBe(true);
    expect(report.db).toBeNull();
    expect(report.items).toHaveLength(1);
    expect(report.items[0].id).toBe('db-not-detected');
    expect(report.items[0].status).toBe('ok');
  });

  it('runMssqlStats: sp_updatestats (+ ALTER DATABASE com setAuto), credenciais só no env, auditoria gravada', async () => {
    const dbaIni = writeDbaccessIni(
      '[DBACCESS_MSSQL]\r\nTYPE=MSSQL2012\r\nSERVER=SQLSRV\r\nDATABASE=PROTHEUS12\r\n',
    );
    const { service, audit } = makeService({ settings: { lastDbaPath: dbaIni } });
    installExec((file) => {
      if (file === 'where') return 'C:\\Tools\\sqlcmd.exe\r\n';
      if (file === 'sqlcmd') return 'Updating [dbo].[SC7]. [PK_SC7]\r\n';
      return '';
    });

    const result = await service.runMssqlStats(
      { database: 'PROTHEUS12', user: 'sa', password: 'S3cr3t!', setAuto: true },
      'operator1',
    );

    expect(result.ok).toBe(true);
    expect(result.database).toBe('PROTHEUS12');
    expect(result.detail.setAuto).toBe(true);
    expect(result.detail.updatedStats).toBe(1);
    const sqlcmdCalls = execCallsOf('sqlcmd');
    expect(sqlcmdCalls.length).toBeGreaterThanOrEqual(2);
    const queries = sqlcmdCalls.map((c) => argAfter(c.argv, '-Q'));
    expect(queries).toContain('EXEC sp_updatestats;');
    expect(queries).toContain(
      'ALTER DATABASE [PROTHEUS12] SET AUTO_UPDATE_STATISTICS ON, AUTO_CREATE_STATISTICS ON;',
    );
    // senha/segredo NUNCA em argv (SÓ via env SQLCMDUSER/SQLCMDPASSWORD)
    for (const call of sqlcmdCalls) {
      expect(call.argv.join(' ')).not.toContain('S3cr3t!');
      expect(call.argv).not.toContain('-E');
      const env = (call.options.env ?? {}) as Record<string, string | undefined>;
      expect(env.SQLCMDUSER).toBe('sa');
      expect(env.SQLCMDPASSWORD).toBe('S3cr3t!');
    }
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        actor: 'operator1',
        action: 'Estatísticas SQL Server',
        target: 'BANCO:PROTHEUS12',
        result: 'success',
      }),
    );

    // Sem usuário/senha → autenticação Windows confiável (-E), sem env de credencial.
    mockedExecFile.mockClear();
    await service.runMssqlStats({ database: 'PROTHEUS12' });
    const winAuth = execCallsOf('sqlcmd');
    expect(winAuth.length).toBe(1);
    expect(winAuth[0].argv).toContain('-E');
    expect(winAuth[0].argv).not.toContain('S3cr3t!');
    const envNoUser = (winAuth[0].options.env ?? {}) as Record<string, string | undefined>;
    expect(envNoUser.SQLCMDUSER).toBeUndefined();
    expect(envNoUser.SQLCMDPASSWORD).toBeUndefined();
  });

  it('runMssqlReindex: REBUILD nos >30% com fallback REORGANIZE, remaining e auditoria', async () => {
    const dbaIni = writeDbaccessIni(
      '[DBACCESS_MSSQL]\r\nTYPE=MSSQL\r\nSERVER=SQLSRV\r\nDATABASE=PROTHEUS12\r\n',
    );
    const { service, audit } = makeService({ settings: { lastDbaPath: dbaIni } });
    installExec((file, argv) => {
      if (file === 'where') return 'sqlcmd\r\n';
      if (file === 'sqlcmd') {
        const q = argAfter(argv, '-Q');
        if (q.includes('SELECT TOP 20')) return 'dbo|SC7|45.2\r\ndbo|SA1|31.0\r\n';
        if (q.includes('SELECT COUNT(*)')) return '5\r\n';
        if (q.includes('REBUILD;')) throw new Error('rebuild indisponível (online pending)');
        return ''; // REORGANIZE e demais
      }
      return '';
    });

    const result = await service.runMssqlReindex({ database: 'PROTHEUS12' }, 'operator1');

    expect(result.ok).toBe(true);
    const detail = result.detail as {
      processed: Array<{ table: string; fragPct: number; acao: string }>;
      failed: unknown[];
      remaining: number;
    };
    expect(detail.processed).toEqual([
      { table: 'dbo.SC7', fragPct: 45.2, acao: 'reorganize' },
      { table: 'dbo.SA1', fragPct: 31, acao: 'reorganize' },
    ]);
    expect(detail.failed).toHaveLength(0);
    expect(detail.remaining).toBe(3); // 5 tabelas no total, 2 nesta rodada
    const queries = execCallsOf('sqlcmd').map((c) => argAfter(c.argv, '-Q'));
    expect(queries).toContain('ALTER INDEX ALL ON [dbo].[SC7] REBUILD;');
    expect(queries).toContain('ALTER INDEX ALL ON [dbo].[SC7] REORGANIZE;');
    expect(queries).toContain('ALTER INDEX ALL ON [dbo].[SA1] REORGANIZE;');
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'Rebuild de índices SQL Server',
        target: 'BANCO:PROTHEUS12',
        result: 'success',
      }),
    );
  });

  it('runOracleAnalyze: script dbms_stats verbatim (sem senha no arquivo), conecta user/senha@tns e audita', async () => {
    const dbaIni = writeDbaccessIni(
      '[DBACCESS_ORACLE]\r\nTYPE=ORACLE\r\nSERVER=ORASRV\r\nDATABASE=ORCL\r\n',
    );
    const { service, audit } = makeService({ settings: { lastDbaPath: dbaIni } });
    let scriptContent = '';
    installExec((file, argv) => {
      if (file === 'where') return 'C:\\oracle\\sqlplus.exe\r\n';
      if (file === 'sqlplus') {
        const scriptPath = String(argv[argv.length - 1] ?? '').replace(/^@/, '');
        scriptContent = readFileSync(scriptPath, 'utf-8');
        return '';
      }
      return '';
    });

    const result = await service.runOracleAnalyze(
      { schema: 'PROTHEUS', user: 'sysdba1', password: '0raS3cr3t', tns: 'ORCL' },
      'operator2',
    );

    expect(result.ok).toBe(true);
    expect(result.schema).toBe('PROTHEUS');
    // script verbatim do artigo TOTVS (seção 3)
    expect(scriptContent).toContain('WHENEVER SQLERROR EXIT SQL.SQLCODE');
    expect(scriptContent).toContain('exec sys.dbms_stats.gather_dictionary_stats');
    expect(scriptContent).toContain(
      "exec sys.dbms_stats.gather_schema_stats('PROTHEUS', CASCADE=>TRUE, METHOD_OPT=>'FOR ALL INDEXED COLUMNS')",
    );
    expect(scriptContent).toContain('EXIT');
    // a senha nunca é gravada no script — só na string de conexão do sqlplus
    expect(scriptContent).not.toContain('0raS3cr3t');
    const sqlplusCalls = execCallsOf('sqlplus');
    expect(sqlplusCalls).toHaveLength(1);
    expect(sqlplusCalls[0].argv[2]).toBe('sysdba1/0raS3cr3t@ORCL');
    expect(sqlplusCalls[0].argv[0]).toBe('-L');
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        actor: 'operator2',
        action: 'Estatísticas Oracle (dbms_stats)',
        target: 'BANCO:PROTHEUS',
        result: 'success',
      }),
    );
    // script temporário apagado ao final
    expect(existsSync(String(sqlplusCalls[0].argv[3] ?? '').replace(/^@/, ''))).toBe(false);
  });

  it('runOracleAnalyze: erro ORA- rejeita com BadRequest (tail do erro) e audita failure', async () => {
    const dbaIni = writeDbaccessIni(
      '[DBACCESS_ORACLE]\r\nTYPE=ORACLE\r\nSERVER=ORASRV\r\n',
    );
    const { service, audit } = makeService({ settings: { lastDbaPath: dbaIni } });
    installExec((file) => {
      if (file === 'sqlplus') return 'ORA-01017: invalid username/password; logon denied\r\n';
      return '';
    });

    await expect(
      service.runOracleAnalyze({ schema: 'PROTHEUS', user: 'u', password: 'p' }),
    ).rejects.toThrow(/ORA-01017/);
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'Estatísticas Oracle (dbms_stats)',
        result: 'failure',
      }),
    );
  });

  it('runPgVacuum: VACUUM (ANALYZE) exato, senha SÓ via env PGPASSWORD (nunca em argv), auditoria', async () => {
    const dbaIni = writeDbaccessIni(
      '[PPOSTGRES]\r\nSERVER=PGSRV\r\nPORT=5432\r\nDATABASE=protheus12\r\n',
    );
    const { service, audit } = makeService({ settings: { lastDbaPath: dbaIni } });
    installExec((file, argv) => {
      if (file === 'where') return 'C:\\psql.exe\r\n';
      if (argv.join(' ').includes('SHOW server_version_num')) return '160003\r\n';
      return '';
    });

    const result = await service.runPgVacuum(
      { database: 'protheus12', user: 'postgres', password: 'pgS3cr3t!', reindex: true },
      'operator3',
    );

    expect(result.ok).toBe(true);
    expect(result.database).toBe('protheus12');
    expect(result.detail.reindex).toBe(true);
    const psqlCalls = execCallsOf('psql');
    expect(psqlCalls.length).toBeGreaterThanOrEqual(3); // probe de versão + vacuum + reindex
    // senha NUNCA em argv — apenas via env PGPASSWORD
    for (const call of psqlCalls) {
      expect(call.argv.join(' ')).not.toContain('pgS3cr3t!');
      const env = (call.options.env ?? {}) as Record<string, string | undefined>;
      expect(env.PGPASSWORD).toBe('pgS3cr3t!');
    }
    const vacuumCall = psqlCalls.find((c) => argAfter(c.argv, '-c') === 'VACUUM (ANALYZE);');
    expect(vacuumCall).toBeDefined();
    expect(vacuumCall?.argv).toEqual([
      '-h', 'PGSRV',
      '-p', '5432',
      '-U', 'postgres',
      '-d', 'protheus12',
      '-v', 'ON_ERROR_STOP=1',
      '-c', 'VACUUM (ANALYZE);',
    ]);
    const reindexCall = psqlCalls.find(
      (c) => argAfter(c.argv, '-c') === 'REINDEX DATABASE "protheus12";',
    );
    expect(reindexCall).toBeDefined();
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        actor: 'operator3',
        action: 'VACUUM PostgreSQL',
        target: 'BANCO:protheus12',
        result: 'success',
      }),
    );
  });

  it('validação de identificadores rejeita injeção ("x; DROP TABLE") e aceita nomes suportados', () => {
    expect(() => validateMssqlIdentifier('x; DROP TABLE', 'database')).toThrow(
      /caracteres não suportados/,
    );
    expect(() => validateMssqlIdentifier('  ', 'database')).toThrow(/Informe "database"/);
    expect(validateMssqlIdentifier('PROTHEUS_12', 'database')).toBe('PROTHEUS_12');
    expect(() => validateOracleSchema('x; DROP TABLE')).toThrow(/caracteres não suportados/);
    expect(validateOracleSchema('PROD$12')).toBe('PROD$12');
    expect(() => validatePgDatabaseName('x; DROP TABLE')).toThrow(/caracteres não suportados/);
    expect(validatePgDatabaseName('protheus-12')).toBe('protheus-12');
    // identificador SQL Server com ] escapado (injeção por colchete impossível)
    expect(bracketQuoteIdent('a]b')).toBe('[a]]b]');
  });

  it('dbErrorTail redact a senha e corta o tail em 500 chars', () => {
    const tail = dbErrorTail(
      { stderr: 'FATAL: password authentication failed for user "postgres" (tentativa: S3cr3t!)' },
      'S3cr3t!',
    );
    expect(tail).toContain('***');
    expect(tail).not.toContain('S3cr3t!');
    const big = dbErrorTail({ message: 'x'.repeat(600) });
    expect(big.length).toBe(501); // '…' + 500
    expect(big.startsWith('…')).toBe(true);
  });

  it('ação de SGBD diferente do detectado rejeita com BadRequest PT-BR sem executar nada', async () => {
    const dbaIni = writeDbaccessIni(
      '[PPOSTGRES]\r\nSERVER=PGSRV\r\nPORT=5432\r\nDATABASE=protheus12\r\n',
    );
    const { service } = makeService({ settings: { lastDbaPath: dbaIni } });

    await expect(service.runMssqlStats({ database: 'PROTHEUS12' })).rejects.toThrow(
      /SGBD detectado é PostgreSQL, não SQL Server/,
    );
    expect(mockedExecFile).not.toHaveBeenCalled();
  });

  it('ação sem SGBD detectado rejeita orientando configurar o DBAccess no PACA', async () => {
    const { service } = makeService({ envs: [] });

    await expect(service.runPgVacuum({ database: 'protheus12', user: 'u', password: 'p' })).rejects.toThrow(
      /SGBD não detectado/,
    );
  });
});
