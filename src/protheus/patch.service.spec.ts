jest.mock('node:fs/promises', () => {
  const actual =
    jest.requireActual<typeof import('node:fs/promises')>('node:fs/promises');
  return { ...actual, cp: jest.fn(actual.cp) };
});

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { cp } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PatchService } from './patch.service';

const mockedCp = cp as jest.MockedFunction<typeof cp>;
function actualCp() {
  return jest.requireActual<typeof import('node:fs/promises')>(
    'node:fs/promises',
  ).cp;
}

describe('PatchService', () => {
  let base: string;
  let service: PatchService;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'paca-patch-test-'));
    service = new PatchService();
    service.backupBaseDir = join(base, 'backups');
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it('inspeciona um patch e mapeia bin\\ para a raiz do alvo', async () => {
    const patch = join(base, 'patch');
    const target = join(base, 'target');
    mkdirSync(join(patch, 'bin'), { recursive: true });
    mkdirSync(join(patch, 'bin', 'sub'), { recursive: true });
    writeFileSync(join(patch, 'bin', 'appserver.exe'), 'novo-exe');
    writeFileSync(join(patch, 'bin', 'sub', 'lib.dll'), 'nova-lib');
    writeFileSync(join(patch, 'bin', 'dominio.rpo'), 'rpo-novo');
    mkdirSync(target, { recursive: true });

    const result = await service.inspect(patch, target);

    expect(result.ok).toBe(true);
    expect(result.totalFiles).toBe(3);
    expect(result.files?.map((f) => f.relative).sort()).toEqual([
      'appserver.exe',
      'dominio.rpo',
      'sub\\lib.dll',
    ]);
  });

  it('marca willReplace apenas para arquivos que já existem no alvo', async () => {
    const patch = join(base, 'patch');
    const target = join(base, 'target');
    mkdirSync(join(patch, 'bin'), { recursive: true });
    mkdirSync(target, { recursive: true });
    writeFileSync(join(patch, 'bin', 'appserver.exe'), 'novo-exe');
    writeFileSync(join(patch, 'bin', 'dominio.rpo'), 'rpo-novo');
    writeFileSync(join(target, 'appserver.exe'), 'existente-exe');

    const result = await service.inspect(patch, target);
    const exe = result.files?.find((f) => f.relative === 'appserver.exe');
    const rpo = result.files?.find((f) => f.relative === 'dominio.rpo');

    expect(exe?.willReplace).toBe(true);
    expect(rpo?.willReplace).toBe(false);
  });

  it('aplica o patch fazendo backup do arquivo existente', async () => {
    const patch = join(base, 'patch');
    const target = join(base, 'target');
    mkdirSync(join(patch, 'bin'), { recursive: true });
    mkdirSync(target, { recursive: true });
    writeFileSync(join(patch, 'bin', 'appserver.exe'), 'NOVO');
    writeFileSync(join(target, 'appserver.exe'), 'ANTIGO');

    const result = await service.apply(patch, target);

    expect(result.ok).toBe(true);
    expect(readFileSync(join(target, 'appserver.exe'), 'utf8')).toBe('NOVO');
    expect(result.replaced).toEqual(['appserver.exe']);

    const backupExe = join(
      base,
      'backups',
      result.backupPath!.split('backups')[1],
      'appserver.exe',
    );
    expect(readFileSync(backupExe, 'utf8')).toBe('ANTIGO');
  });

  it('apply registra status/log/last-result para retomada', async () => {
    const patch = join(base, 'patch');
    const target = join(base, 'target');
    mkdirSync(join(patch, 'bin'), { recursive: true });
    mkdirSync(target, { recursive: true });
    writeFileSync(join(patch, 'bin', 'a.exe'), 'NOVO');

    expect(service.getPatchStatus()).toEqual({
      busy: false,
      kind: null,
      target: null,
    });

    const result = await service.apply(patch, target, 'applyRole');
    expect(result.ok).toBe(true);

    // lock liberado ao fim
    expect(service.getPatchStatus().busy).toBe(false);
    // último resultado guardado por alvo, com o kind informado
    const last = service.getLastPatchResult(target);
    expect(last).not.toBeNull();
    expect(last!.kind).toBe('applyRole');
    expect(last!.result.ok).toBe(true);
    // log da operação com início e conclusão
    const log = service.getPatchLog().log;
    expect(log).toContain('Iniciando aplicação');
    expect(log).toContain('Concluído');
  });

  it('não marca como substituído um arquivo cujo novo conteúdo falhou ao copiar', async () => {
    const patch = join(base, 'patch');
    const target = join(base, 'target');
    mkdirSync(join(patch, 'bin'), { recursive: true });
    mkdirSync(target, { recursive: true });
    writeFileSync(join(patch, 'bin', 'appserver.exe'), 'NOVO');
    writeFileSync(join(target, 'appserver.exe'), 'ANTIGO');

    // 1ª chamada a cp() = backup do arquivo existente (deixa passar);
    // 2ª chamada = cópia do novo conteúdo (simula arquivo travado).
    mockedCp.mockImplementationOnce(actualCp());
    mockedCp.mockImplementationOnce(() =>
      Promise.reject(new Error('EBUSY: arquivo em uso')),
    );

    const result = await service.apply(patch, target);

    expect(result.ok).toBe(false);
    expect(result.failed?.map((f) => f.relative)).toEqual(['appserver.exe']);
    expect(result.replaced).toEqual([]);
    expect(result.copied).toEqual([]);
    expect(readFileSync(join(target, 'appserver.exe'), 'utf8')).toBe('ANTIGO');
  });

  it('aplica arquivos novos sem substituição', async () => {
    const patch = join(base, 'patch');
    const target = join(base, 'target');
    mkdirSync(join(patch, 'bin'), { recursive: true });
    mkdirSync(target, { recursive: true });
    writeFileSync(join(patch, 'bin', 'dominio.rpo'), 'RPO');

    const result = await service.apply(patch, target);

    expect(result.ok).toBe(true);
    expect(result.replaced).toEqual([]);
    expect(result.copied).toEqual(['dominio.rpo']);
    expect(readFileSync(join(target, 'dominio.rpo'), 'utf8')).toBe('RPO');
  });

  it('inspeciona um patch de arquivo único (não pasta)', async () => {
    const patchFile = join(base, 'appserver.exe');
    const target = join(base, 'target');
    writeFileSync(patchFile, 'NOVO-EXE');
    mkdirSync(target, { recursive: true });

    const result = await service.inspect(patchFile, target);

    expect(result.ok).toBe(true);
    expect(result.totalFiles).toBe(1);
    expect(result.files?.[0].relative).toBe('appserver.exe');
    expect(result.files?.[0].willReplace).toBe(false);
  });

  it('aplica patch de arquivo único substituindo o existente com backup', async () => {
    const patchFile = join(base, 'appserver.exe');
    const target = join(base, 'target');
    writeFileSync(patchFile, 'NOVO-EXE');
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'appserver.exe'), 'ANTIGO-EXE');

    const result = await service.apply(patchFile, target);

    expect(result.ok).toBe(true);
    expect(readFileSync(join(target, 'appserver.exe'), 'utf8')).toBe(
      'NOVO-EXE',
    );
    expect(result.replaced).toEqual(['appserver.exe']);

    const backups = await service.listBackups();
    expect(backups.length).toBe(1);
    const restored = await service.restore(backups[0].path);
    expect(restored.ok).toBe(true);
    expect(readFileSync(join(target, 'appserver.exe'), 'utf8')).toBe(
      'ANTIGO-EXE',
    );
  });

  it('aplica patch de arquivo único novo sem substituição', async () => {
    const patchFile = join(base, 'dominio.rpo');
    const target = join(base, 'target');
    writeFileSync(patchFile, 'RPO-NOVO');
    mkdirSync(target, { recursive: true });

    const result = await service.apply(patchFile, target);

    expect(result.ok).toBe(true);
    expect(result.replaced).toEqual([]);
    expect(readFileSync(join(target, 'dominio.rpo'), 'utf8')).toBe('RPO-NOVO');
  });

  it('retorna ok=false quando o caminho do patch não existe', async () => {
    const result = await service.inspect(join(base, 'inexistente'));
    expect(result.ok).toBe(false);
    expect(result.error).toContain('não existe');
  });

  it('retorna ok=false para pasta de patch vazia', async () => {
    const patch = join(base, 'patch');
    mkdirSync(patch, { recursive: true });

    const result = await service.inspect(patch);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('Nenhum arquivo');
  });

  it('lista backups com metadados após aplicar', async () => {
    const patch = join(base, 'patch');
    const target = join(base, 'target');
    mkdirSync(join(patch, 'bin'), { recursive: true });
    mkdirSync(target, { recursive: true });
    writeFileSync(join(patch, 'bin', 'appserver.exe'), 'NOVO');
    writeFileSync(join(target, 'appserver.exe'), 'ANTIGO');

    const applied = await service.apply(patch, target);
    expect(applied.ok).toBe(true);

    const backups = await service.listBackups();
    expect(backups.length).toBe(1);
    expect(backups[0].targetPath).toBe(target);
    expect(backups[0].replacedCount).toBe(1);
    expect(backups[0].fileCount).toBe(1);
  });

  it('restaura arquivos substituídos e remove arquivos novos do patch', async () => {
    const patch = join(base, 'patch');
    const target = join(base, 'target');
    mkdirSync(join(patch, 'bin'), { recursive: true });
    mkdirSync(target, { recursive: true });
    writeFileSync(join(patch, 'bin', 'appserver.exe'), 'NOVO');
    writeFileSync(join(patch, 'bin', 'dominio.rpo'), 'RPO-NOVO');
    writeFileSync(join(target, 'appserver.exe'), 'ANTIGO');

    const applied = await service.apply(patch, target);
    expect(applied.ok).toBe(true);
    expect(readFileSync(join(target, 'dominio.rpo'), 'utf8')).toBe('RPO-NOVO');

    // o tempo passa: arquivo substituído muda de conteúdo
    writeFileSync(join(target, 'appserver.exe'), 'OUTRA-COISA');

    const backups = await service.listBackups();
    const result = await service.restore(backups[0].path);

    expect(result.ok).toBe(true);
    expect(readFileSync(join(target, 'appserver.exe'), 'utf8')).toBe('ANTIGO');
    expect(existsSync(join(target, 'dominio.rpo'))).toBe(false);
    expect(result.restored).toEqual(['appserver.exe']);
    expect(result.removed).toEqual(['dominio.rpo']);
  });

  it('recusa restaurar backup sem metadados', async () => {
    const orphan = join(base, 'backups', 'patch-1930-xyz');
    mkdirSync(orphan, { recursive: true });
    writeFileSync(join(orphan, 'appserver.exe'), 'dado');

    const result = await service.restore(orphan);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('sem metadados');
  });

  it('recusa restaurar backupPath fora da pasta de backups gerenciada', async () => {
    const target = join(base, 'target');
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'appserver.exe'), 'ARQUIVO-REAL');

    // pasta fora de service.backupBaseDir, com metadados forjados apontando
    // para um arquivo real do "target" — simula um backupPath manipulado.
    const outside = join(base, 'nao-e-um-backup');
    mkdirSync(outside, { recursive: true });
    writeFileSync(
      join(outside, 'paca-backup-info.json'),
      JSON.stringify({
        createdAt: new Date().toISOString(),
        patchPath: 'x',
        targetPath: target,
        replaced: [],
        copied: ['appserver.exe'],
      }),
    );

    const result = await service.restore(outside);

    expect(result.ok).toBe(false);
    expect(result.error).toContain('fora da pasta de backups');
    expect(readFileSync(join(target, 'appserver.exe'), 'utf8')).toBe(
      'ARQUIVO-REAL',
    );
  });
});
