import {
  mkdtempSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  DEFAULT_STAGING_KEEP,
  normalizeStagingKeep,
  pruneCloneArtifacts,
  resolveStagingKeep,
} from './clone-artifacts';

describe('clone-artifacts', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'paca-clone-artifacts-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function dump(stamp: string, ext = 'dump'): string {
    const name = `protheus_${stamp}.${ext}`;
    writeFileSync(join(dir, name), 'x');
    return name;
  }

  it('normalizeStagingKeep: inteiro 1-99 passa, resto vira o padrão', () => {
    expect(normalizeStagingKeep(3)).toBe(3);
    expect(normalizeStagingKeep('5')).toBe(5);
    expect(normalizeStagingKeep(undefined)).toBe(DEFAULT_STAGING_KEEP);
    expect(normalizeStagingKeep('abc')).toBe(DEFAULT_STAGING_KEEP);
    expect(normalizeStagingKeep(0)).toBe(DEFAULT_STAGING_KEEP);
    expect(normalizeStagingKeep(-2)).toBe(DEFAULT_STAGING_KEEP);
    expect(normalizeStagingKeep(150)).toBe(DEFAULT_STAGING_KEEP);
    expect(DEFAULT_STAGING_KEEP).toBe(3);
  });

  it('mantém os N mais recentes e ignora o resto', async () => {
    const stamps = [
      '2026-01-01T00-00-01',
      '2026-01-01T00-00-02',
      '2026-01-01T00-00-03',
      '2026-01-01T00-00-04',
      '2026-01-01T00-00-05',
    ];
    for (const s of stamps) dump(s);
    dump('2026-01-01T00-00-06', 'bak');
    writeFileSync(join(dir, 'notas.txt'), 'alheio');
    writeFileSync(join(dir, 'aleatorio.dump'), 'sem-stamp');
    mkdirSync(join(dir, 'protheus_2025-01-01T00-00-01.dump'));

    const res = await pruneCloneArtifacts(dir, 3);

    expect(res.keep).toBe(3);
    expect(res.kept).toBe(3);
    expect(res.removed.sort()).toEqual([
      'protheus_2026-01-01T00-00-01.dump',
      'protheus_2026-01-01T00-00-02.dump',
      'protheus_2026-01-01T00-00-03.dump',
    ]);
    const remaining = readdirSync(dir).sort();
    expect(remaining).toContain('protheus_2026-01-01T00-00-04.dump');
    expect(remaining).toContain('protheus_2026-01-01T00-00-05.dump');
    expect(remaining).toContain('protheus_2026-01-01T00-00-06.bak');
    // alheios intactos: .txt, .dump sem stamp e diretório com nome casado
    expect(remaining).toContain('notas.txt');
    expect(remaining).toContain('aleatorio.dump');
    expect(
      statSync(join(dir, 'protheus_2025-01-01T00-00-01.dump')).isDirectory(),
    ).toBe(true);
  });

  it('pasta inexistente não lança', async () => {
    const res = await pruneCloneArtifacts(join(dir, 'nao-existe'), 3);
    expect(res).toEqual({ keep: 3, kept: 0, removed: [] });
  });

  it('resolveStagingKeep: chamada, senão salvo, senão padrão', () => {
    expect(resolveStagingKeep(5, '7')).toBe(5);
    expect(resolveStagingKeep(undefined, '7')).toBe(7);
    expect(resolveStagingKeep(0, '7')).toBe(7);
    expect(resolveStagingKeep(undefined, 'lixo')).toBe(DEFAULT_STAGING_KEEP);
    expect(resolveStagingKeep(undefined, null)).toBe(DEFAULT_STAGING_KEEP);
  });
});
