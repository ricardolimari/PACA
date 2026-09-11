import { BadRequestException } from '@nestjs/common';
import { IniController } from './ini.controller';
import type { IniEditService } from '../protheus/ini-edit.service';
import type { ProtheusDiscoveryService } from '../protheus/discovery.service';

function makeController(
  iniEdit: Partial<IniEditService>,
  discovery?: Partial<ProtheusDiscoveryService>,
) {
  return new IniController(
    iniEdit as IniEditService,
    (discovery ?? {}) as ProtheusDiscoveryService,
  );
}

describe('IniController', () => {
  it('GET list exige path e devolve arquivos com contagem', async () => {
    const ctl = makeController(
      {},
      { listIniFiles: () => Promise.resolve(['C:\\bin\\a.ini']) },
    );
    await expect(ctl.list('')).rejects.toBeInstanceOf(BadRequestException);
    await expect(ctl.list(undefined)).rejects.toBeInstanceOf(BadRequestException);
    const res = await ctl.list('C:\\bin');
    expect(res).toEqual({
      ok: true,
      path: 'C:\\bin',
      count: 1,
      files: ['C:\\bin\\a.ini'],
    });
  });

  it('GET content exige path e repassa a leitura', async () => {
    const ctl = makeController({
      readContent: (p: string) => Promise.resolve({ path: p, content: '[A]\n' }),
    });
    await expect(ctl.content('  ')).rejects.toBeInstanceOf(BadRequestException);
    const res = await ctl.content('C:\\x\\appserver.ini');
    expect(res).toEqual({
      ok: true,
      path: 'C:\\x\\appserver.ini',
      content: '[A]\n',
    });
  });

  it('PUT content/batch delegam ao serviço com o autor da requisição', async () => {
    const seen: Array<{ path: string; actor: string }> = [];
    const ctl = makeController({
      writeContent: (path: string, content: string, actor: string) => {
        seen.push({ path, actor });
        return Promise.resolve({ ok: true as const, path, backupPath: 'b.bak' });
      },
      writeBatch: (files: unknown, actor: string) =>
        Promise.resolve({
          ok: true as const,
          count: (files as unknown[]).length,
          paths: [],
          backups: [],
        }),
    });
    const req = { user: { username: 'carla' } } as unknown as Parameters<
      typeof ctl.write
    >[1];
    await ctl.write({ path: 'C:\\x\\a.ini', content: '[A]\n' }, req);
    expect(seen).toEqual([{ path: 'C:\\x\\a.ini', actor: 'carla' }]);
    const batch = await ctl.batch(
      { files: [{ path: 'C:\\x\\a.ini', content: '[A]\n' }] },
      req,
    );
    expect(batch.count).toBe(1);
  });

  it('POST diff exige a e b e devolve as linhas', async () => {
    const ctl = makeController({
      diffInputs: () => Promise.resolve([{ line: 1, type: 'same', a: 'x', b: 'x' }]),
    });
    await expect(ctl.diff({})).rejects.toBeInstanceOf(BadRequestException);
    const res = await ctl.diff({ a: 'x', b: 'x' });
    expect(res).toEqual({
      ok: true,
      count: 1,
      rows: [{ line: 1, type: 'same', a: 'x', b: 'x' }],
    });
  });
});
