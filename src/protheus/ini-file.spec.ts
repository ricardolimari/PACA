import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as iconv from 'iconv-lite';
import { IniFile } from './ini-file';

describe('IniFile.read', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'paca-ini-'));
  });

  it('lê seções e chaves de um appserver.ini', async () => {
    const path = join(dir, 'appserver.ini');
    writeFileSync(
      path,
      [
        '[Service]',
        'Name=protheus_server',
        'DisplayName=AppServer Protheus',
        '',
        '[TDS]',
        'AllowApplyPatch=*',
        '',
        '[General]',
        'BuildKillUsers=0',
      ].join('\r\n'),
      'ascii',
    );
    const file = await IniFile.read(path);
    expect(file.get('Service', 'Name')).toBe('protheus_server');
    expect(file.get('Service', 'DisplayName')).toBe('AppServer Protheus');
    expect(file.get('TDS', 'AllowApplyPatch')).toBe('*');
    expect(file.get('General', 'BuildKillUsers')).toBe('0');
  });

  it('decodifica CP1252 (acentos) corretamente', async () => {
    const path = join(dir, 'appserver.ini');
    const buf = iconv.encode('[Service]\r\nDisplayName=Produção\r\n', 'cp1252');
    writeFileSync(path, buf);
    const file = await IniFile.read(path);
    expect(file.get('Service', 'DisplayName')).toBe('Produção');
  });
});
