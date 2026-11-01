import { isAllowedIniPath, isInsideRoot } from './ini-path-policy';

describe('ini-path-policy', () => {
  const roots = ['C:\\TOTVS\\Protheus\\bin', 'C:\\TOTVS\\License'];

  it('aceita arquivos e pastas dentro das pastas configuradas (maiúsculas à vontade)', () => {
    expect(
      isAllowedIniPath(
        'C:\\TOTVS\\Protheus\\bin\\appserver\\appserver.ini',
        roots,
      ),
    ).toBe(true);
    expect(isAllowedIniPath('c:\\totvs\\protheus\\BIN', roots)).toBe(true);
    expect(isAllowedIniPath('C:\\TOTVS\\License\\x.ini', roots)).toBe(true);
  });

  it('recusa fora das pastas, parente da raiz e truques com ..', () => {
    expect(isAllowedIniPath('C:\\Windows\\win.ini', roots)).toBe(false);
    expect(isAllowedIniPath('C:\\TOTVS', roots)).toBe(false);
    expect(isAllowedIniPath('C:\\TOTVS\\Protheus\\binario\\x.ini', roots)).toBe(
      false,
    );
    expect(
      isAllowedIniPath(
        'C:\\TOTVS\\Protheus\\bin\\..\\..\\..\\Windows\\win.ini',
        roots,
      ),
    ).toBe(false);
  });

  it('ignora o sufixo ::ambiente e recusa vazio ou sem raízes', () => {
    expect(
      isAllowedIniPath(
        'C:\\TOTVS\\Protheus\\bin\\a\\appserver.ini::LIMA',
        roots,
      ),
    ).toBe(true);
    expect(isAllowedIniPath('', roots)).toBe(false);
    expect(isAllowedIniPath('C:\\TOTVS\\Protheus\\bin\\a.ini', [])).toBe(false);
  });

  it('isInsideRoot', () => {
    expect(isInsideRoot('C:\\a\\b', 'C:\\a')).toBe(true);
    expect(isInsideRoot('C:\\ab', 'C:\\a')).toBe(false);
  });
});
