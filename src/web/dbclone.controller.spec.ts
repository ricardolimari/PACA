import { DbcloneController } from './dbclone.controller';
import type { DbCloneService } from '../protheus/db-clone.service';
import type { SettingsRepository } from '../persistence';

function makeController(
  saved: Record<string, string>,
  listResult: string[] | Error = ['A', 'B'],
) {
  const seen: unknown[] = [];
  const dbclone = {
    listDatabases: jest.fn(async (creds: unknown) => {
      seen.push(creds);
      if (listResult instanceof Error) throw listResult;
      return listResult;
    }),
  } as unknown as DbCloneService & { listDatabases: jest.Mock };
  const settings = {
    get: (key: string) => saved[key] ?? null,
  } as unknown as SettingsRepository;
  return {
    ctl: new DbcloneController(dbclone, settings),
    seen,
  };
}

describe('DbcloneController creds (explícita ou salva)', () => {
  it('usa a salva em Configurações quando a chamada não traz nada', async () => {
    const { ctl, seen } = makeController({
      'dbclone.host': 'srv',
      'dbclone.port': '1433',
      'dbclone.user': 'sa',
      'dbclone.password': 'pw',
    });
    const res = await ctl.databases(undefined, undefined, undefined, undefined);
    expect(res).toEqual({ ok: true, databases: ['A', 'B'] });
    expect(seen[0]).toEqual({
      host: 'srv',
      port: 1433,
      user: 'sa',
      password: 'pw',
    });
  });

  it('explícita vence a salva', async () => {
    const { ctl, seen } = makeController({
      'dbclone.host': 'srv',
      'dbclone.user': 'sa',
      'dbclone.password': 'pw',
    });
    await ctl.databases('outro', undefined, undefined, undefined);
    expect(seen[0]).toMatchObject({ host: 'outro', user: 'sa' });
  });

  it('sem nada configurado orienta para Configurações', async () => {
    const { ctl } = makeController({});
    await expect(
      ctl.databases(undefined, undefined, undefined, undefined),
    ).rejects.toThrow(/Configurações/);
  });
});
