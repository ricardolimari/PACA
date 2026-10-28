import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BinaryUpdateService,
  checkPrinterPair,
  compareProductVersions,
  findWebappToken,
} from './binary-update.service';
import { ProtheusDiscoveryService } from './discovery.service';
import { ProtheusEnvironment } from './protheus-environment';
import { PatchService } from './patch.service';
import type { SettingsRepository } from '../persistence';

jest.mock('node:child_process', () => ({
  execFile: jest.fn(),
}));

import { execFile } from 'node:child_process';

const mockedExecFile = execFile as jest.MockedFunction<typeof execFile>;

function makeEnv(
  binDir: string,
  serviceName: string,
  type: 'appserver' | 'dbaccess' = 'appserver',
) {
  return new ProtheusEnvironment({
    iniPath: join(binDir, 'appserver.ini'),
    serviceName,
    serviceDisplayName: serviceName,
    type,
    config: {},
  });
}

function makeService(envs: ReturnType<typeof makeEnv>[]) {
  const discovery = {
    discoverFolder: jest.fn(async () => envs),
    discoverSpecial: jest.fn(async () => null),
  } as unknown as ProtheusDiscoveryService;
  const store = new Map<string, string>([['lastBinPath', 'C:\\TOTVS\\bin']]);
  const settings = {
    get: (key: string) => store.get(key) ?? null,
    dbaPaths: () => {
      const legacy = String(store.get('lastDbaPath') ?? '').trim();
      return legacy ? [legacy] : [];
    },
    tssPaths: () => {
      const legacy = String(store.get('lastTssPath') ?? '').trim();
      return legacy ? [legacy] : [];
    },
  } as unknown as SettingsRepository;
  return new BinaryUpdateService(discovery, settings, new PatchService());
}

/** powershell responde ProductVersion por arquivo (basename -> versão). */
let psStdoutFor: (argv: string[]) => string = () => '';
function mockVersions() {
  mockedExecFile.mockImplementation((...args: unknown[]) => {
    const argv = Array.isArray(args[1]) ? (args[1] as string[]) : [];
    const callback = args[args.length - 1] as (
      err: Error | null,
      result?: { stdout: string; stderr: string },
    ) => void;
    callback(null, { stdout: psStdoutFor(argv), stderr: '' });
    return {} as never;
  });
}

describe('binary-update (puro)', () => {
  it('compareProductVersions ordena 20.3.2.x < 20.3.3', () => {
    expect(compareProductVersions('20.3.2.x', '20.3.3')).toBe(-1);
    expect(compareProductVersions('20.3.3', '20.3.3')).toBe(0);
    expect(compareProductVersions('20.4', '20.3.9')).toBe(1);
    expect(compareProductVersions('', '20.3')).toBe(-1);
  });

  it('findWebappToken pega o maior token webapp-X.Y.Z', () => {
    expect(
      findWebappToken(['css/webapp-10.1.4.min.css', 'x/webapp-10.2.0.min.js']),
    ).toBe('10.2.0');
    expect(findWebappToken(['nada-aqui.txt'])).toBeNull();
  });

  it('checkPrinterPair exige par correto no destino', () => {
    const root = mkdtempSync(join(tmpdir(), 'paca-binpair-'));
    try {
      const withPair = join(root, 'compair');
      mkdirSync(withPair, { recursive: true });
      writeFileSync(join(withPair, 'appserver.exe'), 'A');
      expect(checkPrinterPair('printer.exe', withPair)).toBeNull();
      const withoutPair = join(root, 'sempar');
      mkdirSync(withoutPair, { recursive: true });
      expect(checkPrinterPair('printer.exe', withoutPair)).toMatch(
        /appserver\.exe/,
      );
      expect(checkPrinterPair(null, withoutPair)).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('BinaryUpdateService.getVersions', () => {
  let base: string;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'paca-binupd-'));
    mockedExecFile.mockReset();
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  function writeBin(dir: string, name: string, content: string): string {
    mkdirSync(dir, { recursive: true });
    const full = join(dir, name);
    writeFileSync(full, content);
    return full;
  }

  it('desatualizado quando o hash difere; atualizado quando igual', async () => {
    const installed = join(base, 'bin');
    const reference = join(base, 'ref');
    writeBin(installed, 'appserver.exe', 'VELHO');
    writeBin(reference, 'appserver.exe', 'NOVO');
    mockVersions();
    psStdoutFor = () => `${join(installed, 'appserver.exe')}|20.3.2.x\r\n`;
    const service = makeService([makeEnv(installed, 'appserver')]);

    let report = await service.getVersions(reference);
    let target = report.targets.find((t) => t.role === 'appserver');
    expect(target?.status).toBe('desatualizado');
    expect(target?.installedVersion).toBe('20.3.2.x');
    expect(target?.services).toEqual(['appserver']);

    writeBin(reference, 'appserver.exe', 'VELHO');
    report = await service.getVersions(reference);
    target = report.targets.find((t) => t.role === 'appserver');
    expect(target?.status).toBe('atualizado');
  });

  it('sem-referencia sem pasta; nao-encontrado sem o exe', async () => {
    const installed = join(base, 'bin2');
    writeBin(installed, 'appserver.exe', 'X');
    mockVersions();
    psStdoutFor = () => '';
    const service = makeService([makeEnv(installed, 'svc2')]);

    let report = await service.getVersions(undefined);
    expect(report.targets.find((t) => t.role === 'appserver')?.status).toBe(
      'sem-referencia',
    );

    const empty = join(base, 'vazio');
    mkdirSync(empty, { recursive: true });
    const service2 = makeService([makeEnv(empty, 'svc3')]);
    report = await service2.getVersions(undefined);
    expect(report.targets.find((t) => t.role === 'appserver')?.status).toBe(
      'nao-encontrado',
    );
  });

  it('printer sem par no destino é bloqueado no apply-role', async () => {
    const reference = join(base, 'refp');
    const target = join(base, 'alvo');
    writeBin(reference, 'printer.exe', 'P');
    mkdirSync(target, { recursive: true });
    const service = makeService([]);

    await expect(service.applyRole(reference, target)).rejects.toThrow(
      /totvsprinter\.exe|appserver\.exe/,
    );
  });

  it('webapp compara token de versão', async () => {
    const installed = join(base, 'binw');
    const reference = join(base, 'refw');
    writeBin(installed, 'appserver.exe', 'X');
    writeBin(
      join(installed, 'webapp', 'resources', 'css'),
      'webapp-10.1.4.min.css',
      'css',
    );
    writeBin(
      join(reference, 'webapp', 'resources', 'css'),
      'webapp-10.2.0.min.css',
      'css',
    );
    mockVersions();
    psStdoutFor = () => '';
    const service = makeService([makeEnv(installed, 'appw')]);

    const report = await service.getVersions(reference);
    const webapp = report.targets.find((t) => t.role === 'webapp');
    expect(webapp?.installedVersion).toBe('10.1.4');
    expect(webapp?.referenceVersion).toBe('10.2.0');
    expect(webapp?.status).toBe('desatualizado');
  });
});
