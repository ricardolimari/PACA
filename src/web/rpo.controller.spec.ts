import { RpoController } from './rpo.controller';
import type {
  RpoDeployService,
  RpoConfig,
} from '../protheus/rpo-deploy.service';
import type { UpddistrPipelineService } from '../protheus/upddistr-pipeline.service';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import AdmZip from 'adm-zip';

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
  const upddistr = {
    defaultJobService: jest.fn(() => ''),
    resolveTarget: jest.fn(() => Promise.resolve({})),
    runAfterDeploy: jest.fn(() => Promise.resolve({ ok: true })),
  } as unknown as UpddistrPipelineService;
  return {
    ctl: new RpoController(rpo, upddistr),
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
    const res = ctl.saveConfig(undefined, {
      environmentId: 'P12_COMPILA',
      config: { tdsPsw: 'nova-senha' },
    });
    expect(saved()?.tdsPsw).toBe('nova-senha');
    expect('tdsPsw' in (res.config as object)).toBe(false);
    expect((res.config as { hasTdsPsw: boolean }).hasTdsPsw).toBe(true);
  });

  it('POST com senha vazia mantém a salva (write-only)', () => {
    const { ctl, saved } = makeController({ ...BASE, tdsPsw: 'mantida' });
    ctl.saveConfig(undefined, {
      environmentId: 'P12_COMPILA',
      config: { tdsPsw: '' },
    });
    expect(saved()?.tdsPsw).toBe('mantida');
  });

  it('POST sem tdsPsw mantém a salva', () => {
    const { ctl, saved } = makeController({ ...BASE, tdsPsw: 'mantida' });
    ctl.saveConfig(undefined, {
      environmentId: 'P12_COMPILA',
      config: { tdsUser: 'outro' },
    });
    expect(saved()?.tdsPsw).toBe('mantida');
    expect(saved()?.tdsUser).toBe('outro');
  });

  it('POST que esvazia o compila (service/ini/ambiente) é recusado e nada é gravado', () => {
    const { ctl, saved } = makeController({
      ...BASE,
      compilaEnvironment: 'COMPILA',
      prodServices: ['A', 'B'],
    });
    expect(() =>
      ctl.saveConfig(undefined, {
        environmentId: 'P12_COMPILA',
        config: {
          compilaService: '',
          compilaEnvironment: '',
          prodServices: [],
        },
      }),
    ).toThrow(/não pode ficar vazia/);
    expect(saved()).toBeNull();
    // trocar por outro valor não vazio continua valendo
    ctl.saveConfig(undefined, {
      environmentId: 'P12_COMPILA',
      config: { compilaService: 'OUTRO' },
    });
    expect(saved()?.compilaService).toBe('OUTRO');
  });

  it('POST com "***" nunca apaga a salva', () => {
    const { ctl, saved } = makeController({ ...BASE, tdsPsw: 'mantida' });
    ctl.saveConfig(undefined, {
      environmentId: 'P12_COMPILA',
      config: { tdsPsw: '***' },
    });
    expect(saved()?.tdsPsw).toBe('mantida');
  });
});

