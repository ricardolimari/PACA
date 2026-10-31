import { namesWithSpaces, suggestNameWithoutSpaces } from './source-names';

describe('namesWithSpaces', () => {
  it('pega só fonte/patch com espaço, com o nome do arquivo (sem pasta) e sem repetir', () => {
    expect(
      namesWithSpaces([
        'C:\\up\\OGX009 NF.PRW',
        'OGX009 NF.PRW',
        'OK.PRW',
        'meu patch.ptm',
        'a b.TLPP',
        'pacote com espaco.zip',
        'leia me.txt',
        '',
      ]),
    ).toEqual(['OGX009 NF.PRW', 'meu patch.ptm', 'a b.TLPP']);
  });

  it('sem espaço, nada é bloqueado', () => {
    expect(namesWithSpaces(['A.PRW', 'B.ptm', 'sx2.unq'])).toEqual([]);
  });
});

describe('suggestNameWithoutSpaces', () => {
  it('troca espaços (um ou mais) por underline e ignora a pasta', () => {
    expect(suggestNameWithoutSpaces('OGX009 NF.PRW')).toBe('OGX009_NF.PRW');
    expect(suggestNameWithoutSpaces('C:\\x\\a   b c.PRW')).toBe('a_b_c.PRW');
  });
});
