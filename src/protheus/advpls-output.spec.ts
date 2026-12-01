import {
  explainCompileFailure,
  extractMissingIncludes,
  failureDetails,
  failureReasonPrefix,
  resolveMissingIncludes,
  type IncludeScanDeps,
} from './advpls-output';

// Saída real do advpls num deploy de fonte que falhou (SRV-BASE, 2026-10-29).
const REAL_OUTPUT = [
  '2026-10-29 14:59:16.762 (   6.988s) [main thread     ]  connection_manager.cc:1201   ERR| File C:/ProgramData/PACA/uploads/ba76/ATFR072_CUSTOM.PRW has no valid content after precompiled.',
  '[ERROR] File C:/ProgramData/PACA/uploads/ba76/ATFR072_CUSTOM.PRW has no valid content after precompiled.',
  '[INFO] Using Includes: c:/includes',
  '[SERVER MESSAGE] APPRE41.PRW(2) Error C2090  File not found ATFR072C.ch',
  '',
  '[SERVER MESSAGE] (1) Error Can not compile files without valid content',
  '[INFO] Aborting end build (rollback changes).',
  // a saída aparece duas vezes no log (stdout + resumo): não repete o motivo
  '[SERVER MESSAGE] APPRE41.PRW(2) Error C2090  File not found ATFR072C.ch',
].join('\r\n');

describe('explainCompileFailure', () => {
  it('include ausente (C2090) vira mensagem do operador com a pasta de Includes', () => {
    expect(explainCompileFailure(REAL_OUTPUT, 'C:/INCLUDES')).toBe(
      'include "ATFR072C.ch" não encontrado (linha 2) — coloque o arquivo na pasta de Includes (C:/INCLUDES)',
    );
  });

  it('sem pasta de Includes configurada, orienta a configurar', () => {
    expect(explainCompileFailure(REAL_OUTPUT, '')).toContain(
      'configure a pasta de Includes',
    );
  });

  it('outros erros do servidor saem como vieram; a mensagem genérica "(1) Error ..." é ignorada', () => {
    const out = [
      '[SERVER MESSAGE] MATA010.PRW(120) Error C2001  Syntax error near ")"',
      '[SERVER MESSAGE] (1) Error Can not compile files without valid content',
    ].join('\n');
    expect(explainCompileFailure(out)).toBe(
      'MATA010.PRW(120) erro C2001: Syntax error near ")"',
    );
  });

  it('limita a 3 motivos distintos', () => {
    const out = [1, 2, 3, 4, 5]
      .map((n) => `[SERVER MESSAGE] A.PRW(${n}) Error C2001  x${n}`)
      .join('\n');
    expect(explainCompileFailure(out)?.split(' | ')).toHaveLength(3);
  });

  it('saída sem mensagem do servidor devolve undefined e prefixo vazio', () => {
    expect(explainCompileFailure('[WARN] Build failed')).toBeUndefined();
    expect(failureReasonPrefix('[WARN] Build failed')).toBe('');
    expect(failureReasonPrefix(REAL_OUTPUT, 'C:/INCLUDES')).toMatch(/ — $/);
  });

  // Saída real do GMS (03/11/2026): fonte compilado sem pasta de Includes configurada.
  const GMS_NO_INCLUDES = [
    '[ERROR] Parameter includes required not found.',
    "[INFO] Starting connection to the server 'tdscli.serverName' (localhost@1234)",
    '[INFO] User authenticated successfully.',
    '[ERROR] Parameter includes required not found.',
  ].join('\n');

  it('"Parameter includes required not found" vira orientação para configurar a pasta de Includes', () => {
    const reason = explainCompileFailure(GMS_NO_INCLUDES, '');
    expect(reason).toMatch(/^a pasta de Includes não está configurada/);
    expect(reason).toContain('Configurações');
    expect(reason).not.toContain(' | '); // repetida no log, aparece uma vez
  });

  it('outros [ERROR] do compilador aparecem no motivo em vez de só o exit code', () => {
    expect(
      explainCompileFailure(
        '[INFO] x\n[ERROR] Parameter program required not found.',
      ),
    ).toBe('erro do compilador: Parameter program required not found.');
  });
});

