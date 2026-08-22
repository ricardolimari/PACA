import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ProtheusDiscoveryService } from './discovery.service';
import { ScService } from './sc.service';

const fakeSc = {
  query: () => Promise.resolve({ state: 'STOPPED' as const, found: true }),
} as unknown as ScService;

describe('ProtheusDiscoveryService.discoverSpecial', () => {
  let base: string;
  let service: ProtheusDiscoveryService;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'paca-discover-test-'));
    service = new ProtheusDiscoveryService(fakeSc);
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it('reconhece DBAccess com dbaccess.ini na raiz', async () => {
    writeFileSync(
      join(base, 'dbaccess.ini'),
      '[Service]\nName = dbaccess8\nDisplayName = DBAccess Teste\n',
    );

    const env = await service.discoverSpecial('dbaccess', base);

    expect(env).not.toBeNull();
    expect(env?.type).toBe('dbaccess');
    expect(env?.serviceName).toBe('dbaccess8');
    expect(env?.iniPath).toBe(join(base, 'dbaccess.ini'));
  });

  it('reconhece License com BIN\\appserver.ini', async () => {
    mkdirSync(join(base, 'BIN'), { recursive: true });
    writeFileSync(
      join(base, 'BIN', 'appserver.ini'),
      '[Service]\nName = licenseapp\n[License]\nPort = 5555\n',
    );

    const env = await service.discoverSpecial('license', base);

    expect(env).not.toBeNull();
    expect(env?.type).toBe('license');
    expect(env?.serviceName).toBe('licenseapp');
    expect(env?.binPath).toBe(join(base, 'BIN'));
  });

  it('reconhece TSS com BIN\\appserver.ini', async () => {
    mkdirSync(join(base, 'BIN'), { recursive: true });
    writeFileSync(
      join(base, 'BIN', 'appserver.ini'),
      '[Service]\nName = tss\n[TSS]\nPort = 8100\n',
    );

    const env = await service.discoverSpecial('tss', base);

    expect(env).not.toBeNull();
    expect(env?.type).toBe('tss');
    expect(env?.serviceName).toBe('tss');
  });

  it('reconhece TSS mesmo com nível extra (BIN\\APPSERVER\\appserver.ini)', async () => {
    mkdirSync(join(base, 'BIN', 'APPSERVER'), { recursive: true });
    writeFileSync(
      join(base, 'BIN', 'APPSERVER', 'appserver.ini'),
      '[Service]\nName = tss\n[TSS]\nPort = 8100\n',
    );

    const env = await service.discoverSpecial('tss', base);

    expect(env).not.toBeNull();
    expect(env?.type).toBe('tss');
    expect(env?.serviceName).toBe('tss');
    expect(env?.iniPath).toBe(join(base, 'BIN', 'APPSERVER', 'appserver.ini'));
  });

  it('usa o nome padrão do componente quando não há [Service] Name', async () => {
    writeFileSync(join(base, 'dbaccess.ini'), '[DBAccess]\nPort = 8600\n');

    const env = await service.discoverSpecial('dbaccess', base);

    expect(env).not.toBeNull();
    expect(env?.serviceName).toBe('dbaccess');
  });

  it('retorna null quando o componente não está na pasta', async () => {
    const env = await service.discoverSpecial('dbaccess', base);
    expect(env).toBeNull();
  });

  it('não colapsa AppServers sem [Service] Name', async () => {
    const serviceNoNames = {
      query: () => Promise.resolve({ state: 'UNKNOWN' as const, found: false }),
      resolveServiceByPath: () => Promise.resolve(null),
    } as unknown as ScService;
    const svc = new ProtheusDiscoveryService(serviceNoNames);

    mkdirSync(join(base, 'bin', 'appserver-1'), { recursive: true });
    mkdirSync(join(base, 'bin', 'appserver-2'), { recursive: true });
    writeFileSync(
      join(base, 'bin', 'appserver-1', 'appserver.ini'),
      '[MAIN]\nPort = 8000\n',
    );
    writeFileSync(
      join(base, 'bin', 'appserver-2', 'appserver.ini'),
      '[MAIN]\nPort = 8001\n',
    );

    const envs = await svc.discoverFolder(base);

    const appservers = envs.filter((env) => env.type === 'appserver');
    expect(appservers.length).toBe(2);
    expect(appservers[0].serviceName).not.toBe(appservers[1].serviceName);
  });

  it('deduplica pelo serviço real quando o nome do INI não existe no Windows', async () => {
    const serviceWithFallback = {
      query: (name: string) =>
        name === 'appserver-1' || name === 'appserver-2'
          ? Promise.resolve({ state: 'STOPPED' as const, found: false })
          : Promise.resolve({ state: 'STOPPED' as const, found: true }),
      resolveServiceByPath: (folderPath: string) =>
        Promise.resolve(
          folderPath.endsWith('appserver-1')
            ? 'real-appserver-1'
            : 'real-appserver-2',
        ),
    } as unknown as ScService;
    const svc = new ProtheusDiscoveryService(serviceWithFallback);

    mkdirSync(join(base, 'bin', 'appserver-1'), { recursive: true });
    mkdirSync(join(base, 'bin', 'appserver-2'), { recursive: true });
    writeFileSync(
      join(base, 'bin', 'appserver-1', 'appserver.ini'),
      '[Service]\nName = appserver-1\n[MAIN]\nPort = 8000\n',
    );
    writeFileSync(
      join(base, 'bin', 'appserver-2', 'appserver.ini'),
      '[Service]\nName = appserver-2\n[MAIN]\nPort = 8001\n',
    );

    const envs = await svc.discoverFolder(base);

    const appservers = envs.filter((env) => env.type === 'appserver');
    expect(appservers.length).toBe(2);
    expect(appservers.map((env) => env.serviceName).sort()).toEqual([
      'real-appserver-1',
      'real-appserver-2',
    ]);
  });
});
