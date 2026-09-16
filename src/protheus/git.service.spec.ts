import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

jest.mock('node:child_process', () => ({
  execFile: jest.fn(),
}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { execFile } = require('node:child_process') as {
  execFile: jest.Mock;
};
import { GitService, GIT_NOT_INSTALLED_MSG } from './git.service';
import { AuditLogService, SettingsRepository } from '../persistence';

function makeSettings(initial?: Record<string, string>) {
  const map = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    get: (key: string) => map.get(key) ?? null,
    set: (key: string, value: string) => {
      map.set(key, value);
    },
    all: () => Object.fromEntries(map),
  } as unknown as SettingsRepository;
}

/** Responde ao execFile com callback no último argumento (padrão sc.service.spec). */
function replyWith(stdout: string) {
  execFile.mockImplementationOnce((...args: unknown[]) => {
    const callback = args[args.length - 1] as (
      err: Error | null,
      result?: { stdout: string; stderr: string },
    ) => void;
    callback(null, { stdout, stderr: '' });
    return {} as never;
  });
}

function replyError(message: string) {
  execFile.mockImplementationOnce((...args: unknown[]) => {
    const callback = args[args.length - 1] as (err: Error | null) => void;
    const error = Object.assign(new Error(message), { code: 'ENOENT' });
    callback(error);
    return {} as never;
  });
}

describe('GitService', () => {
  let base: string;
  let repoDir: string;
  let audit: { record: jest.Mock };

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'paca-git-test-'));
    repoDir = join(base, 'fontes');
    mkdirSync(repoDir, { recursive: true });
    audit = { record: jest.fn() };
    execFile.mockReset();
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  function makeService(settings: SettingsRepository) {
    return new GitService(settings, audit as unknown as AuditLogService);
  }

  it('pull lista arquivos do último commit e audita sucesso', async () => {
    const service = makeService(
      makeSettings({
        'git.repoUrl': 'https://exemplo/repo.git',
        'git.branch': 'main',
        'git.localPath': repoDir,
      }),
    );
    replyWith('git version 2.40.0');
    replyWith('Already up to date.');
    replyWith('fontes/a.prw\nfontes/b.prw\n');
    replyWith('abc1234');

    const result = await service.pull('tester');

    expect(result.ok).toBe(true);
    expect(result.files).toEqual(['fontes/a.prw', 'fontes/b.prw']);
    expect(result.commit).toBe('abc1234');
    expect(execFile).toHaveBeenCalledWith(
      'git',
      ['pull', 'origin', 'main'],
      expect.objectContaining({ cwd: repoDir }),
      expect.any(Function),
    );
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'Atualização Git', result: 'success' }),
    );
  });

  it('erro amigável quando o git não está instalado', async () => {
    const service = makeService(
      makeSettings({ 'git.localPath': repoDir }),
    );
    replyError('spawn git ENOENT');

    const result = await service.pull('tester');

    expect(result.ok).toBe(false);
    expect(result.error).toBe(GIT_NOT_INSTALLED_MSG);
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('rejeita pasta local inexistente antes de chamar o git pull', async () => {
    const service = makeService(
      makeSettings({ 'git.localPath': join(base, 'nao-existe') }),
    );
    replyWith('git version 2.40.0');

    const result = await service.pull('tester');

    expect(result.ok).toBe(false);
    expect(result.error).toContain('não existe');
    // só o --version rodou; nenhum pull
    expect(execFile).toHaveBeenCalledTimes(1);
  });

  it('salva e lê configurações no padrão SettingsRepository', () => {
    const service = makeService(makeSettings());
    const saved = service.saveSettings({
      repoUrl: 'https://exemplo/repo.git',
      branch: 'develop',
      localPath: repoDir,
    });
    expect(saved).toEqual({
      repoUrl: 'https://exemplo/repo.git',
      branch: 'develop',
      localPath: repoDir,
    });
    expect(service.getSettings()).toEqual(saved);
  });
});
