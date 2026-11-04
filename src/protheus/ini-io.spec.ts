import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join, basename, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import * as iconv from 'iconv-lite';
import {
  backupGroupKey,
  dominantEol,
  IniNotWritableError,
  IniVerifyError,
  assertIniWritable,
  renameWithRetry,
  pruneIniBackups,
  readIniBackupIndex,
  recordIniBackupIndex,
  withIniLock,
  writeIniAtomic,
  writeIniSidecarBackup,
  iniBackupsDir,
} from './ini-io';
import { pacaConfig } from '../config/paca.config';

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

describe('ini-io (FS temporário)', () => {
  let base: string;
  let dataDir: string;
  let oldDataDir: string;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'paca-iniio-'));
    dataDir = mkdtempSync(join(tmpdir(), 'paca-iniio-data-'));
    oldDataDir = pacaConfig.dataDir;
    pacaConfig.dataDir = dataDir;
  });

  afterEach(() => {
    pacaConfig.dataDir = oldDataDir;
    rmSync(base, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  });

  function makeIni(name: string, content: string): string {
    const full = join(base, name);
    writeFileSync(full, iconv.encode(content, 'cp1252'));
    return full;
  }

  function readIni(full: string): string {
    return iconv.decode(readFileSync(full), 'cp1252');
  }

  function leftoverTmps(full: string): string[] {
    return readdirSync(base).filter(
      (entry) =>
        entry.startsWith(`${full.split(/[\\/]/).pop()}.paca-`) &&
        entry.endsWith('.tmp'),
    );
  }

  it('dominantEol detecta CRLF, LF, maioria e vazio', () => {
    expect(dominantEol('[A]\r\nK=1\r\n')).toBe('\r\n');
    expect(dominantEol('[A]\nK=1\n')).toBe('\n');
    expect(dominantEol('[A]\r\nK=1\r\nK=2\n')).toBe('\r\n');
    expect(dominantEol('[A]\nK=1\nK=2\r\n')).toBe('\n');
    expect(dominantEol('')).toBe('\n');
    expect(dominantEol('sem quebra')).toBe('\n');
  });

  it('escrita simultânea x2 no mesmo arquivo não colide (tmp único)', async () => {
    const full = makeIni('appserver.ini', '[A]\r\nK=0\r\n');
    const original = readFileSync(full);
    const a = '[A]\r\nK=A\r\n';
    const b = '[A]\r\nK=B\r\n';
    await Promise.all([
      writeIniAtomic({
        fullPath: full,
        content: a,
        originalBuffer: original,
        expectExact: true,
      }),
      writeIniAtomic({
        fullPath: full,
        content: b,
        originalBuffer: original,
        expectExact: true,
      }),
    ]);
    // Sem restos de tmp e conteúdo final íntegro (um dos dois venceu).
    expect(leftoverTmps(full)).toEqual([]);
    expect([a, b]).toContain(readIni(full));
    // O vencedor confere byte a byte (fsync+rename íntegros).
    expect(iconv.decode(readFileSync(full), 'cp1252')).toMatch(/^\[A\]/);
  });

  it('read-back com expectKeys divergente restaura o original e lança IniVerifyError', async () => {
    const originalText = '[A]\r\nK=1\r\n';
    const full = makeIni('appserver.ini', originalText);
    const original = readFileSync(full);
    await expect(
      writeIniAtomic({
        fullPath: full,
        content: '[A]\r\nK=2\r\n',
        originalBuffer: original,
        expectKeys: [{ section: 'A', key: 'K', value: '3' }],
      }),
    ).rejects.toBeInstanceOf(IniVerifyError);
    // Original restaurado no disco.
    expect(readIni(full)).toBe(originalText);
    expect(leftoverTmps(full)).toEqual([]);
  });

  it('read-back com expectKeys correto (case-insensitive) grava sem erro', async () => {
    const full = makeIni('appserver.ini', '[A]\r\nK=1\r\n');
    const original = readFileSync(full);
    await writeIniAtomic({
      fullPath: full,
      content: '[a]\r\nK=2\r\n',
      originalBuffer: original,
      expectKeys: [{ section: 'A', key: 'k', value: '2' }],
    });
    expect(readIni(full)).toBe('[a]\r\nK=2\r\n');
  });

  it('sem originalBuffer a falha de verificação lança mesmo assim', async () => {
    const full = makeIni('appserver.ini', '[A]\nK=1\n');
    await expect(
      writeIniAtomic({
        fullPath: full,
        content: '[A]\nK=2\n',
        expectKeys: [{ section: 'A', key: 'K', value: 'outro' }],
      }),
    ).rejects.toBeInstanceOf(IniVerifyError);
  });

  it('CRLF preservado: arquivo CRLF continua CRLF, LF continua LF', async () => {
    const crlfFile = makeIni('crlf.ini', '[A]\r\nK=1\r\n');
    await writeIniAtomic({
      fullPath: crlfFile,
      content: '[A]\r\nK=2\r\n',
      expectExact: true,
    });
    const rawCrlf = readFileSync(crlfFile);
    expect(rawCrlf.includes(Buffer.from('\r\n'))).toBe(true);
    expect(rawCrlf.toString('binary').replace(/\r\n/g, '')).not.toContain('\n');

    const lf = makeIni('lf.ini', '[A]\nK=1\n');
    await writeIniAtomic({
      fullPath: lf,
      content: '[A]\nK=2\n',
      expectExact: true,
    });
    expect(readFileSync(lf).includes(Buffer.from('\r'))).toBe(false);
  });

  it('withIniLock serializa: duas promessas paralelas nunca intercalam', async () => {
    const full = join(base, 'lock.ini');
    const events: string[] = [];
    await Promise.all([
      withIniLock(full, async () => {
        events.push('a-start');
        await sleep(40);
        events.push('a-end');
      }),
      withIniLock(full, async () => {
        events.push('b-start');
        await sleep(5);
        events.push('b-end');
      }),
    ]);
    expect(events).toEqual(['a-start', 'a-end', 'b-start', 'b-end']);
  });

  it('withIniLock normaliza o caminho (formas diferentes, mesmo arquivo)', async () => {
    const full = makeIni('appserver.ini', '[A]\nK=1\n');
    const events: string[] = [];
    const alias = join(base, '.', 'appserver.ini');
    await Promise.all([
      withIniLock(full, async () => {
        events.push('a-start');
        await sleep(30);
        events.push('a-end');
      }),
      withIniLock(alias, async () => {
        events.push('b-start');
        events.push('b-end');
      }),
    ]);
    expect(events).toEqual(['a-start', 'a-end', 'b-start', 'b-end']);
  });

  it('sweep remove paca-tmp legado com mtime antiga e preserva tmps recentes', async () => {
    const full = makeIni('appserver.ini', '[A]\nK=1\n');
    const legacy = `${full}.paca-tmp`;
    const recent = `${full}.paca-123-abc-def.tmp`;
    writeFileSync(legacy, 'velho');
    writeFileSync(recent, 'recente');
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
    utimesSync(legacy, old, old);
    await writeIniAtomic({ fullPath: full, content: '[A]\nK=2\n' });
    expect(readdirSync(base)).not.toContain(`${'appserver.ini'}.paca-tmp`);
    // Tmp recente de outro escritor não é tocado.
    expect(readFileSync(recent, 'utf8')).toBe('recente');
    expect(readIni(full)).toBe('[A]\nK=2\n');
    rmSync(recent, { force: true });
  });

  it('pruneIniBackups mantém os N mais recentes por grupo e apaga os velhos', async () => {
    const dir = iniBackupsDir();
    mkdirSync(dir, { recursive: true });
    const stamp = (n: number): string =>
      `appserver.ini-2026-01-0${n}T10-00-00.bak`;
    const now = Date.now();
    for (let n = 1; n <= 5; n++) {
      const file = join(dir, stamp(n));
      writeFileSync(file, `v${n}`);
      const mtime = new Date(now - (6 - n) * 60_000);
      utimesSync(file, mtime, mtime);
    }
    // Outro grupo com 2 arquivos (prefixos N- e N-S-).
    const other1 = join(dir, '1-dbaccess.ini-2026-01-01T10-00-00.bak');
    const other2 = join(dir, '2-7-dbaccess.ini-2026-01-02T10-00-00.bak');
    writeFileSync(other1, 'o1');
    writeFileSync(other2, 'o2');
    expect(backupGroupKey('2-7-dbaccess.ini-2026-01-02T10-00-00.bak')).toBe(
      'dbaccess.ini',
    );

    await pruneIniBackups(3);

    const rest = readdirSync(dir).sort();
    expect(rest).toHaveLength(5);
    // Mantidos os 3 mais recentes do grupo appserver (v3, v4, v5).
    expect(rest).toContain(stamp(3));
    expect(rest).toContain(stamp(4));
    expect(rest).toContain(stamp(5));
    expect(rest).not.toContain(stamp(1));
    expect(rest).not.toContain(stamp(2));
    // Grupo menor que o limite fica intacto.
    expect(rest).toContain('1-dbaccess.ini-2026-01-01T10-00-00.bak');
    expect(rest).toContain('2-7-dbaccess.ini-2026-01-02T10-00-00.bak');
  });

  it('recordIniBackupIndex é idempotente e tolerante a JSON corrompido', async () => {
    const dir = iniBackupsDir();
    mkdirSync(dir, { recursive: true });
    // Índice corrompido: começa de novo sem lançar.
    writeFileSync(join(dir, 'index.json'), '{corrompido', 'utf8');
    expect(readIniBackupIndex()).toEqual({});
    await recordIniBackupIndex('/bk/a.bak', '/orig/appserver.ini');
    expect(readIniBackupIndex()).toEqual({
      '/bk/a.bak': '/orig/appserver.ini',
    });
    // Idempotente: segunda gravação igual não muda o arquivo.
    const before = readFileSync(join(dir, 'index.json'), 'utf8');
    await recordIniBackupIndex('/bk/a.bak', '/orig/appserver.ini');
    expect(readFileSync(join(dir, 'index.json'), 'utf8')).toBe(before);
    // Nova entrada preserva a anterior.
    await recordIniBackupIndex('/bk/b.bak', '/orig/dbaccess.ini');
    expect(readIniBackupIndex()).toEqual({
      '/bk/a.bak': '/orig/appserver.ini',
      '/bk/b.bak': '/orig/dbaccess.ini',
    });
  });

  describe('writeIniSidecarBackup', () => {
    it('grava <base>.paca-bak-<stamp>.bak ao lado do ini com o conteúdo do buffer', async () => {
      const full = makeIni('appserver.ini', '[A]\r\nK=1\r\n');
      const original = readFileSync(full);
      const sidecar = await writeIniSidecarBackup(full, original);
      expect(sidecar).not.toBeNull();
      expect(dirname(sidecar as string)).toBe(base);
      expect(basename(sidecar as string)).toMatch(
        /^appserver\.ini\.paca-bak-.*\.bak$/,
      );
      expect(readFileSync(sidecar as string)).toEqual(original);
    });

    it('mantém no máximo 3 sidecars por arquivo (apaga as mais antigas)', async () => {
      const full = makeIni('appserver.ini', '[A]\r\nK=1\r\n');
      const now = Date.now();
      for (let n = 1; n <= 5; n++) {
        const name = `appserver.ini.paca-bak-2026-01-0${n}T10-00-00.bak`;
        writeFileSync(join(base, name), `v${n}`);
        const mtime = new Date(now - (6 - n) * 60_000);
        utimesSync(join(base, name), mtime, mtime);
      }
      // Conteúdo novo (diferente de todos) para não cair no dedup.
      const fresh = iconv.encode('[A]\r\nK=NOVO\r\n', 'cp1252');
      const sidecar = await writeIniSidecarBackup(full, fresh);
      expect(sidecar).not.toBeNull();
      const rest = readdirSync(base)
        .filter((entry) => entry.includes('.paca-bak-'))
        .sort();
      expect(rest).toHaveLength(3);
      expect(rest).not.toContain(
        'appserver.ini.paca-bak-2026-01-01T10-00-00.bak',
      );
      expect(rest).not.toContain(
        'appserver.ini.paca-bak-2026-01-02T10-00-00.bak',
      );
      expect(rest).not.toContain(
        'appserver.ini.paca-bak-2026-01-03T10-00-00.bak',
      );
      expect(rest).toContain('appserver.ini.paca-bak-2026-01-04T10-00-00.bak');
      expect(rest).toContain('appserver.ini.paca-bak-2026-01-05T10-00-00.bak');
    });

    it('nunca lança quando a pasta não existe (resolve null)', async () => {
      const missing = join(base, 'pasta-ausente', 'appserver.ini');
      await expect(
        writeIniSidecarBackup(missing, Buffer.from('[A]\n')),
      ).resolves.toBeNull();
    });

    it('buffer vazio (arquivo novo) pula o sidecar e resolve null', async () => {
      const full = join(base, 'novo.ini');
      await expect(
        writeIniSidecarBackup(full, Buffer.alloc(0)),
      ).resolves.toBeNull();
      expect(readdirSync(base)).not.toContain('novo.ini.paca-bak-test.bak');
    });

    it('dedup: conteúdo byte-idêntico ao sidecar mais recente não grava segundo arquivo', async () => {
      const full = makeIni('appserver.ini', '[A]\r\nK=1\r\n');
      const original = readFileSync(full);
      const first = await writeIniSidecarBackup(full, original);
      expect(first).not.toBeNull();
      const second = await writeIniSidecarBackup(full, original);
      expect(second).toBe(first);
      const rest = readdirSync(base).filter((entry) =>
        entry.includes('.paca-bak-'),
      );
      expect(rest).toHaveLength(1);
    });

    it('ignora sidecar legado sem stamp (<ini>.paca-bak) na rotação', async () => {
      const full = makeIni('appserver.ini', '[A]\r\nK=1\r\n');
      writeFileSync(join(base, 'appserver.ini.paca-bak'), 'legado');
      const fresh = iconv.encode('[A]\r\nK=2\r\n', 'cp1252');
      await writeIniSidecarBackup(full, fresh);
      expect(readFileSync(join(base, 'appserver.ini.paca-bak'), 'utf8')).toBe(
        'legado',
      );
    });
  });
});

