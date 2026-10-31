import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  INCLUDE_MAX_BYTES,
  isSafeIncludeName,
  saveIncludeFiles,
} from './include-upload';

describe('isSafeIncludeName', () => {
  it('aceita includes comuns e rejeita caminho, extensão estranha e nome vazio', () => {
    expect(isSafeIncludeName('ATFR072C.ch')).toBe(true);
    expect(isSafeIncludeName('protheus.TH')).toBe(true);
    expect(isSafeIncludeName('a\\b.ch')).toBe(false);
    expect(isSafeIncludeName('a/b.ch')).toBe(false);
    expect(isSafeIncludeName('..\\x.ch')).toBe(false);
    expect(isSafeIncludeName('x.ch:stream')).toBe(false);
    expect(isSafeIncludeName('.hidden.ch')).toBe(false);
    expect(isSafeIncludeName('virus.exe')).toBe(false);
    expect(isSafeIncludeName('run.bat')).toBe(false);
    expect(isSafeIncludeName('')).toBe(false);
    expect(isSafeIncludeName('a\u0001.ch')).toBe(false);
  });
});

describe('saveIncludeFiles', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'paca-inc-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const file = (name: string, text = '#define X 1\r\n') => ({
    name,
    buffer: Buffer.from(text, 'latin1'),
  });

  it('grava o include pedido, com o nome exato pedido, e preserva os bytes (CP1252)', () => {
    const bytes = Buffer.from([0x23, 0x64, 0x65, 0x66, 0xe7, 0xe3, 0x6f]); // "#defçãó"
    const result = saveIncludeFiles({
      includesDir: dir,
      expected: ['ATFR072C.ch'],
      files: [{ name: 'atfr072c.CH', buffer: bytes }],
    });
    expect(result.rejected).toEqual([]);
    expect(result.saved).toHaveLength(1);
    expect(result.saved[0].file).toBe('ATFR072C.ch');
    expect(readFileSync(join(dir, 'ATFR072C.ch')).equals(bytes)).toBe(true);
    // sem temporário esquecido
    expect(readdirSync(dir)).toEqual(['ATFR072C.ch']);
  });

  it('rejeita arquivo cujo nome não bate com o include pedido', () => {
    const result = saveIncludeFiles({
      includesDir: dir,
      expected: ['ATFR072C.ch'],
      files: [file('OUTRO.ch')],
    });
    expect(result.saved).toEqual([]);
    expect(result.rejected[0].reason).toMatch(/esperado: ATFR072C\.ch/);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('nunca sobrescreve um include que já existe na pasta', () => {
    writeFileSync(join(dir, 'ATFR072C.ch'), 'ORIGINAL');
    const result = saveIncludeFiles({
      includesDir: dir,
      expected: ['ATFR072C.ch'],
      files: [file('ATFR072C.ch', 'NOVO')],
    });
    expect(result.saved).toEqual([]);
    expect(result.rejected[0].reason).toMatch(/já existe/);
    expect(readFileSync(join(dir, 'ATFR072C.ch'), 'utf8')).toBe('ORIGINAL');
  });

  it('nome de upload com caminho vira só o último trecho; esperado inseguro é ignorado', () => {
    const ok = saveIncludeFiles({
      includesDir: dir,
      expected: ['A.ch'],
      files: [file('C:\\fakepath\\A.ch')],
    });
    expect(ok.saved.map((s) => s.file)).toEqual(['A.ch']);

    const unsafe = saveIncludeFiles({
      includesDir: dir,
      expected: ['..\\..\\Windows\\evil.ch', 'virus.exe'],
      files: [file('evil.ch'), file('virus.exe')],
    });
    expect(unsafe.saved).toEqual([]);
    expect(unsafe.rejected).toHaveLength(2);
    expect(existsSync(join(dir, '..', 'evil.ch'))).toBe(false);
  });

  it('grava vários includes de uma vez e informa o que foi rejeitado', () => {
    const result = saveIncludeFiles({
      includesDir: dir,
      expected: ['A.ch', 'B.th'],
      files: [file('A.ch'), file('B.th'), file('C.ch'), file('vazio.ch', '')],
    });
    expect(result.saved.map((s) => s.file).sort()).toEqual(['A.ch', 'B.th']);
    expect(result.rejected.map((r) => r.file).sort()).toEqual([
      'C.ch',
      'vazio.ch',
    ]);
  });

  it('o fonte que vai junto com o include NUNCA é gravado na pasta de Includes — só o include pedido', () => {
    const result = saveIncludeFiles({
      includesDir: dir,
      expected: ['ZZINC.ch'],
      files: [file('ZZINC.ch'), file('OGX009 NF.PRW'), file('OGX009.PRW')],
    });
    expect(result.saved.map((s) => s.file)).toEqual(['ZZINC.ch']);
    expect(result.rejected.map((r) => r.file).sort()).toEqual([
      'OGX009 NF.PRW',
      'OGX009.PRW',
    ]);
    expect(readdirSync(dir)).toEqual(['ZZINC.ch']);
  });

  it('rejeita arquivo acima do limite', () => {
    const big = Buffer.alloc(INCLUDE_MAX_BYTES + 1, 0x41);
    const result = saveIncludeFiles({
      includesDir: dir,
      expected: ['GRANDE.ch'],
      files: [{ name: 'GRANDE.ch', buffer: big }],
    });
    expect(result.saved).toEqual([]);
    expect(result.rejected[0].reason).toMatch(/limite/);
  });

  it('pasta não configurada ou inexistente lança erro claro, sem criar a pasta', () => {
    expect(() =>
      saveIncludeFiles({ includesDir: '  ', expected: ['A.ch'], files: [] }),
    ).toThrow(/não está configurada/);
    const missing = join(dir, 'nao-existe');
    expect(() =>
      saveIncludeFiles({
        includesDir: missing,
        expected: ['A.ch'],
        files: [file('A.ch')],
      }),
    ).toThrow(/não existe no servidor/);
    expect(existsSync(missing)).toBe(false);
    mkdirSync(missing); // limpeza coberta pelo afterEach
  });
});
