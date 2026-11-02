import { ActivityService, describeBusy } from './activity.service';
import type { RpoDeployService } from './rpo-deploy.service';
import type { DictionaryService } from './dictionary.service';

function makeActivity(
  rpo: {
    envs?: string[];
    kinds?: Record<string, string>;
    since?: Record<string, string>;
  } = {},
  dictEnvs: string[] = [],
) {
  return new ActivityService(
    {
      getBusyEnvironments: () => rpo.envs ?? [],
      getBusyKinds: () => rpo.kinds ?? {},
      getBusySince: () => rpo.since ?? {},
    } as unknown as RpoDeployService,
    { getBusyEnvironments: () => dictEnvs } as unknown as DictionaryService,
  );
}

describe('ActivityService', () => {
  it('sem nada rodando: lista vazia', () => {
    expect(makeActivity().current()).toEqual([]);
  });

  it('traduz os locks do RPO e do dicionário para o nome que o operador conhece', () => {
    const a = makeActivity(
      {
        envs: ['appserver_exc'],
        kinds: { appserver_exc: 'deploy' },
        since: { appserver_exc: '2026-11-02T02:30:00.000Z' },
      },
      ['appserver_exc'],
    );
    const tasks = a.current();
    expect(tasks[0]).toMatchObject({
      kind: 'deploy',
      label: 'Aplicação de patch/fonte',
      environmentId: 'appserver_exc',
    });
    expect(tasks[1].label).toContain('dicionário');
  });

  it('track registra enquanto roda e libera sempre (mesmo se falhar)', async () => {
    const a = makeActivity();
    let during: string[] = [];
    await a.track('service', 'Reinício do serviço "X"', () => {
      during = a.current().map((t) => t.label);
      return Promise.resolve();
    });
    expect(during).toEqual(['Reinício do serviço "X"']);
    expect(a.current()).toEqual([]);
    await expect(
      a.track('service', 'Falha', () => Promise.reject(new Error('x'))),
    ).rejects.toThrow('x');
    expect(a.current()).toEqual([]);
  });

  it('begin/end para quem não cabe num callback (agendamento)', () => {
    const a = makeActivity();
    const end = a.begin('schedule', 'Agendamento #7', 'svc');
    expect(a.current()).toHaveLength(1);
    end();
    end();
    expect(a.current()).toEqual([]);
  });

  it('describeBusy diz qual tarefa está em execução, onde e desde quando', () => {
    const msg = describeBusy([
      {
        kind: 'deploy',
        label: 'Aplicação de patch/fonte',
        environmentId: 'appserver_exc',
        since: '2026-11-02T14:05:00.000Z',
      },
      { kind: 'service', label: 'Outra' },
    ]);
    expect(msg).toContain('Não é possível agora');
    expect(msg).toContain('"Aplicação de patch/fonte"');
    expect(msg).toContain('appserver_exc');
    expect(msg).toContain('e mais 1');
    expect(describeBusy([])).toBe('');
  });
});