describe('RpoController.deploy — confirmação de sobrescrita de RPOs divergentes', () => {
  function makeDeployController(overrides: {
    discover?: () => unknown;
    deploy?: () => unknown;
  }) {
    const calls: Array<{ opts: Record<string, unknown> }> = [];
    const rpo = {
      getConfig: jest.fn(() => ({ ...BASE })),
      isAnyBusy: jest.fn(() => false),
      getClonePreview: jest.fn(() =>
        Promise.resolve({ needsConfirmation: false }),
      ),
      discover:
        overrides.discover ??
        jest.fn(() => ({
          ok: true,
          configured: true,
          distinct: [
            {
              folder: 'C:\\a\\rpo',
              hash: 'h1',
              inis: [],
              files: [],
              fallback: false,
            },
            {
              folder: 'C:\\b\\rpo',
              hash: 'h2',
              inis: [],
              files: [],
              fallback: false,
            },
          ],
          divergent: false,
          items: [],
        })),
      deploy:
        overrides.deploy ??
        jest.fn((_id: string, _p: string[], _a: string, opts: object) => {
          calls.push({ opts: opts as Record<string, unknown> });
          return Promise.resolve({ ok: true, folder: 'f', stamp: 's' });
        }),
    } as unknown as RpoDeployService;
    const upddistr = {
      defaultJobService: jest.fn(() => ''),
      resolveTarget: jest.fn(() => Promise.resolve({})),
      runAfterDeploy: jest.fn(() => Promise.resolve({ ok: true })),
    } as unknown as UpddistrPipelineService;
    return { ctl: new RpoController(rpo, upddistr), calls };
  }

  const validBody = {
    environmentId: 'P12_COMPILA',
    patchPath: 'C:\\uploads\\patch.ptm',
    description: 'deploy de teste',
  };

  it('com RPOs divergentes e sem confirmação: pede confirmação antes de iniciar', async () => {
    const { ctl, calls } = makeDeployController({
      discover: () =>
        Promise.resolve({
          ok: false,
          configured: true,
          distinct: [
            {
              folder: 'C:\\a\\rpo',
              hash: 'h1',
              inis: [],
              files: [],
              fallback: false,
            },
            {
              folder: 'C:\\b\\rpo',
              hash: 'h2',
              inis: [],
              files: [],
              fallback: false,
            },
          ],
          divergent: true,
          items: [
            {
              level: 'block',
              message:
                'Divergência detectada ... Detalhe por arquivo: custom.rpo: ...',
            },
          ],
        }),
    });

    const res = (await ctl.deploy({ ...validBody })) as {
      ok?: boolean;
      error?: string;
      requireConfirmation?: {
        type: string;
        folders?: string[];
        detail?: string;
      };
    };

    expect(res.ok).toBe(false);
    expect(res.requireConfirmation).toBeDefined();
    expect(res.requireConfirmation?.type).toBe('divergentRpo');
    expect(res.requireConfirmation?.folders).toEqual([
      'C:\\a\\rpo',
      'C:\\b\\rpo',
    ]);
    expect(res.requireConfirmation?.detail).toContain('Divergência');
    // nada foi iniciado
    expect(calls).toHaveLength(0);
  });

  it('com RPOs divergentes: a confirmação leva principal e destinos estruturados, e mantém folders/detail', async () => {
    const divergence = {
      principals: [{ folder: 'C:\\a\\rpo', services: ['appserver_teste'] }],
      targets: [
        {
          folder: 'C:\\b\\rpo',
          services: ['schedule_teste'],
          differing: [{ file: 'custom.rpo', state: 'diferente' as const }],
        },
      ],
    };
    const { ctl, calls } = makeDeployController({
      discover: () =>
        Promise.resolve({
          ok: false,
          configured: true,
          distinct: [
            {
              folder: 'C:\\a\\rpo',
              hash: 'h1',
              inis: [],
              files: [],
              fallback: false,
            },
            {
              folder: 'C:\\b\\rpo',
              hash: 'h2',
              inis: [],
              files: [],
              fallback: false,
            },
          ],
          divergent: true,
          items: [{ level: 'block', message: 'texto técnico custom.rpo: ...' }],
          divergence,
        }),
    });
    const res = (await ctl.deploy({ ...validBody })) as {
      requireConfirmation?: {
        type: string;
        folders?: string[];
        detail?: string;
        principals?: unknown;
        targets?: unknown;
      };
    };
    expect(res.requireConfirmation?.type).toBe('divergentRpo');
    expect(res.requireConfirmation?.principals).toEqual(divergence.principals);
    expect(res.requireConfirmation?.targets).toEqual(divergence.targets);
    expect(res.requireConfirmation?.folders).toEqual([
      'C:\\a\\rpo',
      'C:\\b\\rpo',
    ]);
    expect(res.requireConfirmation?.detail).toContain('texto técnico');
    expect(calls).toHaveLength(0);
  });

  it('applyOldProgram da requisição chega ao deploy (e só quando é booleano)', async () => {
    const on = makeDeployController({});
    await on.ctl.deploy({ ...validBody, applyOldProgram: true });
    expect(on.calls).toHaveLength(1);
    expect(on.calls[0].opts.applyOldProgram).toBe(true);

    const off = makeDeployController({});
    await off.ctl.deploy({ ...validBody, applyOldProgram: false });
    expect(off.calls[0].opts.applyOldProgram).toBe(false);

    // ausente ou lixo: undefined (segue a configuração salva)
    const none = makeDeployController({});
    await none.ctl.deploy({ ...validBody });
    expect(none.calls[0].opts.applyOldProgram).toBeUndefined();
    const junk = makeDeployController({});
    await junk.ctl.deploy({
      ...validBody,
      applyOldProgram: 'true' as unknown as boolean,
    });
    expect(junk.calls[0].opts.applyOldProgram).toBeUndefined();
  });

  it('sem divergência: inicia o deploy normalmente (sem requireConfirmation)', async () => {
    const { ctl, calls } = makeDeployController({});
    const res = await ctl.deploy({ ...validBody });
    expect(res.ok).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it('com confirmDivergentOverwrite=true a flag chega ao deploy mesmo com divergência', async () => {
    const { ctl, calls } = makeDeployController({
      discover: () =>
        Promise.resolve({
          ok: false,
          configured: true,
          distinct: [
            {
              folder: 'C:\\a\\rpo',
              hash: 'h1',
              inis: [],
              files: [],
              fallback: false,
            },
            {
              folder: 'C:\\b\\rpo',
              hash: 'h2',
              inis: [],
              files: [],
              fallback: false,
            },
          ],
          divergent: true,
          items: [{ level: 'block', message: 'Divergência detectada ...' }],
        }),
    });

    const res = (await ctl.deploy({
      ...validBody,
      confirmDivergentOverwrite: true,
    })) as { ok?: boolean };

    expect(res.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].opts['confirmDivergentOverwrite']).toBe(true);
  });
});

describe('RpoController.upload — dicionário (sx*.txt/*.unq e sdf/<país>/) em ZIP de pacote acumulado', () => {
  let base: string;
  let uploadDir: string;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'paca-rpo-ctl-test-'));
    uploadDir = join(base, 'uploads', 'test-uuid');
    mkdirSync(uploadDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  function fakeUploadFile(
    originalname: string,
    path: string,
    size = 1,
  ): Express.Multer.File {
    return {
      originalname,
      path,
      destination: uploadDir,
      size,
    } as unknown as Express.Multer.File;
  }

  function makeZip(
    name: string,
    entries: Array<[string, string]>,
  ): Express.Multer.File {
    const zip = new AdmZip();
    for (const [entryName, content] of entries) {
      zip.addFile(entryName, Buffer.from(content, 'utf8'));
    }
    const zipPath = join(base, name);
    zip.writeZip(zipPath);
    return fakeUploadFile(name, zipPath);
  }

  it('fonte/patch com espaço no nome é recusado no upload e o que já foi gravado é descartado', async () => {
    const { ctl } = makeController(null);
    const p = join(uploadDir, 'OGX009 NF.PRW');
    writeFileSync(p, 'User Function X()\r\nReturn\r\n');

    const res = await ctl.upload({
      files: [fakeUploadFile('OGX009 NF.PRW', p)],
    });

    expect(res.ok).toBe(false);
    expect((res as { error?: string }).error).toContain('OGX009 NF.PRW');
    expect((res as { error?: string }).error).toContain('OGX009_NF.PRW');
    expect(existsSync(uploadDir)).toBe(false);
  });

  it('tipo de arquivo fora de patch/fonte/ZIP (ex.: .exe) é recusado e descartado', async () => {
    const { ctl } = makeController(null);
    const p = join(uploadDir, 'malware.exe');
    writeFileSync(p, 'MZ');

    const res = await ctl.upload({ files: [fakeUploadFile('malware.exe', p)] });

    expect(res.ok).toBe(false);
    expect((res as { error?: string }).error).toContain('malware.exe');
    expect((res as { error?: string }).error).toContain('Tipo de arquivo');
    expect(existsSync(uploadDir)).toBe(false);
  });

  it('arquivo vazio é recusado e descartado', async () => {
    const { ctl } = makeController(null);
    const p = join(uploadDir, 'vazio.prw');
    writeFileSync(p, '');

    const res = await ctl.upload({
      files: [fakeUploadFile('vazio.prw', p, 0)],
    });

    expect(res.ok).toBe(false);
    expect((res as { error?: string }).error).toContain('vazio');
    expect(existsSync(uploadDir)).toBe(false);
  });

  it('ZIP com patch + dicionário: files só com o patch; dictFiles com país e path sob _dicionario', async () => {
    const { ctl } = makeController(null);
    const file = makeZip('pacote.zip', [
      ['patch.ptm', 'PATCH'],
      ['bra/sxsbra.txt', 'SXS'],
      ['bra/sx2.unq', 'UNQ'],
    ]);

    const res = await ctl.upload({ files: [file] });

    expect(res.ok).toBe(true);
    expect(res.files).toHaveLength(1);
    expect(res.files[0].entryName).toBe('patch.ptm');
    expect(res.paths).toEqual([join(uploadDir, 'patch.ptm')]);
    expect(res.dictFiles).toHaveLength(2);
    // AdmZip devolve as entradas ordenadas alfabeticamente — não assumir ordem
    expect(res.dictFiles.map((d) => d.entryName).sort()).toEqual([
      'bra/sx2.unq',
      'bra/sxsbra.txt',
    ]);
    expect(
      res.dictFiles.map((d) => ({
        country: d.country,
        fromZip: d.fromZip,
        zipName: d.zipName,
      })),
    ).toEqual([
      { country: 'bra', fromZip: true, zipName: 'pacote.zip' },
      { country: 'bra', fromZip: true, zipName: 'pacote.zip' },
    ]);
    // path real extraído no disco, preservando a subpasta do país
    const sxs = res.dictFiles.find((d) => d.entryName === 'bra/sxsbra.txt');
    expect(sxs?.path).toBe(join(uploadDir, '_dicionario', 'bra', 'sxsbra.txt'));
    expect(
      existsSync(join(uploadDir, '_dicionario', 'bra', 'sxsbra.txt')),
    ).toBe(true);
    expect(existsSync(join(uploadDir, '_dicionario', 'bra', 'sx2.unq'))).toBe(
      true,
    );
    // dicionário nunca é patch nem fonte: fora de files e de paths
    for (const p of res.paths) {
      expect(p.includes('_dicionario')).toBe(false);
    }
  });

  it('ZIP só com dicionário: resposta ok com dictFiles preenchido e paths vazio', async () => {
    const { ctl } = makeController(null);
    const file = makeZip('so-dicionario.zip', [['bra/sxsbra.txt', 'SXS']]);

    const res = await ctl.upload({ files: [file] });

    expect(res.ok).toBe(true);
    expect(res.files).toEqual([]);
    expect(res.paths).toEqual([]);
    expect(res.dictFiles).toHaveLength(1);
    expect(res.dictFiles[0].country).toBe('bra');
    expect(
      existsSync(join(uploadDir, '_dicionario', 'bra', 'sxsbra.txt')),
    ).toBe(true);
  });

  it('Arquivo solto de dicionário (sxsbra.txt) vai para dictFiles, fora de files/paths', async () => {
    const { ctl } = makeController(null);
    const destPath = join(uploadDir, 'sxsbra.txt');
    writeFileSync(destPath, 'SXS');

    const res = await ctl.upload({
      files: [fakeUploadFile('sxsbra.txt', destPath, 3)],
    });

    expect(res.ok).toBe(true);
    expect(res.files).toEqual([]);
    expect(res.paths).toEqual([]);
    expect(res.dictFiles).toHaveLength(1);
    expect(res.dictFiles[0].fromZip).toBe(false);
    expect(res.dictFiles[0].path).toBe(destPath);
    expect(res.dictFiles[0].country).toBe('(raiz)');
  });

  it('ZIP acumulado real (sdf/<país>/): files só com o patch; dictFiles com sdfbra/hlpdf por país, country correto e nada de sdf em paths', async () => {
    const { ctl } = makeController(null);
    const file = makeZip('acumulado.zip', [
      ['expedicao.ptm', 'PATCH'],
      ['sdf/bra/sdfbra.txt', 'SDFBRA'],
      ['sdf/bra/hlpdfpor.txt', 'HLPDFPOR'],
      ['sdf/arg/sdfarg.txt', 'SDFARG'],
    ]);

    const res = await ctl.upload({ files: [file] });

    expect(res.ok).toBe(true);
    // files/paths só com o patch — dicionário sdf/ nunca é patch/fonte
    expect(res.files).toHaveLength(1);
    expect(res.files[0].entryName).toBe('expedicao.ptm');
    expect(res.paths).toEqual([join(uploadDir, 'expedicao.ptm')]);
    for (const f of res.files) {
      expect(/^sdf[\\/]/i.test(f.entryName)).toBe(false);
    }
    for (const p of res.paths) {
      expect(p.includes('_dicionario')).toBe(false);
      expect(/[\\/]sdf[\\/]/.test(p)).toBe(false);
    }
    // dictFiles: todo o conteúdo da pasta de cada país
    expect(res.dictFiles).toHaveLength(3);
    const byEntry = new Map(res.dictFiles.map((d) => [d.entryName, d]));
    expect(byEntry.get('sdf/bra/sdfbra.txt')?.country).toBe('bra');
    expect(byEntry.get('sdf/bra/hlpdfpor.txt')?.country).toBe('bra');
    expect(byEntry.get('sdf/arg/sdfarg.txt')?.country).toBe('arg');
    // extraído preservando sdf/<país>/ sob _dicionario, path aponta para lá
    const sdfbra = byEntry.get('sdf/bra/sdfbra.txt');
    expect(sdfbra?.path).toBe(
      join(uploadDir, '_dicionario', 'sdf', 'bra', 'sdfbra.txt'),
    );
    expect(sdfbra?.fromZip).toBe(true);
    expect(sdfbra?.zipName).toBe('acumulado.zip');
    expect(
      existsSync(join(uploadDir, '_dicionario', 'sdf', 'bra', 'sdfbra.txt')),
    ).toBe(true);
    expect(
      existsSync(join(uploadDir, '_dicionario', 'sdf', 'bra', 'hlpdfpor.txt')),
    ).toBe(true);
    expect(
      existsSync(join(uploadDir, '_dicionario', 'sdf', 'arg', 'sdfarg.txt')),
    ).toBe(true);
  });

  it('ZIP só com dicionário sdf/ (sem patch): ok com dictFiles preenchido e paths vazio', async () => {
    const { ctl } = makeController(null);
    const file = makeZip('so-sdf.zip', [
      ['sdf/bra/sdfbra.txt', 'SDFBRA'],
      ['sdf/bra/hlpdfpor.txt', 'HLPDFPOR'],
    ]);

    const res = await ctl.upload({ files: [file] });

    expect(res.ok).toBe(true);
    expect(res.files).toEqual([]);
    expect(res.paths).toEqual([]);
    expect(res.dictFiles).toHaveLength(2);
    expect(res.dictFiles.map((d) => d.country)).toEqual(['bra', 'bra']);
    expect(
      existsSync(join(uploadDir, '_dicionario', 'sdf', 'bra', 'sdfbra.txt')),
    ).toBe(true);
    expect(
      existsSync(join(uploadDir, '_dicionario', 'sdf', 'bra', 'hlpdfpor.txt')),
    ).toBe(true);
  });
});
