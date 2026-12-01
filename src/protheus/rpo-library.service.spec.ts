import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { EOL, tmpdir } from 'node:os';
import { join } from 'node:path';
import { RpoLibraryService, RPO_COPY_NAME_RE } from './rpo-library.service';

function setup(inUseName = 'apo_prod') {
  const base = mkdtempSync(join(tmpdir(), 'paca-lib-'));
  const root = join(base, 'apo');
  for (const n of ['apo_prod', 'apo_hml']) {
    mkdirSync(join(root, n), { recursive: true });
    writeFileSync(join(root, n, 'tttm120.rpo'), 'x'.repeat(100));
  }
  // pasta de versão do histórico: nunca é "ambiente"
  mkdirSync(join(root, 'apo_2026-08-19_1710'), { recursive: true });
  writeFileSync(join(root, 'apo_2026-08-19_1710', 'tttm120.rpo'), 'y');
  const inUse = join(root, inUseName);
  const rpo = {
    getConfig: jest.fn(() => ({ prodInis: ['C:/x/appserver.ini'], iniServices: {} })),
    getRpoSummary: jest.fn(async () => ({ folder: inUse })),
    discover: jest.fn(async () => ({
      distinct: [{ folder: inUse, inis: ['C:/x/appserver.ini'] }],
    })),
    isAnyBusy: jest.fn(() => false),
  };
  const audit = { record: jest.fn() };
  const svc = new RpoLibraryService(rpo as never, audit as never);
  return { svc, root, base, audit, rpo };
}

describe('RpoLibraryService', () => {
  it('valida nomes', () => {
    expect(RPO_COPY_NAME_RE.test('apo_teste')).toBe(true);
    expect(RPO_COPY_NAME_RE.test('a b')).toBe(false);
    expect(RPO_COPY_NAME_RE.test('../x')).toBe(false);
  });

  it('lista cópias, marca a em uso e ignora pasta de versão', async () => {
    const { svc, base } = setup();
    const lib = await svc.list('env');
    expect(lib.ok).toBe(true);
    expect(lib.items.map((i) => i.name)).toEqual(['apo_hml', 'apo_prod']);
    expect(lib.items.find((i) => i.name === 'apo_prod')?.inUse).toBe(true);
    expect(lib.items.find((i) => i.name === 'apo_hml')?.inUse).toBe(false);
    rmSync(base, { recursive: true, force: true });
  });

  it('clona, recusa nome repetido/inválido e audita', async () => {
    const { svc, root, base, audit } = setup();
    expect((await svc.clone('env', 'apo_prod', 'apo_copia')).ok).toBe(true);
    expect(existsSync(join(root, 'apo_copia', 'tttm120.rpo'))).toBe(true);
    expect((await svc.clone('env', 'apo_prod', 'APO_COPIA')).ok).toBe(false);
    expect((await svc.clone('env', 'apo_prod', '../fora')).ok).toBe(false);
    expect((await svc.clone('env', 'nao_existe', 'x1')).ok).toBe(false);
    expect(audit.record).toHaveBeenCalled();
    rmSync(base, { recursive: true, force: true });
  });

  it('renomeia e exclui só cópia fora de uso', async () => {
    const { svc, root, base } = setup();
    expect((await svc.rename('env', 'apo_prod', 'novo')).ok).toBe(false);
    expect((await svc.remove('env', 'apo_prod')).ok).toBe(false);
    expect((await svc.rename('env', 'apo_hml', 'apo_dev')).ok).toBe(true);
    expect(existsSync(join(root, 'apo_dev'))).toBe(true);
    expect((await svc.remove('env', 'apo_dev')).ok).toBe(true);
    expect(existsSync(join(root, 'apo_dev'))).toBe(false);
    rmSync(base, { recursive: true, force: true });
  });

  it('trata o RPO do compila como em uso (não renomeia nem exclui)', async () => {
    const { svc, rpo, root, base } = setup();
    const ini = join(base, 'compila.ini');
    writeFileSync(
      ini,
      ['[COMPILA]', 'SourcePath=' + join(root, 'apo_hml'), ''].join(EOL),
    );
    rpo.getConfig.mockReturnValue({
      prodInis: ['C:/x/appserver.ini'],
      iniServices: {},
      compilaIni: ini,
      compilaEnvironment: 'compila',
    });
    const lib = await svc.list('env');
    const hml = lib.items.find((i) => i.name === 'apo_hml');
    expect(hml?.inUse).toBe(true);
    expect(hml?.services).toContain('Compila');
    expect((await svc.remove('env', 'apo_hml')).ok).toBe(false);
    expect(existsSync(join(root, 'apo_hml'))).toBe(true);
    rmSync(base, { recursive: true, force: true });
  });

  it('recusa quando há operação de RPO em andamento', async () => {
    const { svc, rpo, base } = setup();
    rpo.isAnyBusy.mockReturnValue(true);
    expect((await svc.clone('env', 'apo_prod', 'abc')).ok).toBe(false);
    expect((await svc.remove('env', 'apo_hml')).ok).toBe(false);
    rmSync(base, { recursive: true, force: true });
  });
});
