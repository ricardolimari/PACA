import { mkdtempSync, rmSync, writeFileSync, utimesSync } from 'node:fs';
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as iconv from 'iconv-lite';
import { BadRequestException } from '@nestjs/common';
import { IniController } from './ini.controller';
import { IniEditService } from '../protheus/ini-edit.service';
import type { IniEditService as IniEditServiceType } from '../protheus/ini-edit.service';
import type { ProtheusDiscoveryService } from '../protheus/discovery.service';
import type { AuditLogService } from '../persistence';
import type { SettingsRepository } from '../persistence';
import { pacaConfig } from '../config/paca.config';

function makeController(
  iniEdit: Partial<IniEditServiceType>,
  discovery?: Partial<ProtheusDiscoveryService>,
) {
  return new IniController(
    iniEdit as IniEditServiceType,
    (discovery ?? {}) as ProtheusDiscoveryService,
  );
}

describe('IniController', () => {
  describe('restrição de pasta para quem não é admin', () => {
    const settings = {
      get: (k: string) => (k === 'lastBinPath' ? 'C:\\TOTVS\\bin' : null),
      binPath: () => 'C:\\TOTVS\\bin',
      licensePath: () => '',
      dbaPaths: () => [] as string[],
      tssPaths: () => [] as string[],
    } as unknown as SettingsRepository;
    const make = () =>
      new IniController(
        {
          readContent: () => Promise.resolve({ path: 'x', content: '' }),
        } as unknown as IniEditServiceType,
        {
          listIniFiles: () => Promise.resolve(['a.ini']),
        } as unknown as ProtheusDiscoveryService,
        settings,
      );
    const reqAs = (role: string) =>
      ({ user: { id: 1, username: 'u', role } }) as never;

    it('viewer/operador não leem .ini fora das pastas configuradas, mas leem dentro', async () => {
      const ctl = make();
      await expect(
        ctl.content('C:\\Windows\\win.ini', reqAs('viewer')),
      ).rejects.toThrow(/fora das pastas configuradas/);
      await expect(
        ctl.list('C:\\Users\\Ricardo', reqAs('operator')),
      ).rejects.toThrow(/fora das pastas configuradas/);
      await expect(
        ctl.content('C:\\TOTVS\\bin\\app\\appserver.ini', reqAs('viewer')),
      ).resolves.toMatchObject({ ok: true });
    });

    it('admin lê qualquer pasta', async () => {
      await expect(
        make().content('C:\\Windows\\win.ini', reqAs('admin')),
      ).resolves.toMatchObject({ ok: true });
    });
  });

  it('GET list exige path e devolve arquivos com contagem', async () => {
    const ctl = makeController(
      {},
      { listIniFiles: () => Promise.resolve(['C:\\bin\\a.ini']) },
    );
    await expect(ctl.list('')).rejects.toBeInstanceOf(BadRequestException);
    await expect(ctl.list(undefined)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    const res = await ctl.list('C:\\bin');
    expect(res).toEqual({
      ok: true,
      path: 'C:\\bin',
      count: 1,
      files: ['C:\\bin\\a.ini'],
    });
  });

  it('GET content exige path e repassa a leitura', async () => {
    const ctl = makeController({
      readContent: (p: string) =>
        Promise.resolve({ path: p, content: '[A]\n' }),
    });
    await expect(ctl.content('  ')).rejects.toBeInstanceOf(BadRequestException);
    const res = await ctl.content('C:\\x\\appserver.ini');
    expect(res).toEqual({
      ok: true,
      path: 'C:\\x\\appserver.ini',
      content: '[A]\n',
    });
  });

  it('PUT content/batch delegam ao serviço com o autor da requisição', async () => {
    const seen: Array<{ path: string; actor: string }> = [];
    const ctl = makeController({
      writeContent: (path: string, content: string, actor: string) => {
        seen.push({ path, actor });
        return Promise.resolve({
          ok: true as const,
          path,
          backupPath: 'b.bak',
        });
      },
      writeBatch: (files: unknown, actor: string) =>
        Promise.resolve({
          ok: true as const,
          count: (files as unknown[]).length,
          paths: [],
          backups: [],
        }),
    });
    const req = { user: { username: 'carla' } } as unknown as Parameters<
      typeof ctl.write
    >[1];
    await ctl.write({ path: 'C:\\x\\a.ini', content: '[A]\n' }, req);
    expect(seen).toEqual([{ path: 'C:\\x\\a.ini', actor: 'carla' }]);
    const batch = await ctl.batch(
      { files: [{ path: 'C:\\x\\a.ini', content: '[A]\n' }] },
      req,
    );
    expect(batch.count).toBe(1);
  });

  it('POST diff exige a e b e devolve as linhas', async () => {
    const ctl = makeController({
      diffInputs: () =>
        Promise.resolve([{ line: 1, type: 'same', a: 'x', b: 'x' }]),
    });
    await expect(ctl.diff({})).rejects.toBeInstanceOf(BadRequestException);
    const res = await ctl.diff({ a: 'x', b: 'x' });
    expect(res).toEqual({
      ok: true,
      count: 1,
      rows: [{ line: 1, type: 'same', a: 'x', b: 'x' }],
    });
  });
});

describe('IniController backups/restore (serviço real, FS temporário)', () => {
  let base: string;
  let dataDir: string;
  let oldDataDir: string;
  let recorded: Array<Record<string, unknown>>;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'paca-ini-ctl-'));
    dataDir = mkdtempSync(join(tmpdir(), 'paca-ini-ctl-data-'));
    oldDataDir = pacaConfig.dataDir;
    pacaConfig.dataDir = dataDir;
    recorded = [];
  });

  afterEach(() => {
    pacaConfig.dataDir = oldDataDir;
    rmSync(base, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  });

  function backupsDir(): string {
    const dir = join(dataDir, 'backups', 'ini');
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  function writeIni(full: string, content: string): void {
    writeFileSync(full, iconv.encode(content, 'cp1252'));
  }

  function readIni(full: string): string {
    return iconv.decode(readFileSync(full), 'cp1252');
  }

  function makeCtl(
    settingsAll: Record<string, string> = {},
    extraIniFiles: string[] = [],
  ): IniController {
    const audit = {
      record: (entry: Record<string, unknown>) => {
        recorded.push(entry);
      },
    } as unknown as AuditLogService;
    const discovery = {
      listIniFiles: () => Promise.resolve(extraIniFiles),
    } as unknown as ProtheusDiscoveryService;
    const settings = {
      all: () => settingsAll,
    } as unknown as SettingsRepository;
    const service = new IniEditService(audit, discovery, settings);
    return new IniController(service, discovery);
  }

  it('GET backups vazio devolve lista vazia', async () => {
    const ctl = makeCtl();
    await expect(ctl.backups()).resolves.toEqual({
      ok: true,
      count: 0,
      backups: [],
    });
  });

  it('GET backups cheio ordena por mtime desc com originalPath do índice', async () => {
    const ctl = makeCtl();
    const target = join(base, 'appserver.ini');
    writeIni(target, '[A]\nK=1\n');
    // Gera um backup via escrita real (registra no índice).
    await ctl.write({ path: target, content: '[A]\nK=2\n' }, {
      user: { username: 'ana' },
    } as never);
    // Segundo backup manual mais antigo.
    const dir = backupsDir();
    const oldBak = join(dir, 'appserver.ini-2020-01-01T10-00-00.bak');
    writeFileSync(oldBak, iconv.encode('[A]\nK=0\n', 'cp1252'));
    const past = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    utimesSync(oldBak, past, past);

    const res = await ctl.backups();
    expect(res.ok).toBe(true);
    expect(res.count).toBe(2);
    // Mais recente primeiro.
    expect(new Date(res.backups[0].mtime).getTime()).toBeGreaterThanOrEqual(
      new Date(res.backups[1].mtime).getTime(),
    );
    expect(res.backups[0].originalPath).toBe(target);
    expect(res.backups[1]).toMatchObject({
      file: 'appserver.ini-2020-01-01T10-00-00.bak',
      originalPath: null,
    });
    expect(typeof res.backups[0].size).toBe('number');
  });

  it('restore rejeita backupPath fora da pasta gerenciada', async () => {
    const ctl = makeCtl();
    await expect(
      ctl.restore({ backupPath: join(base, 'evil.bak') }),
    ).rejects.toThrow(/fora da pasta gerenciada/);
    await expect(ctl.restore({ backupPath: '' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    // Traversal explícito também é barrado.
    await expect(
      ctl.restore({
        backupPath: join(dataDir, 'backups', 'ini', '..', 'x.bak'),
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('restore ok com targetPath explícito cria novo backup e grava o conteúdo do backup', async () => {
    const ctl = makeCtl();
    const target = join(base, 'appserver.ini');
    writeIni(target, '[A]\nK=atual\n');
    const dir = backupsDir();
    const backup = join(dir, 'appserver.ini-2026-01-01T10-00-00.bak');
    writeIni(backup, '[A]\nK=antigo\n');

    const res = await ctl.restore({ backupPath: backup, targetPath: target }, {
      user: { username: 'bia' },
    } as never);
    expect(res).toMatchObject({
      ok: true,
      path: target,
      restoredFrom: backup,
    });
    // Conteúdo do backup aplicado; estado anterior preservado no novo backup.
    expect(readIni(target)).toBe('[A]\nK=antigo\n');
    expect(readIni(res.novoBackupPath)).toBe('[A]\nK=atual\n');
    // Sem resto de tmp ao lado do ini (só o sidecar visível da edição).
    expect(
      readdirSync(base).filter(
        (f) => f.includes('.paca-') && f.endsWith('.tmp'),
      ),
    ).toEqual([]);
    const sidecars = readdirSync(base).filter((f) => f.includes('.paca-bak-'));
    expect(sidecars).toHaveLength(1);
    expect(readIni(join(base, sidecars[0]))).toBe('[A]\nK=atual\n');
    // Auditoria de sucesso registrada.
    expect(recorded).toContainEqual(
      expect.objectContaining({
        actor: 'bia',
        action: 'Restauração de backup de .ini',
        target,
        result: 'success',
      }),
    );
  });

  it('restore ambíguo sem targetPath pede o destino explicitamente', async () => {
    const dirA = join(base, 'a');
    const dirB = join(base, 'b');
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });
    const iniA = join(dirA, 'appserver.ini');
    const iniB = join(dirB, 'appserver.ini');
    writeIni(iniA, '[A]\nK=1\n');
    writeIni(iniB, '[A]\nK=2\n');
    // lastBinPath faz o serviço enumerar os .ini via discovery (mock).
    const ctl = makeCtl({ lastBinPath: base }, [iniA, iniB]);
    const dir = backupsDir();
    const backup = join(dir, 'appserver.ini-2026-01-01T10-00-00.bak');
    writeIni(backup, '[A]\nK=0\n');

    await expect(ctl.restore({ backupPath: backup })).rejects.toThrow(
      /ambíguo.*targetPath/,
    );
    // Com targetPath explícito funciona.
    const res = await ctl.restore({ backupPath: backup, targetPath: iniB });
    expect(res).toMatchObject({ ok: true, path: iniB });
    expect(readIni(iniB)).toBe('[A]\nK=0\n');
    expect(recorded).toContainEqual(
      expect.objectContaining({
        action: 'Restauração de backup de .ini',
        result: 'success',
      }),
    );
  });

  it('restore resolve o alvo pelo índice quando há entrada', async () => {
    const ctl = makeCtl();
    const target = join(base, 'appserver.ini');
    writeIni(target, '[A]\nK=1\n');
    // writeContent gera backup + entrada no índice.
    const written = await ctl.write(
      { path: target, content: '[A]\nK=2\n' },
      undefined,
    );
    // Altera o atual e restaura sem informar targetPath.
    writeIni(target, '[A]\nK=alterado-depois\n');
    const res = await ctl.restore({ backupPath: written.backupPath });
    expect(res).toMatchObject({ ok: true, path: target });
    expect(readIni(target)).toBe('[A]\nK=1\n');
  });

  it('restore desconhecido sem targetPath pede o destino', async () => {
    const ctl = makeCtl();
    const dir = backupsDir();
    const backup = join(dir, 'naoexiste.ini-2026-01-01T10-00-00.bak');
    writeIni(backup, '[A]\nK=0\n');
    await expect(ctl.restore({ backupPath: backup })).rejects.toThrow(
      /targetPath/,
    );
    expect(recorded).toHaveLength(0);
  });

  it('restore com backup inválido (não-ini) falha sem tocar no alvo e audita', async () => {
    const ctl = makeCtl();
    const target = join(base, 'appserver.ini');
    writeIni(target, '[A]\nK=1\n');
    const dir = backupsDir();
    const backup = join(dir, 'appserver.ini-2026-01-01T10-00-00.bak');
    writeFileSync(backup, iconv.encode('lixo sem seção', 'cp1252'));
    await expect(
      ctl.restore({ backupPath: backup, targetPath: target }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(readIni(target)).toBe('[A]\nK=1\n');
    expect(recorded).not.toContainEqual(
      expect.objectContaining({ result: 'success' }),
    );
  });
});
