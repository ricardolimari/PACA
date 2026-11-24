import {
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
  readFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import * as iconv from 'iconv-lite';
import { BadRequestException } from '@nestjs/common';
import { IniEditService, diffLineLists } from './ini-edit.service';
import { pacaConfig } from '../config/paca.config';
import type { AuditLogService } from '../persistence';

const ORIGINAL =
  '[Service]\r\nName=Produção çãõ\r\n[General]\r\nSourcePath=C:\\RPO\r\n';

describe('IniEditService (FS temporário)', () => {
  let base: string;
  let dataDir: string;
  let oldDataDir: string;
  let recorded: Array<Record<string, unknown>>;
  let service: IniEditService;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'paca-ini-test-'));
    dataDir = mkdtempSync(join(tmpdir(), 'paca-ini-data-'));
    oldDataDir = pacaConfig.dataDir;
    pacaConfig.dataDir = dataDir;
    recorded = [];
    const audit = {
      record: (entry: Record<string, unknown>) => {
        recorded.push(entry);
      },
    } as unknown as AuditLogService;
    service = new IniEditService(audit);
  });

  afterEach(() => {
    pacaConfig.dataDir = oldDataDir;
    rmSync(base, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  });

  function makeIni(name = 'appserver.ini'): string {
    const full = join(base, name);
    writeFileSync(full, iconv.encode(ORIGINAL, 'cp1252'));
    return full;
  }

  it('lê .ini CP1252 como texto UTF-8', async () => {
    const full = makeIni();
    const res = await service.readContent(full);
    expect(res.path).toBe(full);
    expect(res.content).toContain('Produção çãõ');
  });

  it('grava em CP1252 com backup versionado e auditoria com autor', async () => {
    const full = makeIni();
    const next = '[Service]\nName=Novo\n';
    const res = await service.writeContent(full, next, 'ana');
    expect(res.ok).toBe(true);
    expect(res.path).toBe(full);
    // Backup preserva os bytes originais.
    expect(iconv.decode(readFileSync(res.backupPath), 'cp1252')).toBe(ORIGINAL);
    // Sidecar visível ao lado do .ini, com o mesmo conteúdo pré-escrita.
    expect(res.sidecarBackupPath).toMatch(/\.paca-bak-.*\.bak$/);
    expect(dirname(res.sidecarBackupPath as string)).toBe(base);
    expect(
      iconv.decode(readFileSync(res.sidecarBackupPath as string), 'cp1252'),
    ).toBe(ORIGINAL);
    const sidecars = readdirSync(base).filter((entry) =>
      entry.includes('.paca-bak-'),
    );
    expect(sidecars).toHaveLength(1);
    // Arquivo gravado em CP1252.
    expect(iconv.decode(readFileSync(full), 'cp1252')).toBe(next);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      actor: 'ana',
      action: 'Edição de .ini',
      target: full,
      result: 'success',
    });
  });

  it('rejeita vazio e texto sem seção, sem tocar no original', async () => {
    const full = makeIni();
    await expect(
      service.writeContent(full, '   ', 'ana'),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.writeContent(full, 'linha solta sem igual e sem seção', 'ana'),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(iconv.decode(readFileSync(full), 'cp1252')).toBe(ORIGINAL);
    expect(recorded).toHaveLength(0);
  });

  it('lote é todos-ou-nada: um item inválido impede qualquer gravação', async () => {
    const a = makeIni('a.ini');
    const b = makeIni('b.ini');
    await expect(
      service.writeBatch(
        [
          { path: a, content: '[Service]\nName=A\n' },
          { path: b, content: '   ' },
        ],
        'beto',
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(iconv.decode(readFileSync(a), 'cp1252')).toBe(ORIGINAL);
    expect(iconv.decode(readFileSync(b), 'cp1252')).toBe(ORIGINAL);
    expect(recorded).toHaveLength(0);
  });

  it('lote válido grava todos com backup individual', async () => {
    const a = makeIni('a.ini');
    const b = makeIni('b.ini');
    const res = await service.writeBatch(
      [
        { path: a, content: '[Service]\nName=A\n' },
        { path: b, content: '[Service]\nName=B\n' },
      ],
      'beto',
    );
    expect(res).toMatchObject({ ok: true, count: 2 });
    expect(res.backups).toHaveLength(2);
    expect(res.backups[0]).not.toBe(res.backups[1]);
    expect(iconv.decode(readFileSync(a), 'cp1252')).toBe('[Service]\nName=A\n');
    expect(iconv.decode(readFileSync(b), 'cp1252')).toBe('[Service]\nName=B\n');
    expect(recorded[0]).toMatchObject({
      actor: 'beto',
      action: 'Edição em lote .ini',
    });
  });

  it('diff aceita caminhos e textos, com linhas same/add/del', async () => {
    const full = makeIni();
    const rows = await service.diffInputs(full, '[Service]\nName=Novo\n');
    const types = rows.map((r) => r.type);
    expect(types).toContain('same');
    expect(types).toContain('add');
    expect(types).toContain('del');
    expect(rows[0].line).toBe(1);
    rows.forEach((r, i) => expect(r.line).toBe(i + 1));
  });

  it('diffLineLists marca adição e remoção no meio', () => {
    const rows = diffLineLists(['a', 'b', 'c'], ['a', 'x', 'c', 'd']);
    expect(rows).toEqual([
      { line: 1, type: 'same', a: 'a', b: 'a' },
      { line: 2, type: 'del', a: 'b' },
      { line: 3, type: 'add', b: 'x' },
      { line: 4, type: 'same', a: 'c', b: 'c' },
      { line: 5, type: 'add', b: 'd' },
    ]);
  });
});

describe('IniEditService — temas (theme por ambiente)', () => {
  let base: string;
  let dataDir: string;
  let oldDataDir: string;
  let recorded: Array<Record<string, unknown>>;
  let service: IniEditService;

  const THEME_INI =
    '[Service]\r\nName=SVC\r\n[General]\r\nTrace=0\r\n' +
    '[P12_AMB]\r\nSourcePath=C:\\RPO\r\nTheme=Sunset\r\n' +
    '[P12_OUTRO]\r\nSourcePath=C:\\RPO2\r\n';

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'paca-ini-theme-'));
    dataDir = mkdtempSync(join(tmpdir(), 'paca-ini-theme-data-'));
    oldDataDir = pacaConfig.dataDir;
    pacaConfig.dataDir = dataDir;
    recorded = [];
    const audit = {
      record: (entry: Record<string, unknown>) => {
        recorded.push(entry);
      },
    } as unknown as AuditLogService;
    const full = join(base, 'appserver.ini');
    writeFileSync(full, iconv.encode(THEME_INI, 'cp1252'));
    const discovery = {
      listIniFiles: () => Promise.resolve([full]),
    } as unknown as import('./discovery.service').ProtheusDiscoveryService;
    const settings = {
      get: (key: string) => (key === 'lastBinPath' ? base : null),
      binPath: () => base,
    } as unknown as import('../persistence').SettingsRepository;
    service = new IniEditService(audit, discovery, settings);
  });

  afterEach(() => {
    pacaConfig.dataDir = oldDataDir;
    rmSync(base, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('lista theme só das seções-ambiente', async () => {
    const res = await service.listThemes();
    expect(res.ok).toBe(true);
    expect(res.items).toHaveLength(2);
    expect(res.items[0]).toMatchObject({
      section: 'P12_AMB',
      theme: 'Sunset',
      serviceName: 'SVC',
    });
    expect(res.items[1]).toMatchObject({ section: 'P12_OUTRO', theme: null });
  });

  it('grava theme válido em minúsculas com backup e auditoria', async () => {
    const full = join(base, 'appserver.ini');
    const res = await service.setTheme(full, 'P12_OUTRO', 'Dark', 'ana');
    expect(res.ok).toBe(true);
    expect(res.theme).toBe('dark');
    const after = await service.listThemes();
    expect(after.items.find((i) => i.section === 'P12_OUTRO')?.theme).toBe(
      'dark',
    );
    expect(recorded.some((r) => r['actor'] === 'ana')).toBe(true);
  });

  it('rejeita tema inválido e seção ausente', async () => {
    const full = join(base, 'appserver.ini');
    await expect(service.setTheme(full, 'P12_AMB', 'rosa')).rejects.toThrow(
      /Tema inválido/,
    );
    await expect(service.setTheme(full, 'INEXISTENTE', 'dark')).rejects.toThrow(
      /não encontrada/,
    );
    await expect(service.setTheme(full, '', 'dark')).rejects.toThrow();
  });
});