describe('regex do motivo no painel (index.html)', () => {
  // Mesma expressão usada em index.html; protege contra voltar a pegar o "[ERROR]" do advpls.
  const motivo = (logText: string): string =>
    (logText.match(
      /^\[\d{2}:\d{2}:\d{2}\]\s+(?:[^\n:[]{1,12}:\s*)?ERRO[^:\n]*:\s*(.+)$/m,
    ) || [])[1] ||
    (logText.match(/ERRO[^:\n]*:\s*(.+)/) || [])[1] ||
    '';

  it('prefere a linha ERRO: do PACA ao [ERROR] do advpls (bug do deploy de 2026-10-29)', () => {
    const log = [
      '[14:59:09] Validando/compilando no compila (compile)...',
      '2026-10-29 14:59:16.762 ERR| File C:/x/ATFR072_CUSTOM.PRW has no valid content after precompiled.',
      '[ERROR] File C:/x/ATFR072_CUSTOM.PRW has no valid content after precompiled.',
      '[14:59:16] ERRO: include "ATFR072C.ch" não encontrado (APPRE41.PRW, linha 2) — coloque o arquivo na pasta de Includes (C:/INCLUDES) — validação/compilação falhou (exit code -1). Nada foi promovido.',
    ].join('\r\n');
    expect(motivo(log)).toMatch(/^include "ATFR072C\.ch" não encontrado/);
  });

  it('aceita o rótulo "Fontes:" do fluxo misto e cai no comportamento antigo sem carimbo', () => {
    expect(
      motivo(
        '[10:00:00] Fontes: ERRO: compilação falhou no compila (exit code 1).',
      ),
    ).toBe('compilação falhou no compila (exit code 1).');
    expect(motivo('ERRO: algo falhou')).toBe('algo falhou');
  });
});

describe('includes ausentes (dados para o painel)', () => {
  it('extractMissingIncludes devolve arquivo, origem e linha, sem repetir', () => {
    expect(extractMissingIncludes(REAL_OUTPUT)).toEqual([
      { file: 'ATFR072C.ch', from: 'APPRE41.PRW', line: 2 },
    ]);
  });

  it('vários includes distintos saem todos (case-insensitive na deduplicação)', () => {
    const out = [
      '[SERVER MESSAGE] A.PRW(1) Error C2090  File not found X.ch',
      '[SERVER MESSAGE] A.PRW(3) Error C2090  File not found y.CH',
      '[SERVER MESSAGE] A.PRW(9) Error C2090  File not found x.CH',
    ].join('\n');
    expect(extractMissingIncludes(out).map((i) => i.file)).toEqual([
      'X.ch',
      'y.CH',
    ]);
  });

  it('failureDetails só preenche quando há include ausente; erro comum não polui', () => {
    expect(failureDetails(REAL_OUTPUT, ' C:\\INCLUDES ')).toEqual({
      missingIncludes: [{ file: 'ATFR072C.ch', from: '', line: 2 }],
      includesDir: 'C:\\INCLUDES',
    });
    expect(failureDetails(REAL_OUTPUT, undefined).includesDir).toBe('');
    expect(
      failureDetails(
        '[SERVER MESSAGE] M.PRW(1) Error C2001  Syntax error',
        'C:/I',
      ),
    ).toEqual({});
  });
});

describe('resolveMissingIncludes (origem real, OneDrive e includes irmãos)', () => {
  const FONTE = [
    '#Include "Protheus.ch"',
    '#Include "ATFR072C.ch"',
    '#INCLUDE "DBINFO.CH"',
    '#include "sub\\relativo.ch"',
    '// #include "comentado.ch"',
  ];
  const deps = (opts: {
    dir: string[];
    cloud?: string[];
    sources?: Record<string, string[]>;
  }): IncludeScanDeps => ({
    listDir: () => opts.dir,
    readLines: (p) => opts.sources?.[p] ?? null,
    cloudOnly: (_dir, names) =>
      new Set(
        names
          .map((n) => n.toLowerCase())
          .filter((n) => (opts.cloud ?? []).includes(n)),
      ),
  });
  const reported = [{ file: 'ATFR072C.ch', from: 'APPRE41.PRW', line: 2 }];

  it('acha o fonte que referencia o include pela linha (o rótulo do servidor não vale)', () => {
    const out = resolveMissingIncludes(
      reported,
      'C:/INC',
      ['C:/up/ATFR072_CUSTOM.PRW'],
      deps({
        dir: ['protheus.ch'],
        sources: { 'C:/up/ATFR072_CUSTOM.PRW': FONTE },
      }),
    );
    expect(out[0]).toEqual({
      file: 'ATFR072C.ch',
      from: 'ATFR072_CUSTOM.PRW',
      line: 2,
    });
  });

  it('origem desconhecida (include dentro de outro include) fica vazia, não inventa', () => {
    const out = resolveMissingIncludes(
      [{ file: 'OUTRO.ch', from: 'APPRE41.PRW', line: 9 }],
      'C:/INC',
      ['C:/up/F.PRW'],
      deps({ dir: [], sources: { 'C:/up/F.PRW': FONTE } }),
    );
    expect(out[0].from).toBe('');
  });

  it('lista também os outros #include diretos que não estão na pasta (sem caminho, sem comentário)', () => {
    const out = resolveMissingIncludes(
      reported,
      'C:/INC',
      ['C:/up/F.PRW'],
      deps({ dir: ['protheus.ch'], sources: { 'C:/up/F.PRW': FONTE } }),
    );
    expect(out.map((m) => m.file)).toEqual(['ATFR072C.ch', 'DBINFO.CH']);
    expect(out[1]).toEqual({ file: 'DBINFO.CH', from: 'F.PRW', line: 3 });
  });

  it('include que existe na pasta mas só na nuvem do OneDrive é marcado cloudOnly (reportado ou direto)', () => {
    const out = resolveMissingIncludes(
      [{ file: 'DBINFO.CH', from: 'APPRE41.PRW', line: 3 }],
      'C:/INC',
      ['C:/up/F.PRW'],
      deps({
        dir: ['protheus.ch', 'dbinfo.ch', 'ATFR072C.ch'],
        cloud: ['dbinfo.ch', 'atfr072c.ch'],
        sources: { 'C:/up/F.PRW': FONTE },
      }),
    );
    expect(out).toEqual([
      { file: 'DBINFO.CH', from: 'F.PRW', line: 3, cloudOnly: true },
      { file: 'ATFR072C.ch', from: 'F.PRW', line: 2, cloudOnly: true },
    ]);
  });

  it('sem pasta de Includes, só corrige a origem; patch (.ptm) não é lido', () => {
    const out = resolveMissingIncludes(
      reported,
      '',
      ['C:/up/F.PRW', 'C:/up/pacote.ptm'],
      deps({
        dir: [],
        sources: {
          'C:/up/F.PRW': FONTE,
          'C:/up/pacote.ptm': ['#include "X.ch"'],
        },
      }),
    );
    expect(out).toEqual([{ file: 'ATFR072C.ch', from: 'F.PRW', line: 2 }]);
  });
});
