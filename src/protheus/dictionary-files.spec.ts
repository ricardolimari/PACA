import {
  dictionaryCountryGroup,
  isDictionaryFileName,
} from './dictionary-files';

describe('dictionary-files', () => {
  describe('isDictionaryFileName', () => {
    it('aceita sx*.txt (qualquer case) e *.unq', () => {
      expect(isDictionaryFileName('sxsbra.txt')).toBe(true);
      expect(isDictionaryFileName('SXSBRA.TXT')).toBe(true);
      expect(isDictionaryFileName('sxsbra.TXT')).toBe(true);
      expect(isDictionaryFileName('sx2.unq')).toBe(true);
      expect(isDictionaryFileName('SX2.UNQ')).toBe(true);
      expect(isDictionaryFileName('sx1_020-bra.txt')).toBe(true);
    });

    it('aceita basename dentro de caminho com pasta (separador / e \\)', () => {
      expect(isDictionaryFileName('bra/sxsbra.txt')).toBe(true);
      expect(isDictionaryFileName('bra\\sxsbra.txt')).toBe(true);
      expect(isDictionaryFileName('pacote/bra/sx2.unq')).toBe(true);
    });

    it('rejeita arquivos que não são dicionário', () => {
      expect(isDictionaryFileName('sdfpacote.txt')).toBe(false);
      expect(isDictionaryFileName('hlpdf010.txt')).toBe(false);
      expect(isDictionaryFileName('menu.xnu')).toBe(false);
      expect(isDictionaryFileName('patch.ptm')).toBe(false);
      expect(isDictionaryFileName('fonte.prw')).toBe(false);
      expect(isDictionaryFileName('')).toBe(false);
    });
  });

  describe('dictionaryCountryGroup', () => {
    it('retorna o primeiro segmento de pasta', () => {
      expect(dictionaryCountryGroup('bra/sxsbra.txt')).toBe('bra');
      expect(dictionaryCountryGroup('bra\\sxsbra.txt')).toBe('bra');
      expect(dictionaryCountryGroup('pacote/bra/sx2.unq')).toBe('pacote');
    });

    it('retorna "(raiz)" sem pasta ou segmento vazio', () => {
      expect(dictionaryCountryGroup('sxsbra.txt')).toBe('(raiz)');
      expect(dictionaryCountryGroup('sx2.unq')).toBe('(raiz)');
      expect(dictionaryCountryGroup('')).toBe('(raiz)');
    });
  });
});
