import { RpoController } from './rpo.controller';
import type {
  RpoDeployService,
  RpoConfig,
} from '../protheus/rpo-deploy.service';

jest.mock('uuid', () => ({ v4: () => 'test-uuid' }));

const BASE: RpoConfig = {
  compilaService: 'P12_COMPILA',
  compilaIni: 'C:\\TOTVS\\bin\\appserver.ini',
  compilaEnvironment: undefined,
  compilaServer: 'localhost',
  prodServices: [],
  prodInis: [],
  iniServices: {},
  advplsPath: '',
  advplsArgs: '',
  validateAction: 'compile',
  applyAction: 'compile',
  tdsUser: 'admin',
  tdsPsw: '',
  includesDir: '',
  applyOldProgram: false,
  primaryProdIni: undefined,
};

function makeController(current: RpoConfig | null) {
  let saved: RpoConfig | null = null;
  const rpo = {
    getConfig: jest.fn(() => current),
    saveConfig: jest.fn((_: string, cfg: RpoConfig) => {
      saved = cfg;
    }),
  } as unknown as RpoDeployService;
  return {
    ctl: new RpoController(rpo),
    saved: () => saved,
  };
}

describe('RpoController.config (sem expor tdsPsw)', () => {
  it('GET nunca retorna tdsPsw e indica hasTdsPsw=true quando há senha salva', () => {
    const { ctl } = makeController({ ...BASE, tdsPsw: 's3nha-secreta' });
    const res = ctl.config('P12_COMPILA');
    expect(res.ok).toBe(true);
    expect(res.configured).toBe(true);
    expect('tdsPsw' in (res.config as object)).toBe(false);
    expect((res.config as { hasTdsPsw: boolean }).hasTdsPsw).toBe(true);
    expect((res.config as { tdsUser: string }).tdsUser).toBe('admin');
  });

  it('GET indica hasTdsPsw=false quando não há senha salva', () => {
    const { ctl } = makeController({ ...BASE, tdsPsw: '' });
    const res = ctl.config('P12_COMPILA');
    expect('tdsPsw' in (res.config as object)).toBe(false);
    expect((res.config as { hasTdsPsw: boolean }).hasTdsPsw).toBe(false);
  });

  it('GET sem config retorna configured=false', () => {
    const { ctl } = makeController(null);
    const res = ctl.config('P12_COMPILA');
    expect(res.configured).toBe(false);
    expect(res.config).toBeNull();
  });

  it('POST com senha não-vazia sobrescreve e não a devolve na resposta', () => {
    const { ctl, saved } = makeController({ ...BASE, tdsPsw: 'antiga' });
    const res = ctl.saveConfig({
      environmentId: 'P12_COMPILA',
      config: { tdsPsw: 'nova-senha' },
    });
    expect(saved()?.tdsPsw).toBe('nova-senha');
    expect('tdsPsw' in (res.config as object)).toBe(false);
    expect((res.config as { hasTdsPsw: boolean }).hasTdsPsw).toBe(true);
  });

  it('POST com senha vazia mantém a salva (write-only)', () => {
    const { ctl, saved } = makeController({ ...BASE, tdsPsw: 'mantida' });
    ctl.saveConfig({ environmentId: 'P12_COMPILA', config: { tdsPsw: '' } });
    expect(saved()?.tdsPsw).toBe('mantida');
  });

  it('POST sem tdsPsw mantém a salva', () => {
    const { ctl, saved } = makeController({ ...BASE, tdsPsw: 'mantida' });
    ctl.saveConfig({
      environmentId: 'P12_COMPILA',
      config: { tdsUser: 'outro' },
    });
    expect(saved()?.tdsPsw).toBe('mantida');
    expect(saved()?.tdsUser).toBe('outro');
  });

  it('POST com "***" nunca apaga a salva', () => {
    const { ctl, saved } = makeController({ ...BASE, tdsPsw: 'mantida' });
    ctl.saveConfig({ environmentId: 'P12_COMPILA', config: { tdsPsw: '***' } });
    expect(saved()?.tdsPsw).toBe('mantida');
  });
});
