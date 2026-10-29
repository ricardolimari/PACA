import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectRecentLogFiles, redactIniText } from './support-bundle.service';

describe('redactIniText', () => {
  it('mascara valores sensíveis e preserva o restante do arquivo', () => {
    const input = [
      '[General]',
      'SourcePath=C:/TOTVS/apo',
      'DBPassword=minha senha com espaço',
      'tdsPsw = segredo',
      '; Password=comentado',
      'NAME=svc',
    ].join('\r\n');
    const out = redactIniText(input);
    expect(out).toContain('SourcePath=C:/TOTVS/apo');
    expect(out).toContain('DBPassword=***');
    expect(out).toContain('tdsPsw =***');
    expect(out).toContain('; Password=comentado');
    expect(out).toContain('NAME=svc');
    expect(out).not.toContain('minha senha');
    expect(out).not.toContain('segredo');
    expect(out.split('\r\n')).toHaveLength(6);
  });
});

describe('collectRecentLogFiles', () => {
  it('desce um nível (pasta por ambiente) e limita aos mais novos por pasta', () => {
    const root = mkdtempSync(join(tmpdir(), 'paca-logs-'));
    try {
      mkdirSync(join(root, 'ambiente_a'));
      mkdirSync(join(root, 'ambiente_b'));
      writeFileSync(join(root, 'solto.log'), 'x');
      const write = (rel: string, secondsAgo: number) => {
        const full = join(root, rel);
        writeFileSync(full, rel);
        const when = new Date(Date.now() - secondsAgo * 1000);
        utimesSync(full, when, when);
      };
      write('ambiente_a/2026-10-29_1450.log', 300);
      write('ambiente_a/2026-10-29_1458.log', 10);
      write('ambiente_a/2026-10-29_1452.log', 200);
      write('ambiente_b/2026-10-28_0900.log', 5000);
      const rels = collectRecentLogFiles(root, 2).map((f) => f.rel);
      expect(rels).toContain('solto.log');
      expect(rels).toContain('ambiente_b/2026-10-28_0900.log');
      // só os 2 mais novos de ambiente_a, o mais novo primeiro
      expect(rels.filter((r) => r.startsWith('ambiente_a/'))).toEqual([
        'ambiente_a/2026-10-29_1458.log',
        'ambiente_a/2026-10-29_1452.log',
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('pasta inexistente devolve lista vazia', () => {
    expect(
      collectRecentLogFiles(join(tmpdir(), 'paca-nao-existe-xyz')),
    ).toEqual([]);
  });
});