describe('renameWithRetry / assertIniWritable (EPERM transitório do Windows)', () => {
  const eperm = () =>
    Object.assign(new Error('EPERM: rename'), { code: 'EPERM' });

  it('falha 2x com EPERM e passa na terceira tentativa', async () => {
    const renameFn = jest
      .fn<Promise<void>, [string, string]>()
      .mockRejectedValueOnce(eperm())
      .mockRejectedValueOnce(eperm())
      .mockResolvedValue(undefined);
    await renameWithRetry('a', 'b', { baseDelayMs: 1, renameFn });
    expect(renameFn).toHaveBeenCalledTimes(3);
  });

  it('EPERM em todas as tentativas vira erro claro para o operador', async () => {
    const renameFn = jest
      .fn<Promise<void>, [string, string]>()
      .mockRejectedValue(eperm());
    await expect(
      renameWithRetry('a', 'C:/x/appserver.ini', {
        attempts: 3,
        baseDelayMs: 1,
        renameFn,
      }),
    ).rejects.toThrow(/O Windows não deixou gravar .*appserver\.ini.*EPERM/);
    expect(renameFn).toHaveBeenCalledTimes(3);
  });

  it('erro que não é de bloqueio (ENOENT) sobe na hora, sem tentar de novo', async () => {
    const enoent = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    const renameFn = jest
      .fn<Promise<void>, [string, string]>()
      .mockRejectedValue(enoent);
    await expect(
      renameWithRetry('a', 'b', { baseDelayMs: 1, renameFn }),
    ).rejects.toBe(enoent);
    expect(renameFn).toHaveBeenCalledTimes(1);
  });

  it('assertIniWritable: .ini gravável passa; somente-leitura é barrado com IniNotWritableError', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'paca-ini-w-'));
    const f = join(dir, 'appserver.ini');
    writeFileSync(f, '[General]\r\n');
    await expect(assertIniWritable(f)).resolves.toBeUndefined();
    chmodSync(f, 0o444);
    try {
      await expect(assertIniWritable(f)).rejects.toBeInstanceOf(
        IniNotWritableError,
      );
    } finally {
      chmodSync(f, 0o666);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
