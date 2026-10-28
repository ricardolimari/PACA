import { redactIniText } from './support-bundle.service';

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
