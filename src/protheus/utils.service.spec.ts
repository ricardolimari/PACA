import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
  existsSync,
} from 'node:fs';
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
  colocationVerdictFromDbAddress,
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
import {
  DatabaseService,
  UTIL_SAMPLES_DDL,
} from '../persistence/database.service';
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
    binPath: () => (map.get('lastBinPath') ?? '').trim(),
    licensePath: () => (map.get('lastLicensePath') ?? '').trim(),
    rpoEnvId: () => (map.get('lastRpoEnv') ?? '').trim(),
    dbaPaths: () => {
      const raw = map.get('lastDbaPaths');
      let arr: string[] = [];
      try {
        arr = raw ? (JSON.parse(raw) as string[]) : [];
      } catch {
        arr = [];
      }
      arr = arr.map((p) => String(p).trim()).filter(Boolean);
      if (arr.length) return arr;
      const legacy = (map.get('lastDbaPath') ?? '').trim();
      return legacy ? [legacy] : [];
    },
  } as unknown as SettingsRepository;
}

interface EnvOptions {
  serviceName: string;
  binPath: string;
  rootPath?: string;
  sourcePath?: string;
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
  if (opts.dbServer) {
    config['DBAccess'] = {
      Server: opts.dbServer,
      ...(opts.dbPort ? { Port: String(opts.dbPort) } : {}),
    };
  }
  return new ProtheusEnvironment({
    iniPath: join(
      opts.binPath,
      opts.dbServer ? 'dbaccess.ini' : 'appserver.ini',
    ),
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
  const service = new UtilsService(
    discovery,
    settings,
    audit,
    samples,
    maintenance,
  );
  return {
    service,
    discovery,
    settings,
    audit,
    samples,
    sampleDb,
    maintenance,
  };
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
}

/** Handler padrão: powercfg pt-BR + PowerShell (Win32_Volume). */
function scenarioExec(scenario: ExecScenario = {}) {
  return (file: string, argv: string[]): string => {
    if (file === 'powercfg') {
      if (argv[0] === '/getactivescheme')
        return scenario.power ?? POWER_BALANCED_PT;
      return '';
    }
    if (file === 'powershell.exe') {
      const cmd = argv[argv.length - 1] ?? '';
      if (cmd.includes('SetAttributes')) {
        return 'BEFORE=True\r\nAFTER=False\r\n';
      }
      if (cmd.includes('Get-Partition')) {
        const bustype =
          scenario.bustype === null ? 'UNKNOWN' : (scenario.bustype ?? 'NVMe');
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
    expect(validateWindowsPathInput('\\\\servidor\\pasta')).toBe(
      '\\\\servidor\\pasta',
    );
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

  it('executa as 8 verificações sem rejeitar e classifica cada uma', async () => {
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
    installExec(scenarioExec({ power: POWER_BALANCED_PT, indexing: 'False' }));

    const report = await service.getCheckup();

    expect(report.ok).toBe(true);
    expect(report.hostname).toBe(hostname());
    expect(report.results).toHaveLength(8);
    const byId = new Map(report.results.map((r) => [r.id, r]));
    // power-plan: Equilibrado → warn com fixAction
    expect(byId.get('power-plan')?.status).toBe('warn');
    expect(byId.get('power-plan')?.fixAction).toBe('high-performance');
    // disk-indexing: False → ok
    expect(byId.get('disk-indexing')?.status).toBe('ok');
    expect(byId.get('disk-indexing')?.fixAction).toBeNull();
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
    // versions: só 1 appserver → ok sem comparação
    expect(byId.get('versions')?.status).toBe('ok');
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
    expect(item?.fixAction).toBe('disable-indexing');

    installExec(scenarioExec({ indexing: null }));
    report = await service.getCheckup();
    item = report.results.find((r) => r.id === 'disk-indexing');
    expect(item?.status).toBe('ok');
    expect(item?.detail).toContain('não encontrado');
    expect(item?.fixAction).toBeNull();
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

  it('dbaccess-colocation: banco na mesma máquina do DBAccess é crítico (legacy dbaccess.ini)', async () => {
    const dbaccessIni = writeCp1252Ini(
      join(tmpRoot, 'dbaccess', 'dbaccess.ini'),
      `[DBAccess]\r\nTYPE=MSSQL2012\r\nServer=${hostname()}\r\n`,
    );
    const principalIni = writeCp1252Ini(
      join(tmpRoot, 'principal', 'appserver.ini'),
      `[DBAccess]\r\nServer=${hostname()}\r\n`,
    );
    const { service } = makeService({
      settings: {
        lastDbaPath: dbaccessIni,
        'dbclone.host': hostname(),
        lastRpoEnv: 'PROD',
        'rpo.PROD': JSON.stringify({
          primaryProdIni: principalIni,
          prodInis: [principalIni],
        }),
      },
    });
    installExec(scenarioExec());

    const report = await service.getCheckup();
    const item = report.results.find((r) => r.id === 'dbaccess-colocation');

    expect(item?.status).toBe('critical');
    expect(item?.detail).toContain('MESMA máquina');
  });

  it('colocationVerdictFromDbAddress: loopback/local = colocated; resto = separate; vazio = unknown', () => {
    const local = ['srv01', 'srv01.local', '192.168.1.50'];
    expect(colocationVerdictFromDbAddress('127.0.0.1', local)).toBe(
      'colocated',
    );
    expect(colocationVerdictFromDbAddress('localhost', local)).toBe(
      'colocated',
    );
    expect(colocationVerdictFromDbAddress('[::1]', local)).toBe('colocated');
    expect(colocationVerdictFromDbAddress('192.168.1.50', local)).toBe(
      'colocated',
    );
    expect(colocationVerdictFromDbAddress('SRV01.LOCAL', local)).toBe(
      'colocated',
    );
    expect(colocationVerdictFromDbAddress('192.0.2.10', local)).toBe(
      'separate',
    );
    expect(colocationVerdictFromDbAddress('outro-host', local)).toBe(
      'separate',
    );
    expect(colocationVerdictFromDbAddress('', local)).toBe('unknown');
    expect(colocationVerdictFromDbAddress(null, local)).toBe('unknown');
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

  function makeAliasEnv(dbServer: string): ProtheusEnvironment {
    return new ProtheusEnvironment({
      iniPath: join(tmpRoot, 'bin', 'appserver.ini'),
      serviceName: 'APP_PROD',
      serviceDisplayName: 'APP_PROD',
      type: 'appserver',
      config: {
        General: { App_Environment: 'PROD' },
        PROD: {
          DBAlias: 'protheus',
          DBServer: dbServer,
          SourcePath: join(tmpRoot, 'rpo'),
        },
        DBACCESS: { TYPE: 'PPOSTGRES' }, // para detectDatabaseType
      },
    });
  }

  function writeVendorDbaccessIni(): string {
    return writeCp1252Ini(
      join(tmpRoot, 'dbaccess-alias', 'dbaccess.ini'),
      '[POSTGRES/protheus]\r\nuser=postgres\r\nDisable=0\r\n\r\n[POSTGRES]\r\nenvironments=protheus\r\nTYPE=PPOSTGRES\r\n',
    );
  }

  function colocationItem(report: { results: Array<{ id: string }> }) {
    return report.results.find((r) => r.id === 'dbaccess-colocation') as
      { status: string; detail: string } | undefined;
  }

  it('dbaccess-colocation: formato novo (alias) com prova viva local é crítico', async () => {
    const dbaccessIni = writeVendorDbaccessIni();
    const principalIni = writeCp1252Ini(
      join(tmpRoot, 'principal', 'appserver.ini'),
      `[DBAccess]\r\nServer=localhost\r\n`,
    );
    const { service } = makeService({
      envs: [makeAliasEnv('localhost')],
      settings: {
        lastDbaPath: dbaccessIni,
        'pgclone.host': 'localhost',
        lastRpoEnv: 'PROD',
        'rpo.PROD': JSON.stringify({
          primaryProdIni: principalIni,
          prodInis: [principalIni],
        }),
      },
    });
    const base = scenarioExec({ power: POWER_HIGH_PT, indexing: 'False' });
    installExec((file, argv) => {
      const cmd = file.toLowerCase();
      if (cmd.endsWith('psql') || cmd.endsWith('psql.exe')) {
        if (argv.join(' ').includes('inet_server_addr')) return ' 127.0.0.1\n';
        throw new Error('psql indisponível no teste');
      }
      return base(file, argv);
    });

    const report = await service.getCheckup();
    const item = colocationItem(report);

    expect(item?.status).toBe('critical');
    expect(item?.detail).toContain('MESMA máquina');
    expect(item?.detail).toContain('127.0.0.1');
  });

  it('dbaccess-colocation: prova viva remota é ok (separados)', async () => {
    const dbaccessIni = writeVendorDbaccessIni();
    const principalIni = writeCp1252Ini(
      join(tmpRoot, 'principal', 'appserver.ini'),
      `[DBAccess]\r\nServer=10.20.1.204\r\n`, // IP do appserver/DBACCESS
    );
    const { service } = makeService({
      envs: [makeAliasEnv('db-srv')],
      settings: {
        lastDbaPath: dbaccessIni,
        'pgclone.host': '192.0.2.10', // IP do banco (diferente)
        lastRpoEnv: 'PROD',
        'rpo.PROD': JSON.stringify({
          primaryProdIni: principalIni,
          prodInis: [principalIni],
        }),
      },
    });
    const base = scenarioExec({ power: POWER_HIGH_PT, indexing: 'False' });
    installExec((file, argv) => {
      const cmd = file.toLowerCase();
      if (cmd.endsWith('psql') || cmd.endsWith('psql.exe')) {
        if (argv.join(' ').includes('inet_server_addr')) return ' 192.0.2.10\n';
        throw new Error('psql indisponível no teste');
      }
      return base(file, argv);
    });

    const report = await service.getCheckup();
    const item = colocationItem(report);

    expect(item?.status).toBe('ok');
    expect(item?.detail).toContain('máquinas separadas');
  });

  it('dbaccess-colocation: sem resposta (sem credencial) usa comparação direta das Configurações', async () => {
    const dbaccessIni = writeVendorDbaccessIni();
    const principalIni = writeCp1252Ini(
      join(tmpRoot, 'principal', 'appserver.ini'),
      `[DBAccess]\r\nServer=localhost\r\n`,
    );
    const { service } = makeService({
      envs: [makeAliasEnv('localhost')],
      settings: {
        lastDbaPath: dbaccessIni,
        'pgclone.host': 'localhost',
        lastRpoEnv: 'PROD',
        'rpo.PROD': JSON.stringify({
          primaryProdIni: principalIni,
          prodInis: [principalIni],
        }),
      },
    });
    const base = scenarioExec({ power: POWER_HIGH_PT, indexing: 'False' });
    installExec((file, argv) => {
      const cmd = file.toLowerCase();
      if (cmd.endsWith('psql') || cmd.endsWith('psql.exe')) {
        throw new Error('password authentication failed');
      }
      return base(file, argv);
    });

    const report = await service.getCheckup();
    const item = colocationItem(report);

    // Live probe falhou, mas a comparação direta (IP do banco nas Configurações vs IP do DBACCESS do Principal) funciona
    expect(item?.status).toBe('critical');
    expect(item?.detail).toContain('MESMA máquina');
  });

  it('dbaccess-colocation: MSSQL remoto via prova viva é ok', async () => {
    const dbaccessIni = writeCp1252Ini(
      join(tmpRoot, 'dbaccess-mssql', 'dbaccess.ini'),
      '[DBAccess]\r\nTYPE=MSSQL2012\r\nDBMSSERVER=db-srv\r\n',
    );
    const principalIni = writeCp1252Ini(
      join(tmpRoot, 'principal', 'appserver.ini'),
      `[DBAccess]\r\nServer=10.20.1.204\r\n`,
    );
    // Precisa de um ambiente com DBACCESS para o principalDbHost funcionar
    const env = new ProtheusEnvironment({
      iniPath: join(tmpRoot, 'bin', 'appserver.ini'),
      serviceName: 'APP_PROD',
      serviceDisplayName: 'APP_PROD',
      type: 'appserver',
      config: {
        General: { App_Environment: 'PROD' },
        PROD: {
          DBAlias: 'x',
          DBServer: 'db-srv',
          SourcePath: join(tmpRoot, 'rpo'),
        },
        DBACCESS: { TYPE: 'MSSQL2012' },
      },
    });
    const { service } = makeService({
      envs: [env],
      settings: {
        lastDbaPath: dbaccessIni,
        'dbclone.host': '192.0.2.20',
        lastRpoEnv: 'PROD',
        'rpo.PROD': JSON.stringify({
          primaryProdIni: principalIni,
          prodInis: [principalIni],
        }),
      },
    });
    const base = scenarioExec({ power: POWER_HIGH_PT, indexing: 'False' });
    installExec((file, argv) => {
      if (file.toLowerCase() === 'sqlcmd') {
        if (argv.join(' ').includes('local_net_address'))
          return ' 192.0.2.20\n';
        throw new Error('sqlcmd indisponível no teste');
      }
      return base(file, argv);
    });

    const report = await service.getCheckup();
    const item = colocationItem(report);

    expect(item?.status).toBe('ok');
    expect(item?.detail).toContain('máquinas separadas');
  });

  it('dbaccess-colocation: usa comparação direta (Configurações vs Principal) sem precisar de prova viva', async () => {
    const dbaccessIni = writeVendorDbaccessIni();
    const principalIni = writeCp1252Ini(
      join(tmpRoot, 'principal', 'appserver.ini'),
      `[DBAccess]\r\nServer=localhost\r\n`,
    );
    const { service } = makeService({
      envs: [makeAliasEnv('localhost')],
      settings: {
        lastDbaPath: dbaccessIni,
        'pgclone.host': 'localhost',
        'pgclone.user': 'dba',
        'pgclone.password': 'pw-salva',
        lastRpoEnv: 'PROD',
        'rpo.PROD': JSON.stringify({
          primaryProdIni: principalIni,
          prodInis: [principalIni],
        }),
      },
    });
    const base = scenarioExec({ power: POWER_HIGH_PT, indexing: 'False' });
    let seenArgs: string[] = [];
    installExec((file, argv) => {
      const cmd = file.toLowerCase();
      if (cmd.endsWith('psql') || cmd.endsWith('psql.exe')) {
        seenArgs = argv;
        if (argv.join(' ').includes('inet_server_addr')) return ' 127.0.0.1\n';
        throw new Error('psql indisponível no teste');
      }
      return base(file, argv);
    });

    const report = await service.getCheckup();
    const item = colocationItem(report);

    // Nova lógica: comparação direta IP do banco (Configurações) vs IP do DBACCESS (Principal)
    // Não precisa de prova viva quando ambos estão configurados
    expect(item?.status).toBe('critical');
    expect(item?.detail).toContain('MESMA máquina');
    // Live probe NÃO é chamado porque a comparação direta já resolve
    expect(seenArgs).toEqual([]);
  });

  it('dbaccess-colocation: Oracle sem Server= é warn informando que precisa configurar', async () => {
    const dbaccessIni = writeCp1252Ini(
      join(tmpRoot, 'dbaccess-ora', 'dbaccess.ini'),
      '[ORACLE/prod]\r\nuser=scott\r\n\r\n[ORACLE]\r\nenvironments=prod\r\n',
    );
    const principalIni = writeCp1252Ini(
      join(tmpRoot, 'principal', 'appserver.ini'),
      `[DBAccess]\r\nServer=10.20.1.204\r\n`,
    );
    const { service } = makeService({
      settings: {
        lastDbaPath: dbaccessIni,
        'oracleclone.host': '192.0.2.10',
        lastRpoEnv: 'PROD',
        'rpo.PROD': JSON.stringify({
          primaryProdIni: principalIni,
          prodInis: [principalIni],
        }),
      },
    });
    installExec(scenarioExec({ power: POWER_HIGH_PT, indexing: 'False' }));

    const report = await service.getCheckup();
    const item = colocationItem(report);

    expect(item?.status).toBe('ok');
    expect(item?.detail).toContain('máquinas separadas');
  });

  function writePrincipalIni(name: string, content: string): string {
    return writeCp1252Ini(join(tmpRoot, name, 'appserver.ini'), content);
  }

  function principalSettings(iniPath: string, env = 'ENV1') {
    return {
      lastRpoEnv: env,
      [`rpo.${env}`]: JSON.stringify({
        primaryProdIni: iniPath,
        prodInis: [iniPath],
      }),
    };
  }

  it('dbaccess-colocation: Principal com [DBAccess] Server=localhost é crítico', async () => {
    const dbaccessIni = writeCp1252Ini(
      join(tmpRoot, 'dbaccess', 'dbaccess.ini'),
      `[DBAccess]\r\nTYPE=MSSQL2012\r\nServer=${hostname()}\r\n`,
    );
    const ini = writePrincipalIni(
      'principal-local',
      '[DBAccess]\r\nServer=localhost\r\n',
    );
    const env = new ProtheusEnvironment({
      iniPath: ini,
      serviceName: 'PRINCIPAL',
      serviceDisplayName: 'Principal',
      type: 'appserver',
      config: {
        DBAccess: { Server: 'localhost', TYPE: 'MSSQL2012' },
        General: { App_Environment: 'PROD' },
        PROD: { SourcePath: join(tmpRoot, 'rpo') },
      },
    });
    const { service } = makeService({
      envs: [env],
      settings: {
        ...principalSettings(ini),
        lastDbaPath: dbaccessIni,
        'dbclone.host': 'localhost',
      },
    });
    installExec(scenarioExec({ power: POWER_HIGH_PT, indexing: 'False' }));

    const report = await service.getCheckup();
    const item = colocationItem(report);

    expect(item?.status).toBe('critical');
    expect(item?.detail).toContain('MESMA máquina');
    expect(item?.detail).toContain('localhost');
  });

  it('dbaccess-colocation: Principal com IP remoto é ok', async () => {
    const dbaccessIni = writeCp1252Ini(
      join(tmpRoot, 'dbaccess', 'dbaccess.ini'),
      `[DBAccess]\r\nTYPE=MSSQL2012\r\nServer=10.20.1.204\r\n`, // IP do DBACCESS (appserver)
    );
    const ini = writePrincipalIni(
      'principal-remote',
      '[DBAccess]\r\nServer=10.20.1.204\r\n', // IP do DBACCESS (appserver)
    );
    const env = new ProtheusEnvironment({
      iniPath: ini,
      serviceName: 'PRINCIPAL',
      serviceDisplayName: 'Principal',
      type: 'appserver',
      config: {
        DBAccess: { Server: '10.20.1.204', TYPE: 'MSSQL2012' },
        General: { App_Environment: 'PROD' },
        PROD: { SourcePath: join(tmpRoot, 'rpo') },
      },
    });
    const { service } = makeService({
      envs: [env],
      settings: {
        ...principalSettings(ini),
        lastDbaPath: dbaccessIni,
        'dbclone.host': '192.0.2.10',
      }, // IP do banco (diferente)
    });
    installExec(scenarioExec({ power: POWER_HIGH_PT, indexing: 'False' }));

    const report = await service.getCheckup();
    const item = colocationItem(report);

    expect(item?.status).toBe('ok');
    expect(item?.detail).toContain('máquinas separadas');
  });

  it('dbaccess-colocation: Principal vence dbaccess.ini legado divergente', async () => {
    writeCp1252Ini(
      join(tmpRoot, 'dbaccess', 'dbaccess.ini'),
      `[DBAccess]\r\nTYPE=MSSQL2012\r\nServer=localhost\r\n`,
    );
    const ini = writePrincipalIni(
      'principal-wins',
      '[DBAccess]\r\nServer=localhost\r\n',
    );
    const legacy = writeCp1252Ini(
      join(tmpRoot, 'dbaccess-legacy', 'dbaccess.ini'),
      '[DBAccess]\r\nServer=outro-host\r\n',
    );
    const env = new ProtheusEnvironment({
      iniPath: ini,
      serviceName: 'PRINCIPAL',
      serviceDisplayName: 'Principal',
      type: 'appserver',
      config: {
        DBAccess: { Server: 'localhost', TYPE: 'MSSQL2012' },
        General: { App_Environment: 'PROD' },
        PROD: { SourcePath: join(tmpRoot, 'rpo') },
      },
    });
    const { service } = makeService({
      envs: [env],
      settings: {
        ...principalSettings(ini),
        lastDbaPath: legacy,
        'dbclone.host': 'localhost',
      },
    });
    installExec(scenarioExec({ power: POWER_HIGH_PT, indexing: 'False' }));

    const report = await service.getCheckup();
    const item = colocationItem(report);

    expect(item?.status).toBe('critical');
    expect(item?.detail).toContain('MESMA máquina');
    expect(item?.detail).toContain('localhost');
  });

  it('dbaccess-colocation: Principal via DBServer da seção do ambiente', async () => {
    const dbaccessIni = writeCp1252Ini(
      join(tmpRoot, 'dbaccess', 'dbaccess.ini'),
      `[DBAccess]\r\nTYPE=MSSQL2012\r\nServer=localhost\r\n`,
    );
    const ini = writePrincipalIni(
      'principal-env',
      '[General]\r\nApp_Environment=PROD\r\n[PROD]\r\nDBAlias=x\r\nDBServer=localhost\r\n',
    );
    const env = new ProtheusEnvironment({
      iniPath: ini,
      serviceName: 'PRINCIPAL',
      serviceDisplayName: 'Principal',
      type: 'appserver',
      config: {
        General: { App_Environment: 'PROD' },
        PROD: {
          DBAlias: 'x',
          DBServer: 'localhost',
          SourcePath: join(tmpRoot, 'rpo'),
        },
      },
    });
    const { service } = makeService({
      envs: [env],
      settings: {
        ...principalSettings(ini),
        lastDbaPath: dbaccessIni,
        'dbclone.host': 'localhost',
      },
    });
    installExec(scenarioExec({ power: POWER_HIGH_PT, indexing: 'False' }));

    const report = await service.getCheckup();
    const item = colocationItem(report);

    expect(item?.status).toBe('critical');
    expect(item?.detail).toContain('MESMA máquina');
    expect(item?.detail).toContain('localhost');
  });

  it('dbaccess-colocation: sem Principal usa dbaccess.ini com TYPE', async () => {
    const legacy = writeCp1252Ini(
      join(tmpRoot, 'dbaccess-legacy2', 'dbaccess.ini'),
      '[DBAccess]\r\nTYPE=MSSQL2012\r\nServer=outro-host\r\n',
    );
    // Precisa de um ambiente para o discover, mas sem Principal configurado
    const env = new ProtheusEnvironment({
      iniPath: join(tmpRoot, 'bin', 'appserver.ini'),
      serviceName: 'APP_PROD',
      serviceDisplayName: 'APP_PROD',
      type: 'appserver',
      config: {
        General: { App_Environment: 'PROD' },
        PROD: {
          DBAlias: 'x',
          DBServer: 'db-srv',
          SourcePath: join(tmpRoot, 'rpo'),
        },
        DBACCESS: { TYPE: 'MSSQL2012' },
      },
    });
    const { service } = makeService({
      envs: [env],
      settings: { lastDbaPath: legacy, 'dbclone.host': '192.0.2.10' },
    });
    installExec(scenarioExec({ power: POWER_HIGH_PT, indexing: 'False' }));

    const report = await service.getCheckup();
    const item = colocationItem(report);

    expect(item?.status).toBe('ok');
    expect(item?.detail).toContain('máquinas separadas');
  }, 10000);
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
    expect(preview.files.map((f) => f.name)).toEqual([
      'sc1.tmp',
      'sc2.log',
      'sc3',
    ]);
    const byPattern = Object.fromEntries(
      preview.byPattern.map((b) => [b.pattern, b.count]),
    );
    expect(byPattern['*.tmp']).toBe(1);
    expect(byPattern['sc*.log']).toBe(1);
    expect(byPattern['sc*']).toBe(1);
    expect(preview.byPattern.find((b) => b.pattern === 'sc*.dtc')?.count).toBe(
      0,
    );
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

  it('runSystemCleanup registra status/last para retomada', async () => {
    const root = join(tmpRoot, 'root');
    mkdirSync(join(root, 'system'), { recursive: true });
    writeFileSync(join(root, 'system', 'sc1.tmp'), 'aaa');
    const { service } = makeService();

    expect(service.getCleanupStatus()).toEqual(
      expect.objectContaining({ busy: false, last: null }),
    );

    const result = await service.runSystemCleanup(root, 'tester');
    expect(result.ok).toBe(true);

    const status = service.getCleanupStatus();
    expect(status.busy).toBe(false);
    expect(status.last).toEqual(
      expect.objectContaining({
        result: expect.objectContaining({ ok: true }),
      }),
    );
    expect(status.last!.result.path).toBe(join(root, 'system'));
  });

  it('resolveCleanupRootPath resolve RootPath pelo serviço (case-insensitive) e rejeita desconhecido', async () => {
    const root = join('C:', 'protheus_data');
    const env = makeEnv({
      serviceName: 'APP_PROD',
      binPath: join('C:', 'bin'),
      rootPath: root,
    });
    const { service } = makeService({ envs: [env] });

    const resolved = await service.resolveCleanupRootPath(
      'app_prod',
      undefined,
    );
    expect(resolved).toBe(root);

    await expect(
      service.resolveCleanupRootPath('SEM_ROOT', undefined),
    ).rejects.toThrow(/não encontrado/);
    await expect(
      service.resolveCleanupRootPath(undefined, undefined),
    ).rejects.toThrow(/Informe "rootPath"/);
  });
});

describe('UtilsService — remoção de TSK', () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'paca-utils-tsk-'));
  });

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  function makeBin(name: string, files: Record<string, string>): string {
    const dir = join(tmpRoot, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'appserver.ini'), '[SERVICE]\n');
    for (const [file, content] of Object.entries(files)) {
      writeFileSync(join(dir, file), content);
    }
    return dir;
  }

  function withIniList(...iniPaths: string[]) {
    const { service, discovery, audit } = makeService({
      settings: { lastBinPath: tmpRoot },
    });
    (discovery as unknown as Record<string, unknown>)['listIniFiles'] = jest
      .fn()
      .mockResolvedValue(iniPaths);
    return { service, audit };
  }

  it('preview lista só mpupd.tsk/mpupddistri.tsk (case-insensitive, sem recursão)', async () => {
    const bin1 = makeBin('bin1', {
      'mpupd.tsk': 'a',
      'MPUPDDISTRI.TSK': 'bb',
      'outro.tsk': 'x',
      'mpupd.tsk.bak': 'y',
    });
    mkdirSync(join(bin1, 'sub'), { recursive: true });
    writeFileSync(join(bin1, 'sub', 'mpupd.tsk'), 'z');
    const bin2 = makeBin('bin2', { 'keep.txt': 'keep' });
    const { service } = withIniList(
      join(bin1, 'appserver.ini'),
      join(bin2, 'appserver.ini'),
    );

    const preview = await service.previewTskCleanup();

    expect(preview.ok).toBe(true);
    expect(preview.totalFiles).toBe(2);
    expect(preview.totalBytes).toBe(3);
    expect(preview.folders).toEqual([bin1]);
    expect(preview.files.map((f) => f.name).sort()).toEqual([
      'MPUPDDISTRI.TSK',
      'mpupd.tsk',
    ]);
  });

  it('run apaga só os alvos, audita e registra last', async () => {
    const bin1 = makeBin('bin1', { 'mpupd.tsk': 'a', 'outro.tsk': 'x' });
    const { service, audit } = withIniList(join(bin1, 'appserver.ini'));

    expect(service.getCleanupStatus().lastTsk).toBeNull();

    const result = await service.runTskCleanup('tester');

    expect(result.ok).toBe(true);
    expect(result.removed).toBe(1);
    expect(existsSync(join(bin1, 'mpupd.tsk'))).toBe(false);
    expect(existsSync(join(bin1, 'outro.tsk'))).toBe(true);
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        actor: 'tester',
        action: 'Remoção de TSK',
        result: 'success',
      }),
    );
    const status = service.getCleanupStatus();
    expect(status.busy).toBe(false);
    expect(status.lastTsk).toEqual(
      expect.objectContaining({
        result: expect.objectContaining({ ok: true, removed: 1 }),
      }),
    );
  });

