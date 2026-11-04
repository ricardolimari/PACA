import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  collectDiskUsage,
  diskLevel,
  folderBytes,
  freeBytesOf,
  uploadSpaceProblem,
  purgeOldDirs,
  purgeOldFiles,
  purgeWorkFolders,
} from './disk-retention';

const DAY = 24 * 60 * 60 * 1000;

function age(path: string, days: number): void {
  const t = new Date(Date.now() - days * DAY);
  utimesSync(path, t, t);
}

describe('disk-retention', () => {
  let base: string;
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'paca-ret-'));
  });
  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it('folderBytes soma o conteúdo da pasta (e 0 para caminho inexistente)', () => {
    mkdirSync(join(base, 'a', 'b'), { recursive: true });
    writeFileSync(join(base, 'a', 'x.bin'), Buffer.alloc(1000));
    writeFileSync(join(base, 'a', 'b', 'y.bin'), Buffer.alloc(500));
    expect(folderBytes(join(base, 'a'))).toBe(1500);
    expect(folderBytes(join(base, 'nao-existe'))).toBe(0);
  });

  it('purgeOldDirs apaga só subpastas velhas e mantém as N mais recentes mesmo velhas', () => {
    for (const [name, days] of [
      ['velha1', 100],
      ['velha2', 95],
      ['velha3', 91],
      ['nova', 1],
    ] as const) {
      const d = join(base, name);
      mkdirSync(d);
      writeFileSync(join(d, 'f.txt'), 'x');
      age(d, days);
    }
    const r = purgeOldDirs(base, 90 * DAY, { keepNewest: 2 });
    // ordem por data: nova(1), velha3(91), velha2(95), velha1(100) → mantém nova e velha3
    expect(r.removed).toBe(2);
    expect(existsSync(join(base, 'nova'))).toBe(true);
    expect(existsSync(join(base, 'velha3'))).toBe(true);
    expect(existsSync(join(base, 'velha2'))).toBe(false);
    expect(existsSync(join(base, 'velha1'))).toBe(false);
  });

  it('purgeOldFiles respeita o padrão, apaga subpastas que esvaziam e conta os bytes', () => {
    const sub = join(base, 'ENV');
    mkdirSync(sub);
    const oldLog = join(sub, '2026-01-01_1000.log');
    const newLog = join(base, 'novo.log');
    const other = join(base, 'nao-e-log.txt');
    writeFileSync(oldLog, Buffer.alloc(300));
    writeFileSync(newLog, 'novo');
    writeFileSync(other, 'x');
    age(oldLog, 100);
    age(other, 100);
    const r = purgeOldFiles(base, 60 * DAY, { match: /\.log$/i });
    expect(r).toEqual({ removed: 1, bytes: 300 });
    expect(existsSync(oldLog)).toBe(false);
    expect(existsSync(sub)).toBe(false); // ficou vazia
    expect(existsSync(newLog)).toBe(true);
    expect(existsSync(other)).toBe(true); // fora do padrão: nunca tocado
  });

  it('purgeWorkFolders: limpa sobra de backup, dump e log antigos; ocupado não mexe nas sobras de backup', () => {
    const tmp = join(base, 'rpo-backup-tmp', 'ENV_1');
    mkdirSync(tmp, { recursive: true });
    writeFileSync(join(tmp, 'tttm120.rpo'), Buffer.alloc(2000));
    age(tmp, 3);
    const staging = join(base, 'pgclone-staging');
    mkdirSync(staging);
    const dump = join(staging, 'protheus_2026-10-06T01-00-55.dump');
    writeFileSync(dump, Buffer.alloc(4000));
    age(dump, 10);
    const alheio = join(staging, 'meu-arquivo.dump');
    writeFileSync(alheio, 'x');
    age(alheio, 10);
    const logs = join(base, 'rpo-logs', 'ENV');
    mkdirSync(logs, { recursive: true });
    const log = join(logs, '2026-08-01_1200.log');
    writeFileSync(log, Buffer.alloc(100));
    age(log, 90);

    const busy = purgeWorkFolders({ dataDir: base, busy: true });
    expect(existsSync(tmp)).toBe(true); // deploy em andamento: backup temporário intocado
    expect(busy.totalBytes).toBe(4100); // dump + log

    mkdirSync(logs, { recursive: true });
    const free = purgeWorkFolders({ dataDir: base, busy: false });
    expect(existsSync(tmp)).toBe(false);
    expect(free.totalBytes).toBe(2000);
    expect(existsSync(alheio)).toBe(true); // nome fora do padrão do clone
  });

  it('diskLevel: âmbar a partir de 85%, vermelho a partir de 92%', () => {
    expect(diskLevel(70)).toBe('ok');
    expect(diskLevel(84)).toBe('ok');
    expect(diskLevel(85)).toBe('warn');
    expect(diskLevel(91)).toBe('warn');
    expect(diskLevel(92)).toBe('critical');
  });

  it('collectDiskUsage lista as subpastas por tamanho e soma os arquivos soltos', () => {
    mkdirSync(join(base, 'uploads'));
    mkdirSync(join(base, 'logs'));
    writeFileSync(join(base, 'uploads', 'p.ptm'), Buffer.alloc(5000));
    writeFileSync(join(base, 'logs', 'paca.log'), Buffer.alloc(300));
    writeFileSync(join(base, 'paca.db'), Buffer.alloc(700));
    const r = collectDiskUsage(base);
    expect(r.folders.map((f) => f.name)).toEqual([
      'uploads',
      '(banco e arquivos soltos)',
      'logs',
    ]);
    expect(r.pacaBytes).toBe(6000);
    expect(r.totalBytes).toBeGreaterThan(0);
    expect(r.freeBytes).toBeGreaterThan(0);
    expect(['ok', 'warn', 'critical']).toContain(r.level);
  });

  it('uploadSpaceProblem: arquivo gigante não cabe (mensagem clara); pequeno passa', () => {
    expect(freeBytesOf(base)).toBeGreaterThan(0);
    const huge = Number.MAX_SAFE_INTEGER / 4;
    const msg = uploadSpaceProblem(huge, base);
    expect(msg).toMatch(/Sem espaço para receber o arquivo/);
    expect(msg).toMatch(/PACA_WORK_DIR/);
    expect(uploadSpaceProblem(1024, base)).toBeNull();
  });
});
