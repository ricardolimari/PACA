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

    it('aceita todo o conteúdo de sdf/<país>/ (acumulado real, separador / e \\)', () => {
      expect(isDictionaryFileName('sdf/bra/sdfbra.txt')).toBe(true);
      expect(isDictionaryFileName('sdf/bra/hlpdfpor.txt')).toBe(true);
      expect(isDictionaryFileName('sdf/arg/sdfarg.txt')).toBe(true);
      expect(isDictionaryFileName('sdf/arg/hlpdfspa.txt')).toBe(true);
      expect(isDictionaryFileName('sdf\\bra\\sdfbra.txt')).toBe(true);
    });

    it('rejeita entradas de diretório e caminhos fora do formato sdf/<país>/<arquivo>', () => {
      expect(isDictionaryFileName('sdf/')).toBe(false);
      expect(isDictionaryFileName('sdf/arg/')).toBe(false);
      expect(isDictionaryFileName('sdf/bra/')).toBe(false);
      expect(isDictionaryFileName('patch.ptm')).toBe(false);
      expect(isDictionaryFileName('menu.xnu')).toBe(false);
      expect(isDictionaryFileName('sdfpacote.txt')).toBe(false);
    });
  });

  describe('dictionaryCountryGroup', () => {
    it('retorna o primeiro segmento de pasta', () => {
      expect(dictionaryCountryGroup('bra/sxsbra.txt')).toBe('bra');
      expect(dictionaryCountryGroup('bra\\sxsbra.txt')).toBe('bra');
      expect(dictionaryCountryGroup('pacote/bra/sx2.unq')).toBe('pacote');
    });

    it('caminho sdf/<país>/ reporta o país, não o segmento "sdf"', () => {
      expect(dictionaryCountryGroup('sdf/bra/sdfbra.txt')).toBe('bra');
      expect(dictionaryCountryGroup('sdf/bra/hlpdfpor.txt')).toBe('bra');
      expect(dictionaryCountryGroup('sdf/arg/sdfarg.txt')).toBe('arg');
      expect(dictionaryCountryGroup('sdf\\bra\\sdfbra.txt')).toBe('bra');
    });

    it('retorna "(raiz)" sem pasta ou segmento vazio', () => {
      expect(dictionaryCountryGroup('sxsbra.txt')).toBe('(raiz)');
      expect(dictionaryCountryGroup('sx2.unq')).toBe('(raiz)');
      expect(dictionaryCountryGroup('')).toBe('(raiz)');
    });
  });
});