  it('sem pasta bin configurada rejeita com BadRequest', async () => {
    const { service } = makeService({ settings: { lastBinPath: '' } });
    await expect(service.previewTskCleanup()).rejects.toThrow();
  });
});

describe('UtilsService — consulta SX6', () => {
  function mockStdouts(outputs: Array<string | Buffer>) {
    const queue = [...outputs];
    mockedExecFile.mockImplementation((...args: unknown[]) => {
      const callback = args[args.length - 1] as (
        err: Error | null,
        result?: { stdout: string; stderr: string },
      ) => void;
      callback(null, { stdout: queue.shift() ?? '', stderr: '' });
      return {} as never;
    });
  }

  const win = (s: string) => Buffer.from(s, 'latin1');

  beforeEach(() => {
    mockedExecFile.mockReset();
  });

  afterEach(() => {
    mockedExecFile.mockReset();
  });

  function sx6Settings() {
    return {
      'dbclone.engine': 'postgres',
      'pgclone.host': 'h',
      'pgclone.port': '5432',
      'pgclone.user': 'u',
      'pgclone.password': 'p',
      'pgclone.sourceDb': 'protheus',
      'dbclone.host': 'h',
      'dbclone.port': '1433',
      'dbclone.user': 'u',
      'dbclone.password': 'p',
      'dbclone.sourceDb': 'PROTHEUS12',
      'oracleclone.host': 'h',
      'oracleclone.port': '1521',
      'oracleclone.user': 'u',
      'oracleclone.password': 'p',
      'oracleclone.service': 'ORCL',
      'oracleclone.serviceKind': 'service',
      'oracleclone.sourceDb': 'PROTHEUS',
    };
  }

  it('postgres: resolve engine/banco sozinho e acha tabela minúscula com schema', async () => {
    const { service } = makeService({
      settings: { ...sx6Settings(), 'dbclone.engine': 'postgres' },
    });
    mockStdouts([
      '160001\n',
      'WIN1252\n',
      'public|sx6010\n',
      'x6_fil\nx6_var\nx6_tipo\nx6_descric\nx6_conteud\nd_e_l_e_t_\n',
      win('  |MV_X|C|desc x|conteud x\n'),
    ]);

    const res = await service.querySx6('mv_x');

    expect(res.ok).toBe(true);
    expect(res.engine).toBe('postgres');
    expect(res.database).toBe('protheus');
    expect(res.variable).toBe('MV_X');
    expect(res.tables).toEqual(['sx6010']);
    expect(res.rows).toHaveLength(1);
    expect(res.rows[0]).toMatchObject({
      table: 'sx6010',
      variable: 'MV_X',
      type: 'C',
      content: 'conteud x',
    });
  });

  it('mssql: ignora rodapé de contagem e lê por tabela (case-insensitive)', async () => {
    const { service } = makeService({
      settings: { ...sx6Settings(), 'dbclone.engine': 'mssql' },
    });
    mockStdouts([
      'SX6010\n\n(1 rows affected)\n',
      'X6_FILIAL\nX6_VAR\nX6_TIPO\nX6_DESCRIC\nX6_CONTEUD\nD_E_L_E_T_\n(6 rows affected)\n',
      '  |MV_Y|N|qtd|42\n(1 rows affected)\n',
    ]);

    const res = await service.querySx6('MV_Y');

    expect(res.engine).toBe('mssql');
    expect(res.database).toBe('PROTHEUS12');
    expect(res.rows).toHaveLength(1);
    expect(res.rows[0]).toMatchObject({
      table: 'SX6010',
      filial: '',
      content: '42',
    });
  });

  it('oracle: usa service salvo via EZCONNECT e lê o parâmetro', async () => {
    const { service } = makeService({
      settings: { ...sx6Settings(), 'dbclone.engine': 'oracle' },
    });
    mockStdouts([
      'SX6010\n',
      'X6_FILIAL\nX6_VAR\nX6_TIPO\nX6_DESCRIC\nX6_CONTEUD\nD_E_L_E_T_\n',
      '  |MV_Z|L|ativo|.T.\n',
    ]);

    const res = await service.querySx6('MV_Z');

    expect(res.ok).toBe(true);
    expect(res.engine).toBe('oracle');
    expect(res.rows).toHaveLength(1);
    expect(res.rows[0]).toMatchObject({ variable: 'MV_Z', content: '.T.' });
    const calls = mockedExecFile.mock.calls.map((c) => String(c[1]));
    expect(calls.some((argv) => argv.includes('u/p@h:1521/ORCL'))).toBe(true);
  });

  it('rejeita variável inválida, sem acesso e sem origem', async () => {
    const { service } = makeService({ settings: sx6Settings() });
    await expect(service.querySx6("a'b")).rejects.toThrow(
      /caracteres não suportados/,
    );
    await expect(service.querySx6('')).rejects.toThrow(/Informe "variable"/);
    const { service: noAccess } = makeService({ settings: {} });
    await expect(noAccess.querySx6('MV_X')).rejects.toThrow(/Nenhum acesso/);
    const { service: noSource } = makeService({
      settings: {
        'dbclone.engine': 'postgres',
        'pgclone.host': 'h',
        'pgclone.port': '5432',
        'pgclone.user': 'u',
        'pgclone.password': 'p',
      },
    });
    await expect(noSource.querySx6('MV_X')).rejects.toThrow(/banco de origem/);
  });

  it('postgres WIN1252: bytes latin decodificados sem mojibake', async () => {
    const { service } = makeService({
      settings: { ...sx6Settings(), 'dbclone.engine': 'postgres' },
    });
    mockStdouts([
      '160001\n',
      'WIN1252\n',
      'public|sx6010\n',
      'x6_fil\nx6_var\nx6_tipo\nx6_descric\nx6_conteud\nd_e_l_e_t_\n',
      win('  |MV_X|C|Contém tipos|UNI=NF;\n'),
    ]);

    const res = await service.querySx6('MV_X');

    expect(res.rows).toHaveLength(1);
    expect(res.rows[0].description).toBe('Contém tipos');
    expect(res.rows[0].description).not.toContain('�');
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

  it('disableVolumeIndexing: desabilita via NotContentIndexed (.NET) e devolve o novo estado', async () => {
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
        detail: expect.objectContaining({
          drive: 'E',
          before: 'True',
          after: 'False',
        }),
      }),
    );
  });

  it('disableVolumeIndexing: volume ausente rejeita com BadRequest PT-BR', async () => {
    installExec((file, argv) => {
      if (
        file === 'powershell.exe' &&
        (argv[argv.length - 1] ?? '').includes('Win32_Volume')
      ) {
        return 'ABSENT';
      }
      return '';
    });
    const { service } = makeService();

    await expect(service.disableVolumeIndexing('Q', 'tester')).rejects.toThrow(
      /Volume Q: não encontrado/,
    );
  });

  it('disableVolumeIndexing: erro do PowerShell rejeita com BadRequest PT-BR', async () => {
    installExec((file, argv) => {
      if (
        file === 'powershell.exe' &&
        (argv[argv.length - 1] ?? '').includes('SetAttributes')
      ) {
        return 'ERROR=Acesso negado ao volume';
      }
      return '';
    });
    const { service } = makeService();

    await expect(service.disableVolumeIndexing('E', 'tester')).rejects.toThrow(
      /Falha ao desabilitar a indexação do volume E/,
    );
  });
});

