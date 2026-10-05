import { BadRequestException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { CompareController } from './compare.controller';
import type { RpoDeployService } from '../protheus/rpo-deploy.service';

function makeController(fake: Partial<RpoDeployService>) {
  return new CompareController(fake as RpoDeployService);
}

function memFile(name: string, content: string) {
  const buffer = Buffer.from(content, 'utf8');
  return {
    originalname: name,
    buffer,
    size: buffer.length,
  } as unknown as Express.Multer.File;
}

describe('CompareController', () => {
  it('GET last exige environmentId e devolve o resumo gravado', async () => {
    const applied = [
      { name: 'A.prw', sha256: 'abc', size: 10 },
      { name: 'B.prw', sha256: 'def', size: 20 },
    ];
    const ctl = makeController({
      getLastAppliedSources: () =>
        Promise.resolve({ stamp: '2026-09-10_1010', appliedSources: applied }),
    } as Partial<RpoDeployService>);

    await expect(ctl.last('')).rejects.toBeInstanceOf(BadRequestException);
    await expect(ctl.last(undefined)).rejects.toBeInstanceOf(
      BadRequestException,
    );

    const res = await ctl.last('ENV1');
    expect(res).toEqual({
      ok: true,
      environmentId: 'ENV1',
      stamp: '2026-09-10_1010',
      appliedSources: applied,
      count: 2,
    });
  });

  it('POST sources exige ambiente e arquivos, e hasheia o upload', async () => {
    const seen: Array<{ env: string; incoming: unknown[] }> = [];
    const ctl = makeController({
      compareSourceHashes: (env: string, incoming: unknown[]) => {
        seen.push({ env, incoming });
        return Promise.resolve({
          stamp: '2026-09-10_1010',
          hasBaseline: true,
          new: incoming,
          modified: [],
          unchanged: [],
        });
      },
    } as unknown as Partial<RpoDeployService>);

    await expect(
      ctl.compare({ files: [memFile('A.prw', 'x')] }, {}),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      ctl.compare({ files: [] }, { environmentId: 'ENV1' }),
    ).rejects.toBeInstanceOf(BadRequestException);

    const res = await ctl.compare(
      { files: [memFile('A.prw', 'conteudo')] },
      { environmentId: 'ENV1' },
    );
    expect(res.ok).toBe(true);
    expect(res.counts).toEqual({ new: 1, modified: 0, unchanged: 0 });
    expect(res.warning).toBeUndefined();
    expect(seen).toHaveLength(1);
    expect(seen[0].env).toBe('ENV1');
    const inc = seen[0].incoming[0] as {
      name: string;
      sha256: string;
      size: number;
    };
    expect(inc.name).toBe('A.prw');
    expect(inc.sha256).toBe(
      createHash('sha256').update('conteudo').digest('hex'),
    );
    expect(inc.size).toBe(Buffer.byteLength('conteudo'));
  });

  it('POST sources avisa quando não há base anterior (tudo novo)', async () => {
    const ctl = makeController({
      compareSourceHashes: () =>
        Promise.resolve({
          stamp: null,
          hasBaseline: false,
          new: [{ name: 'A.prw', sha256: 'x', size: 1 }],
          modified: [],
          unchanged: [],
        }),
    } as unknown as Partial<RpoDeployService>);

    const res = await ctl.compare(
      { files: [memFile('A.prw', 'x')] },
      { environmentId: 'ENV1' },
    );
    expect(res.hasBaseline).toBe(false);
    expect(res.warning).toMatch(/Nenhum deploy anterior/);
    expect(res.new).toHaveLength(1);
  });

  it('GET last-result exige environmentId e devolve a última comparação (retomada)', async () => {
    const ctl = makeController({});
    await expect(ctl.lastResult('')).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(await ctl.lastResult('ENV1')).toEqual({
      ok: true,
      environmentId: 'ENV1',
      last: null,
    });

    const compared = {
      stamp: '2026-09-10_1010',
      hasBaseline: true,
      new: [],
      modified: [],
      unchanged: [],
    };
    const ctl2 = makeController({
      compareSourceHashes: () => Promise.resolve(compared),
    } as unknown as Partial<RpoDeployService>);
    await ctl2.compare(
      { files: [memFile('A.prw', 'x')] },
      { environmentId: 'ENV1' },
    );
    const res = await ctl2.lastResult('ENV1');
    expect(res.ok).toBe(true);
    expect(res.last).toEqual(
      expect.objectContaining({
        result: expect.objectContaining({ ok: true }),
      }),
    );
  });
});
