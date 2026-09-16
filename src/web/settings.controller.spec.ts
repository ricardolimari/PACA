import { SettingsController, redactSettings } from './settings.controller';
import type { SettingsRepository } from '../persistence';

function makeController(all: Record<string, string>) {
  const settings = { all: () => all } as unknown as SettingsRepository;
  return new SettingsController(settings);
}

describe('SettingsController.all (redact de segredos)', () => {
  it('chave sensível sai como "***"', () => {
    const ctl = makeController({
      'notify.webhook': 'https://hooks.exemplo/segredo',
      'dbclone.password': 's3nha',
      'smtp.senha': 's3nha',
      'api.secret.key': 'segredo',
      'git.token': 'tok',
      tdsPsw: 's3nha',
    });
    const res = ctl.all();
    expect(res['notify.webhook']).toBe('***');
    expect(res['dbclone.password']).toBe('***');
    expect(res['smtp.senha']).toBe('***');
    expect(res['api.secret.key']).toBe('***');
    expect(res['git.token']).toBe('***');
    expect(res['tdsPsw']).toBe('***');
  });

  it('casamento é case-insensitive', () => {
    const res = redactSettings({ 'Notify.WebHook': 'x', DB_PASSWORD: 'y' });
    expect(res['Notify.WebHook']).toBe('***');
    expect(res['DB_PASSWORD']).toBe('***');
  });

  it('auth.secret nunca sai da resposta', () => {
    const ctl = makeController({
      'auth.secret': 'jwt-segredo',
      lastBinPath: 'C:\\TOTVS\\bin',
    });
    const res = ctl.all();
    expect('auth.secret' in res).toBe(false);
    expect(res['lastBinPath']).toBe('C:\\TOTVS\\bin');
  });

  it('chave não-sensível passa intacta', () => {
    const ctl = makeController({
      lastBinPath: 'C:\\TOTVS\\bin',
      lastRpoEnv: 'P12_COMPILA',
      'rpo.retention': '10',
    });
    expect(ctl.all()).toEqual({
      lastBinPath: 'C:\\TOTVS\\bin',
      lastRpoEnv: 'P12_COMPILA',
      'rpo.retention': '10',
    });
  });

  it('tdsPsw embutida no JSON de `rpo.<env>` é redigida sem quebrar o resto', () => {
    const ctl = makeController({
      'rpo.P12_COMPILA': JSON.stringify({
        compilaService: 'P12_COMPILA',
        tdsUser: 'admin',
        tdsPsw: 's3nha-secreta',
      }),
    });
    const res = ctl.all();
    const parsed = JSON.parse(res['rpo.P12_COMPILA']) as Record<string, string>;
    expect(parsed.tdsPsw).toBe('***');
    expect(parsed.tdsUser).toBe('admin');
    expect(parsed.compilaService).toBe('P12_COMPILA');
  });
});