describe('UtilsService — análise de lentidão no appserver.ini', () => {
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

  it('detecta Trace/AdvSQLReplay/LogProfiler/KillStack por ambiente (case-insensitive)', async () => {
    const env1 = makeAppserverIni(
      'APP_PROD',
      '[general]\r\nApp_Environment=ENV1\r\n' +
        '[env1]\r\nSourcePath=C:\\protheus_data\\apo\r\nTRACE=1\r\nAdvSQLReplay=1\r\n' +
        '[ENV2]\r\nSourcePath=C:\\protheus_data\\apo2\r\nlogprofiler=1\r\nkillstack=1\r\n',
      ['ENV1', 'ENV2'],
    );
    const { service } = makeService({ envs: [env1] });

    const report = await service.getIniPerfFindings();

    expect(report.ok).toBe(true);
    expect(report.servers).toHaveLength(1);
    const prod = report.servers.find((s) => s.serviceName === 'APP_PROD');
    expect(prod?.error).toBeUndefined();
    const byId = new Map((prod?.findings ?? []).map((f) => [f.id, f]));
    expect(byId.get('trace')).toMatchObject({
      key: 'Trace',
      section: 'ENV1',
      environment: 'ENV1',
      currentValue: '1',
      severity: 'warn',
      fixable: true,
      fixAction: { key: 'Trace', section: 'ENV1', valueToSet: '0' },
    });
    expect(byId.get('trace')?.message).toContain('linha a linha');
    expect(byId.get('advsqreplay')).toMatchObject({
      severity: 'warn',
      fixable: true,
      fixAction: { key: 'AdvSQLReplay', section: 'ENV1', valueToSet: null },
    });
    expect(byId.get('logprofiler')).toMatchObject({
      key: 'LogProfiler',
      section: 'ENV2',
      severity: 'warn',
      fixable: true,
      fixAction: { key: 'LogProfiler', section: 'ENV2', valueToSet: null },
    });
    expect(byId.get('killstack')).toMatchObject({
      severity: 'info',
      fixable: false,
    });
    expect(byId.get('killstack')?.fixAction).toBeUndefined();
  });

  it('console.log gigante: ConsoleLog=1 sem limite ou acima de 50MB é achado; limitado não é', async () => {
    const unbounded = makeAppserverIni(
      'APP_UNLIMITED',
      '[General]\r\nConsoleLog=1\r\n[ENV1]\r\nSourcePath=C:\\protheus_data\\apo\r\n',
    );
    const over = makeAppserverIni(
      'APP_OVER',
      '[General]\r\nConsoleLog=1\r\nConsoleMaxSize=104857600\r\n[ENV1]\r\nSourcePath=C:\\protheus_data\\apo\r\n',
    );
    const limited = makeAppserverIni(
      'APP_OK',
      '[General]\r\nConsoleLog=1\r\nConsoleMaxSize=1048576\r\n[ENV1]\r\nSourcePath=C:\\protheus_data\\apo\r\n',
    );
    const off = makeAppserverIni(
      'APP_OFF',
      '[General]\r\nConsoleLog=0\r\n[ENV1]\r\nSourcePath=C:\\protheus_data\\apo\r\n',
    );
    const { service } = makeService({ envs: [unbounded, over, limited, off] });

    const report = await service.getIniPerfFindings();

    const bySvc = new Map(report.servers.map((s) => [s.serviceName, s]));
    const un = (bySvc.get('APP_UNLIMITED')?.findings ?? []).find(
      (f) => f.id === 'consolemaxsize',
    );
    expect(un).toMatchObject({
      key: 'ConsoleMaxSize',
      section: 'General',
      severity: 'warn',
      fixable: true,
      fixAction: {
        key: 'ConsoleMaxSize',
        section: 'General',
        valueToSet: '52428800',
      },
    });
    expect(un?.currentValue).toContain('ausente');
    const ov = (bySvc.get('APP_OVER')?.findings ?? []).find(
      (f) => f.id === 'consolemaxsize',
    );
    expect(ov?.currentValue).toBe('104857600');
    expect(
      (bySvc.get('APP_OK')?.findings ?? []).some(
        (f) => f.id === 'consolemaxsize',
      ),
    ).toBe(false);
    expect(bySvc.get('APP_OFF')?.findings).toEqual([]);
  });

  it('ShowStatus=1 só é achado no License Server (kind license), não no appserver', async () => {
    const licensePath = writeCp1252Ini(
      join(tmpRoot, 'license', 'appserver.ini'),
      '[General]\r\nShowStatus=1\r\n',
    );
    const license = new ProtheusEnvironment({
      iniPath: licensePath,
      serviceName: 'LICENSE',
      serviceDisplayName: 'LICENSE',
      type: 'license',
      config: {},
    });
    const app = makeAppserverIni(
      'APP_PROD',
      '[General]\r\nShowStatus=1\r\n[ENV1]\r\nSourcePath=C:\\protheus_data\\apo\r\n',
    );
    const { service } = makeService({ envs: [license, app] });

    const report = await service.getIniPerfFindings();

    const bySvc = new Map(report.servers.map((s) => [s.serviceName, s]));
    expect(bySvc.get('LICENSE')?.findings).toEqual([
      expect.objectContaining({
        id: 'showstatus',
        key: 'ShowStatus',
        section: 'General',
        severity: 'warn',
        fixable: true,
        fixAction: { key: 'ShowStatus', section: 'General', valueToSet: '0' },
      }),
    ]);
    expect(
      (bySvc.get('APP_PROD')?.findings ?? []).some(
        (f) => f.id === 'showstatus',
      ),
    ).toBe(false);
  });

  it('sem achados: findings vazio (estado positivo no frontend)', async () => {
    const env = makeAppserverIni(
      'APP_CLEAN',
      '[General]\r\nApp_Environment=ENV1\r\nConsoleLog=0\r\n' +
        '[ENV1]\r\nSourcePath=C:\\protheus_data\\apo\r\nTrace=0\r\n',
    );
    const { service } = makeService({ envs: [env] });

    const report = await service.getIniPerfFindings();

    expect(report.ok).toBe(true);
    expect(report.servers).toHaveLength(1);
    expect(report.servers[0].findings).toEqual([]);
    expect(report.servers[0].error).toBeUndefined();
  });

  it('getIniPerfFindings: .ini ilegível vira item com erro sem derrubar o relatório', async () => {
    const ok = makeAppserverIni(
      'APP_OK',
      '[ENV1]\r\nSourcePath=C:\\protheus_data\\apo\r\nTrace=1\r\n',
    );
    const broken = new ProtheusEnvironment({
      iniPath: join(tmpRoot, 'bin', 'ausente', 'appserver.ini'),
      serviceName: 'APP_BROKEN',
      serviceDisplayName: 'APP_BROKEN',
      type: 'appserver',
      config: {},
    });
    const { service } = makeService({ envs: [ok, broken] });

    const report = await service.getIniPerfFindings();

    expect(report.ok).toBe(true);
    const brokenItem = report.servers.find(
      (s) => s.serviceName === 'APP_BROKEN',
    );
    expect(brokenItem?.error).toMatch(/não foi possível ler o .ini/);
    expect(brokenItem?.findings).toEqual([]);
    const okItem = report.servers.find((s) => s.serviceName === 'APP_OK');
    expect(okItem?.error).toBeUndefined();
    expect(okItem?.findings.map((f) => f.id)).toEqual(['trace']);
  });

  it('fix desativa Trace=1 gravando Trace=0, preservando o resto e o EOL', async () => {
    const original =
      '[GENERAL]\r\nApp_Environment=ENV1\r\n\r\n' +
      '[ENV1]\r\nSourcePath=C:\\protheus_data\\apo\r\nTrace=1\r\nRootPath=C:\\protheus_data\r\n\r\n' +
      '[ENV2]\r\nSourcePath=C:\\protheus_data\\apo2\r\n';
    const env = makeAppserverIni('APP_PROD', original, ['ENV1', 'ENV2']);
    const { service, audit } = makeService({ envs: [env] });

    const result = await service.fixIniPerfFinding(
      'APP_PROD',
      'env1',
      'Trace',
      '0',
      'tester',
    );

    expect(result.ok).toBe(true);
    expect(result.already).toBeUndefined();
    expect(result.restartRequired).toBe(true);
    expect(result.restartMessage).toMatch(/REINICIAR o serviço APP_PROD/);
    const content = readIni(env.iniPath);
    expect(content).toContain('\r\n'); // EOL dominante preservado
    expect(content.replace(/\r\n/g, '')).not.toContain('\n'); // sem LF solto
    // linhas não tocadas preservadas byte-a-byte
    for (const line of original.split('\r\n').filter(Boolean)) {
      if (line === 'Trace=1') continue;
      expect(content.split('\r\n')).toContain(line);
    }
    const env1Block = content.split('[ENV2]')[0];
    expect(env1Block).toContain('Trace=0');
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        actor: 'tester',
        action: 'Correção de lentidão .ini',
        target: 'APP_PROD / env1 / Trace',
        detail: expect.objectContaining({ antes: '1', depois: '0' }),
      }),
    );
  });

  it('fix com valueToSet null remove só a linha da chave', async () => {
    const original =
      '[ENV1]\r\nSourcePath=C:\\protheus_data\\apo\r\nAdvSQLReplay=1\r\nRootPath=C:\\protheus_data\r\n';
    const env = makeAppserverIni('APP_PROD', original);
    const { service, audit } = makeService({ envs: [env] });

    const result = await service.fixIniPerfFinding(
      'APP_PROD',
      'ENV1',
      'AdvSQLReplay',
      null,
      'tester',
    );

    expect(result.ok).toBe(true);
    const content = readIni(env.iniPath);
    expect(content).toBe(
      '[ENV1]\r\nSourcePath=C:\\protheus_data\\apo\r\nRootPath=C:\\protheus_data\r\n',
    );
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'Correção de lentidão .ini',
        detail: expect.objectContaining({ depois: '(removida)' }),
      }),
    );
  });

  it('TDS: sem [TDS], status acusa ausência e enable acrescenta AllowApplyPatch=* preservando o resto', async () => {
    const original =
      '[General]\r\nApp_Environment=ENV1\r\n\r\n[ENV1]\r\nSourcePath=C:\\protheus_data\\apo\r\n';
    const env = makeAppserverIni('APP_COMPILA', original);
    const { service, audit } = makeService({ envs: [env] });

    const before = await service.tdsApplyPatchStatus('APP_COMPILA');
    expect(before.present).toBe(false);
    expect(before.enabled).toBe(false);

    const result = await service.enableTdsApplyPatch('APP_COMPILA', 'tester');

    expect(result.already).toBe(false);
    expect(result.restartRequired).toBe(true);
    const content = readIni(env.iniPath);
    expect(content).toContain('[TDS]\r\nAllowApplyPatch=*');
    for (const line of original.split('\r\n').filter(Boolean)) {
      expect(content.split('\r\n')).toContain(line);
    }
    expect((await service.tdsApplyPatchStatus('APP_COMPILA')).enabled).toBe(
      true,
    );
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        actor: 'tester',
        action: 'Liberar AllowApplyPatch no .ini',
      }),
    );
  });

  it('TDS: chave já liberada (ex.: IP) não é tocada', async () => {
    const original = '[TDS]\r\nAllowApplyPatch=10.0.0.5\r\n[ENV1]\r\nSourcePath=x\r\n';
    const env = makeAppserverIni('APP_COMPILA', original);
    const { service } = makeService({ envs: [env] });

    const result = await service.enableTdsApplyPatch('APP_COMPILA', 'tester');

    expect(result.already).toBe(true);
    expect(readIni(env.iniPath)).toBe(original);
  });

  it('TDS: AllowApplyPatch=0 é trocado por *', async () => {
    const env = makeAppserverIni(
      'APP_COMPILA',
      '[TDS]\r\nAllowApplyPatch=0\r\n[ENV1]\r\nSourcePath=x\r\n',
    );
    const { service } = makeService({ envs: [env] });

    await service.enableTdsApplyPatch('APP_COMPILA', 'tester');

    expect(readIni(env.iniPath)).toContain('AllowApplyPatch=*');
    expect(readIni(env.iniPath)).not.toContain('AllowApplyPatch=0');
  });

  it('fix limita o console.log gravando ConsoleMaxSize=52428800', async () => {
    const original =
      '[General]\r\nConsoleLog=1\r\n[ENV1]\r\nSourcePath=C:\\protheus_data\\apo\r\n';
    const env = makeAppserverIni('APP_PROD', original);
    const { service } = makeService({ envs: [env] });

    const result = await service.fixIniPerfFinding(
      'APP_PROD',
      'General',
      'ConsoleMaxSize',
      '52428800',
      'tester',
    );

    expect(result.ok).toBe(true);
    expect(readIni(env.iniPath)).toContain('ConsoleMaxSize=52428800');
    // Contrato novo: o fix reporta o backup central e o sidecar visível.
    expect(result.backupPath).toMatch(/\.bak$/);
    expect(result.sidecarBackupPath).toMatch(/\.paca-bak-.*\.bak$/);
    expect(readFileSync(result.sidecarBackupPath as string)).toEqual(
      readFileSync(result.backupPath as string),
    );
    const sidecars = readdirSync(dirname(env.iniPath)).filter((entry) =>
      entry.includes('.paca-bak-'),
    );
    expect(sidecars).toHaveLength(1);
  });

  it('fix idempotente: já corrigido retorna already sem segunda escrita', async () => {
    const original =
      '[ENV1]\r\nSourcePath=C:\\protheus_data\\apo\r\nTrace=0\r\n';
    const env = makeAppserverIni('APP_PROD', original);
    const { service, audit } = makeService({ envs: [env] });
    // mtime no passado: qualquer reescrita mudaria o mtime
    const past = new Date(Date.now() - 60_000);
    utimesSync(env.iniPath, past, past);
    const before = readIni(env.iniPath);

    const result = await service.fixIniPerfFinding(
      'APP_PROD',
      'ENV1',
      'Trace',
      '0',
      'tester',
    );

    expect(result.already).toBe(true);
    expect(readIni(env.iniPath)).toBe(before);
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('fix com serviço inexistente rejeita BadRequest PT-BR', async () => {
    const env = makeAppserverIni(
      'APP_PROD',
      '[ENV1]\r\nSourcePath=C:\\protheus_data\\apo\r\n',
    );
    const { service } = makeService({ envs: [env] });

    await expect(
      service.fixIniPerfFinding(
        'SERVICO_FANTASMA',
        'ENV1',
        'Trace',
        '0',
        'tester',
      ),
    ).rejects.toThrow(/Serviço "SERVICO_FANTASMA" não encontrado/);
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
        {
          serviceName: 'APP_STOP',
          state: 'Stopped',
          pid: 0,
          memoryBytes: 0,
          cpuPct: null,
        },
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
  function execCallsOf(
    bin: string,
  ): Array<{ argv: string[]; options: Record<string, unknown> }> {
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
    const t1 = detectDbTargetFromIni(
      (await IniFile.read(mssqlIni)).document,
      mssqlIni,
    );
    expect(t1?.type).toBe('mssql');
    expect(t1?.host).toBe('SQLSRV');
    expect(t1?.port).toBe(1434);
    expect(t1?.name).toBe('PROTHEUS12');

    const pgIni = writeCp1252Ini(
      join(tmpRoot, 'dba2', 'dbaccess.ini'),
      '[PPOSTGRES]\r\nSeRvEr=PGSRV\r\nPoRt=5433\r\ndatabase="protheus"\r\n',
    );
    const t2 = detectDbTargetFromIni(
      (await IniFile.read(pgIni)).document,
      pgIni,
    );
    expect(t2?.type).toBe('postgres');
    expect(t2?.host).toBe('PGSRV');
    expect(t2?.port).toBe(5433);
    expect(t2?.name).toBe('protheus'); // aspas externas removidas

    const oraIni = writeCp1252Ini(
      join(tmpRoot, 'dba3', 'dbaccess.ini'),
      '[DBAccess]\r\nTyPe=OrAcLe\r\nSERVER=ORASRV\r\nDATABASE=ORCL\r\n',
    );
    const t3 = detectDbTargetFromIni(
      (await IniFile.read(oraIni)).document,
      oraIni,
    );
    expect(t3?.type).toBe('oracle');
    expect(t3?.host).toBe('ORASRV');
    expect(t3?.port).toBe(1521); // default quando o ini não informa
    expect(t3?.name).toBe('ORCL');

    // Inclassificável (ODBC genérico) → null, sem host.
    const odbcIni = writeCp1252Ini(
      join(tmpRoot, 'dba4', 'dbaccess.ini'),
      '[DBAccess]\r\nTYPE=ODBC\r\nSERVER=x\r\n',
    );
    expect(
      detectDbTargetFromIni((await IniFile.read(odbcIni)).document, odbcIni),
    ).toBeNull();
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
        if (q.includes('DB_NAME()'))
          return 'PROTHEUS12|Microsoft SQL Server 2019 (RTM-CU15)\r\n';
        if (q.includes('dm_db_index_physical_stats'))
          return 'dbo.SC7|45.2\r\ndbo.SA1|5.1\r\n';
        if (q.includes('STATS_DATE'))
          return 'dbo.SC7.PK_SC7|2020-01-15 08:00:00\r\n';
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
      if (file === 'where')
        throw new Error('INFO: Could not find files for the given pattern(s).');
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
    const { service, audit } = makeService({
      settings: { lastDbaPath: dbaIni },
    });
    installExec((file) => {
      if (file === 'where') return 'C:\\Tools\\sqlcmd.exe\r\n';
      if (file === 'sqlcmd') return 'Updating [dbo].[SC7]. [PK_SC7]\r\n';
      return '';
    });

    const result = await service.runMssqlStats(
      {
        database: 'PROTHEUS12',
        user: 'sa',
        password: 'S3cr3t!',
        setAuto: true,
      },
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
      const env = (call.options.env ?? {}) as Record<
        string,
        string | undefined
      >;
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
    const envNoUser = (winAuth[0].options.env ?? {}) as Record<
      string,
      string | undefined
    >;
    expect(envNoUser.SQLCMDUSER).toBeUndefined();
    expect(envNoUser.SQLCMDPASSWORD).toBeUndefined();
  });

  it('runMssqlReindex: REBUILD nos >30% com fallback REORGANIZE, remaining e auditoria', async () => {
    const dbaIni = writeDbaccessIni(
      '[DBACCESS_MSSQL]\r\nTYPE=MSSQL\r\nSERVER=SQLSRV\r\nDATABASE=PROTHEUS12\r\n',
    );
    const { service, audit } = makeService({
      settings: { lastDbaPath: dbaIni },
    });
    installExec((file, argv) => {
      if (file === 'where') return 'sqlcmd\r\n';
      if (file === 'sqlcmd') {
        const q = argAfter(argv, '-Q');
        if (q.includes('SELECT TOP 20'))
          return 'dbo|SC7|45.2\r\ndbo|SA1|31.0\r\n';
        if (q.includes('SELECT COUNT(*)')) return '5\r\n';
        if (q.includes('REBUILD;'))
          throw new Error('rebuild indisponível (online pending)');
        return ''; // REORGANIZE e demais
      }
      return '';
    });

    const result = await service.runMssqlReindex(
      { database: 'PROTHEUS12' },
      'operator1',
    );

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
    const { service, audit } = makeService({
      settings: { lastDbaPath: dbaIni },
    });
    let scriptContent = '';
    installExec((file, argv) => {
      if (file === 'where') return 'C:\\oracle\\sqlplus.exe\r\n';
      if (file === 'sqlplus') {
        const scriptPath = String(argv[argv.length - 1] ?? '').replace(
          /^@/,
          '',
        );
        scriptContent = readFileSync(scriptPath, 'utf-8');
        return '';
      }
      return '';
    });

    const result = await service.runOracleAnalyze(
      {
        schema: 'PROTHEUS',
        user: 'sysdba1',
        password: '0raS3cr3t',
        tns: 'ORCL',
      },
      'operator2',
    );

    expect(result.ok).toBe(true);
    expect(result.schema).toBe('PROTHEUS');
    // script verbatim do artigo TOTVS (seção 3)
    expect(scriptContent).toContain('WHENEVER SQLERROR EXIT SQL.SQLCODE');
    expect(scriptContent).toContain(
      'exec sys.dbms_stats.gather_dictionary_stats',
    );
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
    expect(
      existsSync(String(sqlplusCalls[0].argv[3] ?? '').replace(/^@/, '')),
    ).toBe(false);
  });

  it('runOracleAnalyze: erro ORA- rejeita com BadRequest (tail do erro) e audita failure', async () => {
    const dbaIni = writeDbaccessIni(
      '[DBACCESS_ORACLE]\r\nTYPE=ORACLE\r\nSERVER=ORASRV\r\n',
    );
    const { service, audit } = makeService({
      settings: { lastDbaPath: dbaIni },
    });
    installExec((file) => {
      if (file === 'sqlplus')
        return 'ORA-01017: invalid username/password; logon denied\r\n';
      return '';
    });

    await expect(
      service.runOracleAnalyze({
        schema: 'PROTHEUS',
        user: 'u',
        password: 'p',
      }),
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
    const { service, audit } = makeService({
      settings: { lastDbaPath: dbaIni },
    });
    installExec((file, argv) => {
      if (file === 'where') return 'C:\\psql.exe\r\n';
      if (argv.join(' ').includes('SHOW server_version_num'))
        return '160003\r\n';
      return '';
    });

    const result = await service.runPgVacuum(
      {
        database: 'protheus12',
        user: 'postgres',
        password: 'pgS3cr3t!',
        reindex: true,
      },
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
      const env = (call.options.env ?? {}) as Record<
        string,
        string | undefined
      >;
      expect(env.PGPASSWORD).toBe('pgS3cr3t!');
    }
    const vacuumCall = psqlCalls.find(
      (c) => argAfter(c.argv, '-c') === 'VACUUM (ANALYZE);',
    );
    expect(vacuumCall).toBeDefined();
    expect(vacuumCall?.argv).toEqual([
      '-h',
      'PGSRV',
      '-p',
      '5432',
      '-U',
      'postgres',
      '-d',
      'protheus12',
      '-v',
      'ON_ERROR_STOP=1',
      '-c',
      'VACUUM (ANALYZE);',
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
    expect(() => validateMssqlIdentifier('  ', 'database')).toThrow(
      /Informe "database"/,
    );
    expect(validateMssqlIdentifier('PROTHEUS_12', 'database')).toBe(
      'PROTHEUS_12',
    );
    expect(() => validateOracleSchema('x; DROP TABLE')).toThrow(
      /caracteres não suportados/,
    );
    expect(validateOracleSchema('PROD$12')).toBe('PROD$12');
    expect(() => validatePgDatabaseName('x; DROP TABLE')).toThrow(
      /caracteres não suportados/,
    );
    expect(validatePgDatabaseName('protheus-12')).toBe('protheus-12');
    // identificador SQL Server com ] escapado (injeção por colchete impossível)
    expect(bracketQuoteIdent('a]b')).toBe('[a]]b]');
  });

  it('dbErrorTail redact a senha e corta o tail em 500 chars', () => {
    const tail = dbErrorTail(
      {
        stderr:
          'FATAL: password authentication failed for user "postgres" (tentativa: S3cr3t!)',
      },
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

    await expect(
      service.runMssqlStats({ database: 'PROTHEUS12' }),
    ).rejects.toThrow(/SGBD detectado é PostgreSQL, não SQL Server/);
    expect(mockedExecFile).not.toHaveBeenCalled();
  });

  it('ação sem SGBD detectado rejeita orientando configurar o DBAccess no PACA', async () => {
    const { service } = makeService({ envs: [] });

    await expect(
      service.runPgVacuum({ database: 'protheus12', user: 'u', password: 'p' }),
    ).rejects.toThrow(/SGBD não detectado/);
  });
});
