import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

type Found = { line: number; text: string; fixed: string };
// Script de CLI na raiz do repositório (CommonJS, exporta só as funções puras).
// eslint-disable-next-line @typescript-eslint/no-require-imports
const guard = require('../../check-web-ui') as {
  findDoubleEncodedLines: (text: string) => Found[];
};
const SCRIPT = join(__dirname, '..', '..', 'check-web-ui.js');

/**
 * Gera a corrupção real: bytes UTF-8 lidos como Windows-1252 no padrão WHATWG, em que os
 * bytes indefinidos (0x81, 0x8D, 0x8F, 0x90, 0x9D — `Á`, `Í`...) viram caracteres de controle
 * invisíveis (iconv-lite os troca por U+FFFD e NÃO reproduz o arquivo corrompido de verdade).
 */
const garble = (text: string): string =>
  new TextDecoder('windows-1252').decode(Buffer.from(text, 'utf-8'));

const hasNonAscii = (t: string): boolean =>
  [...t].some((c) => (c.codePointAt(0) ?? 0) > 127);

const LEGIT = [
  'Página Inicial',
  'Serviços',
  'Configurações',
  'NÃO aborta sem tocar em nada',
  'SÓ os separados',
  'Último LIB aplicado',
  'ÀÁÂÃÄÉÊÍÓÔÕÚÜÇ àáâãäéêíóôõúüç',
  'Resumo — com travessão e “aspas” ‘simples’ …',
  'seta → e × e · e • e ✓',
  '⚠️ Atenção: emoji correto 🌙 ☀️',
  'Ã',
  'Aplicar patch (deploy)',
];

describe('check-web-ui · detecção de dupla codificação UTF-8', () => {
  it('não acusa texto legítimo em português (acentos, maiúsculas, símbolos, emojis)', () => {
    for (const text of LEGIT) {
      expect(guard.findDoubleEncodedLines(text)).toEqual([]);
    }
    expect(guard.findDoubleEncodedLines(LEGIT.join('\n'))).toEqual([]);
  });

  it('acusa a corrupção real e devolve a linha corrigida', () => {
    for (const text of LEGIT.filter(hasNonAscii)) {
      const bad = garble(text);
      expect(bad).not.toBe(text);
      const found = guard.findDoubleEncodedLines(bad);
      expect(found).toHaveLength(1);
      expect(found[0].fixed).toBe(text);
    }
  });

  it('reproduz o caso real (PÃ¡gina, â€”, ðŸŒ™)', () => {
    const found = guard.findDoubleEncodedLines(
      ['PÃ¡gina Inicial', 'Sidebar â€” flat', 'tema ðŸŒ™', 'ok ascii'].join(
        '\r\n',
      ),
    );
    expect(found.map((f) => f.fixed)).toEqual([
      'Página Inicial',
      'Sidebar — flat',
      'tema 🌙',
    ]);
    expect(found.map((f) => f.line)).toEqual([1, 2, 3]);
  });

  it('ignora linhas só ASCII, fins de linha CRLF e o marcador de exceção', () => {
    expect(guard.findDoubleEncodedLines('<div class="x">ok</div>\r\n')).toEqual(
      [],
    );
    expect(
      guard.findDoubleEncodedLines(
        '// exemplo de mojibake: PÃ¡gina  check-web-ui:allow-mojibake',
      ),
    ).toEqual([]);
  });

  it('linha parcialmente corrompida com caractere fora do cp1252 não é acusada (não é dupla codificação simples)', () => {
    expect(guard.findDoubleEncodedLines('PÃ¡gina → seta')).toEqual([]);
  });
});

describe('check-web-ui · script de ponta a ponta', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'paca-check-ui-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const MINIMAL = (title: string) =>
    '<!doctype html><html><head><meta charset="utf-8"></head><body>' +
    '<main><section id="home" class="page"><h2>' +
    title +
    '</h2></section></main>' +
    '<script>const x = 1;</script></body></html>';

  const run = (content: string | Buffer) => {
    const file = join(dir, 'index.html');
    writeFileSync(file, content);
    return spawnSync(process.execPath, [SCRIPT], {
      env: { ...process.env, PACA_CHECK_WEB_UI_HTML: file },
      encoding: 'utf-8',
    });
  };

  it('arquivo íntegro: sai com 0', () => {
    const r = run(MINIMAL('Página Inicial — Serviços NÃO'));
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('encoding UTF-8 íntegro');
  });

  it('arquivo com dupla codificação: bloqueia (exit 1) e explica', () => {
    const r = run(MINIMAL(garble('Página Inicial — Serviços')));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('Encoding corrompido em index.html');
    expect(r.stderr).toContain('deveria ser: ');
  });

  it('arquivo com BOM: bloqueia (exit 1)', () => {
    const r = run(
      Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from(MINIMAL('Página Inicial'), 'utf-8'),
      ]),
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('BOM');
  });
});
