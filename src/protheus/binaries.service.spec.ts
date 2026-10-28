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
import { BinariesService, isProtectedBinaryFile } from './binaries.service';
import { PatchService } from './patch.service';
import type { ProtheusDiscoveryService } from './discovery.service';
import type { ScService } from './sc.service';
import type { RpoDeployService } from './rpo-deploy.service';
import type { LibUpdateRepository, SettingsRepository } from '../persistence';

describe('isProtectedBinaryFile (proteção do cliente)', () => {
  it('protege .ini de configuração por papel, em qualquer subpasta', () => {
    expect(isProtectedBinaryFile('appserver', 'appserver.ini')).toBe(true);
    expect(isProtectedBinaryFile('appserver', 'TOTVSAPPSERVER.INI')).toBe(true);
    expect(isProtectedBinaryFile('dbaccess', 'sub\\dbaccess.ini')).toBe(true);
    expect(isProtectedBinaryFile('appserver', 'dbaccess.ini')).toBe(false);
  });

  it('protege certificados .pem/.crt para ambos os papéis', () => {
    expect(isProtectedBinaryFile('appserver', 'cert.pem')).toBe(true);
    expect(isProtectedBinaryFile('dbaccess', 'sub\\outro.CRT')).toBe(true);
    expect(isProtectedBinaryFile('appserver', 'appserver.exe')).toBe(false);
  });
});

describe('PatchService com proteção de binários', () => {
  let base: string;
  let patch: PatchService;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'paca-bin-protect-'));
    patch = new PatchService();
    patch.backupBaseDir = join(base, 'backups');
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  const protectedSkip = (rel: string) =>
    isProtectedBinaryFile('appserver', rel);

  it('apply com skip não copia appserver.ini nem .pem/.crt do pacote', async () => {
    const pkg = join(base, 'pkg');
    const target = join(base, 'target');
    mkdirSync(pkg, { recursive: true });
    mkdirSync(target, { recursive: true });
    writeFileSync(join(pkg, 'appserver.exe'), 'novo-exe');
    writeFileSync(join(pkg, 'appserver.ini'), 'ini-do-pacote');
    writeFileSync(join(pkg, 'cert.pem'), 'cert-do-pacote');
    writeFileSync(join(target, 'appserver.ini'), 'ini-do-cliente');
    writeFileSync(join(target, 'cert.pem'), 'cert-do-cliente');

    const result = await patch.apply(pkg, target, 'binary', {
      skip: protectedSkip,
    });

    expect(result.ok).toBe(true);
    expect(result.copied).toEqual(['appserver.exe']);
    // Arquivos do cliente permanecem intocados.
    expect(existsSync(join(target, 'appserver.ini'))).toBe(true);
    expect(existsSync(join(target, 'cert.pem'))).toBe(true);
  });

  it('restore com skip não remove nem sobrescreve arquivos protegidos', async () => {
    const pkg = join(base, 'pkg');
    const target = join(base, 'target');
    mkdirSync(pkg, { recursive: true });
    mkdirSync(target, { recursive: true });
    // Aplicação antiga SEM proteção: ini entrou no backup e no destino.
    writeFileSync(join(pkg, 'appserver.exe'), 'exe-velho');
    writeFileSync(join(pkg, 'appserver.ini'), 'ini-velho');
    const applied = await patch.apply(pkg, target);
    expect(applied.ok).toBe(true);

    // Cliente reconfigurou o ini depois (nova fonte da verdade).
    writeFileSync(join(target, 'appserver.ini'), 'ini-atual-do-cliente');

    const restored = await patch.restore(applied.backupPath as string, target, {
      skip: protectedSkip,
    });

    expect(restored.ok).toBe(true);
    expect(restored.restored).not.toContain('appserver.ini');
    const ini = readFileSync(join(target, 'appserver.ini'), 'utf-8');
    expect(ini).toBe('ini-atual-do-cliente');
  });

  it('mantém apenas os 3 backups mais recentes do alvo (keepBackups)', async () => {
    const pkg = join(base, 'pkg');
    const target = join(base, 'target');
    mkdirSync(pkg, { recursive: true });
    mkdirSync(target, { recursive: true });
    writeFileSync(join(pkg, 'appserver.exe'), 'exe');

    for (let i = 0; i < 5; i++) {
      writeFileSync(join(pkg, 'appserver.exe'), 'exe-v' + i);
      const r = await patch.apply(pkg, target, 'binary', { keepBackups: 3 });
      expect(r.ok).toBe(true);
      // pruneBackups é async fire-and-forget — deixa completar.
      await new Promise((res) => setTimeout(res, 150));
    }

    const remaining = await patch.listBackups();
    const mine = remaining.filter((b) => b.targetPath === target);
    expect(mine.length).toBeLessThanOrEqual(3);
  });
});

describe('BinariesService (unidade, sem IO)', () => {
  function makeService(overrides: Partial<Record<string, unknown>> = {}) {
    const deps = {
      discovery: {
        discoverFolder: () => Promise.resolve([]),
        discoverSpecial: () => Promise.resolve(null),
      } as unknown as ProtheusDiscoveryService,
      settings: {
        get: () => null,
        dbaPaths: () => [],
      } as unknown as SettingsRepository,
      patch: new PatchService(),
      sc: {
        query: () => Promise.resolve({ found: false, state: 'UNKNOWN' }),
        start: () => Promise.resolve({}),
        stop: () => Promise.resolve({}),
      } as unknown as ScService,
      rpo: {
        isAnyBusy: () => false,
        deploy: () => Promise.resolve({ ok: true }),
      } as unknown as RpoDeployService,
      libUpdates: {
        get: () => null,
        record: () => undefined,
      } as unknown as LibUpdateRepository,
      ...overrides,
    };
    return new BinariesService(
      deps.discovery,
      deps.settings,
      deps.patch,
      deps.sc,
      deps.rpo,
      deps.libUpdates,
    );
  }

  it('não deixa caminho de ZIP fora da área de uploads', async () => {
    const svc = makeService();
    await expect(
      svc.update('appserver', 'C:\\windows\\evil.zip'),
    ).rejects.toThrow();
  });
});
