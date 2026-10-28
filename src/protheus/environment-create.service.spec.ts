import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as iconv from 'iconv-lite';
import { EnvironmentCreateService } from './environment-create.service';
import { ScService } from './sc.service';
import { RpoDeployService } from './rpo-deploy.service';
import { AuditLogService } from '../persistence';

function makeService(scOverrides?: Partial<Record<string, jest.Mock>>) {
  const sc = {
    restart: jest.fn().mockResolvedValue({ found: true, state: 'RUNNING' }),
    ...scOverrides,
  } as unknown as ScService;
  // copyEffectiveRpoFiles real não toca em disco de verdade aqui: usa um
  // RpoDeployService com stub só desse método (lógica seletiva já coberta
  // no spec do RpoDeployService).
  const rpo = {
    copyEffectiveRpoFiles: jest.fn().mockResolvedValue(2),
  } as unknown as RpoDeployService;
  const audit = { record: jest.fn() } as unknown as AuditLogService;
  const service = new EnvironmentCreateService(sc, rpo, audit);
  return { service, sc, rpo, audit };
}

function writeIni(dir: string, sourceFolder: string): string {
  const iniPath = join(dir, 'appserver.ini');
  const content =
    '[Service]\r\nName=APPSERVER_TESTE\r\nDisplayName=Teste\r\n' +
    '[General]\r\nApp_Environment=P12_PROD\r\n' +
    `[P12_PROD]\r\nSourcePath=${sourceFolder}\r\nRpoCustom=${join(sourceFolder, 'custom.rpo')}\r\nPort=9001\r\n`;
  writeFileSync(iniPath, iconv.encode(content, 'cp1252'));
  return iniPath;
}

describe('EnvironmentCreateService', () => {
  let base: string;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'paca-envcreate-'));
    mkdirSync(join(base, 'rpo-src'), { recursive: true });
    writeFileSync(join(base, 'rpo-src', 'custom.rpo'), 'RPO');
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it('rejeita nome com espaço/minúscula com erro amigável', async () => {
    const { service } = makeService();
    const iniPath = writeIni(base, join(base, 'rpo-src'));
    await expect(
      service.create(
        { iniPath, baseSection: 'P12_PROD', newName: 'novo amb' },
        'tester',
      ),
    ).rejects.toThrow(/só letras maiúsculas/);
  });

  it('rejeita nome já existente (case-insensitive)', async () => {
    const { service } = makeService();
    const iniPath = writeIni(base, join(base, 'rpo-src'));
    await expect(
      service.create(
        { iniPath, baseSection: 'P12_PROD', newName: 'P12_PROD' },
        'tester',
      ),
    ).rejects.toThrow(/Já existe uma seção/);
  });

  it('rejeita seção base inexistente', async () => {
    const { service } = makeService();
    const iniPath = writeIni(base, join(base, 'rpo-src'));
    await expect(
      service.create(
        { iniPath, baseSection: 'INEXISTENTE', newName: 'P12_NOVO' },
        'tester',
      ),
    ).rejects.toThrow(/não encontrada/);
  });

  it('cria [newName] com SourcePath próprio, RpoCustom junto e restart do dono', async () => {
    const { service, sc, rpo, audit } = makeService();
    const iniPath = writeIni(base, join(base, 'rpo-src'));
    const result = await service.create(
      { iniPath, baseSection: 'P12_PROD', newName: 'P12_NOVO' },
      'tester',
    );
    expect(result.ok).toBe(true);
    expect(result.newName).toBe('P12_NOVO');
    expect(result.serviceName).toBe('APPSERVER_TESTE');
    expect(result.restarted).toBe(true);
    // Reaproveita copyRpoFiles (só efetivos).
    expect(rpo.copyEffectiveRpoFiles).toHaveBeenCalledWith(
      join(base, 'rpo-src'),
      expect.stringContaining('P12_NOVO'),
      expect.arrayContaining(['custom.rpo']),
    );
    // .ini em CP1252 contém a nova seção com SourcePath próprio.
    const raw = await readFile(iniPath);
    const text = iconv.decode(raw, 'cp1252');
    expect(text).toContain('[P12_NOVO]');
    expect(text).toContain(`SourcePath=${result.newFolder}`);
    expect(text).toContain(join(result.newFolder, 'custom.rpo'));
    // Restart do serviço dono + auditoria.
    expect(sc.restart).toHaveBeenCalledWith('APPSERVER_TESTE');
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        actor: 'tester',
        action: 'Criação de ambiente',
        result: 'success',
      }),
    );
  });

  it('lista seções candidatas com SourcePath', async () => {
    const { service } = makeService();
    const iniPath = writeIni(base, join(base, 'rpo-src'));
    const result = await service.listSections(iniPath);
    expect(result.serviceName).toBe('APPSERVER_TESTE');
    expect(result.sections).toEqual([
      expect.objectContaining({ name: 'P12_PROD' }),
    ]);
  });
});
