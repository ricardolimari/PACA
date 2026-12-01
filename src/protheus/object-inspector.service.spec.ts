import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import {
  ObjectInspectorService,
  parseInspectorObject,
  parseInspectorFunction,
} from './object-inspector.service';
import type { RpoDeployService } from './rpo-deploy.service';
import { explainInspectorError } from '../web/objects.controller';

jest.mock('node:fs', () => ({
  ...jest.requireActual<typeof import('node:fs')>('node:fs'),
  existsSync: jest.fn(),
  mkdirSync: jest.fn(),
}));

jest.mock('node:child_process', () => ({
  ...jest.requireActual<typeof import('node:child_process')>(
    'node:child_process',
  ),
  spawn: jest.fn(),
}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { spawn } = require('node:child_process') as { spawn: jest.Mock };

/** advpls de mentira: responde `initialize` na hora e conta quantas vezes foi encerrado. */
function fakeAdvpls() {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stdin: { write: (s: string) => void };
    kill: jest.Mock;
  };
  child.stdout = new EventEmitter();
  child.kill = jest.fn(() => child.emit('exit', 1));
  child.stdin = {
    write: (s: string) => {
      const msg = JSON.parse(s.slice(s.indexOf('\r\n\r\n') + 4)) as {
        id?: number;
        method: string;
      };
      if (msg.id === undefined) return;
      const body = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} });
      setImmediate(() =>
        child.stdout.emit(
          'data',
          Buffer.from(`Content-Length: ${body.length}\r\n\r\n${body}`),
        ),
      );
    },
  };
  return child;
}

const flush = () => new Promise((r) => setImmediate(r));

const conn = {
  server: 'localhost:1234',
  environment: 'LIMA',
  user: 'u',
  psw: 'p',
};

function makeService() {
  const rpo = {
    getCompilaConnection: jest.fn().mockResolvedValue(conn),
  } as unknown as RpoDeployService;
  const service = new ObjectInspectorService(rpo);
  const fetchObjects = jest.fn().mockResolvedValue([
    {
      name: 'MATA010.PRX',
      date: '23/06/2026 13:45:09',
      srcStatus: 'P',
      rpoStatus: 'D',
    },
  ]);
  service.fetchObjects = fetchObjects;
  return { service, rpo, fetchObjects };
}

describe('parseInspectorObject', () => {
  it('separa nome, data e os dois status', () => {
    expect(parseInspectorObject('1.BMP (19/05/2024 01:38:56) PD')).toEqual({
      name: '1.BMP',
      date: '19/05/2024 01:38:56',
      srcStatus: 'P',
      rpoStatus: 'D',
    });
  });

  it('aceita parênteses no nome e status customizado', () => {
    expect(
      parseInspectorObject('MEU (V2).PRW (01/01/2026 10:00:00) CD'),
    ).toEqual({
      name: 'MEU (V2).PRW',
      date: '01/01/2026 10:00:00',
      srcStatus: 'C',
      rpoStatus: 'D',
    });
  });

  it('ignora linha fora do padrão', () => {
    expect(parseInspectorObject('lixo')).toBeNull();
  });
});

describe('ObjectInspectorService', () => {
  beforeEach(() => (existsSync as jest.Mock).mockReturnValue(true));

  it('lista e reaproveita o cache até pedir atualização', async () => {
    const { service, fetchObjects } = makeService();
    const first = await service.list('env1');
    const second = await service.list('env1');
    expect(first.fromCache).toBe(false);
    expect(second.fromCache).toBe(true);
    expect(second.total).toBe(1);
    expect(fetchObjects).toHaveBeenCalledTimes(1);
    await service.list('env1', { refresh: true });
    expect(fetchObjects).toHaveBeenCalledTimes(2);
  });

  it('pedidos simultâneos do mesmo ambiente compartilham uma conexão', async () => {
    const { service, fetchObjects } = makeService();
    await Promise.all([service.list('env1'), service.list('env1')]);
    expect(fetchObjects).toHaveBeenCalledTimes(1);
  });

  it('cache separa objetos TRES e invalidate() esquece o ambiente', async () => {
    const { service, fetchObjects } = makeService();
    await service.list('env1');
    await service.list('env1', { includeTres: true });
    expect(fetchObjects).toHaveBeenCalledTimes(2);
    service.invalidate('env1');
    await service.list('env1');
    expect(fetchObjects).toHaveBeenCalledTimes(3);
  });

  it('com deploy em andamento o Inspetor lista normalmente; se falhar, acrescenta a dica do reinício', async () => {
    const rpo = {
      getCompilaConnection: jest.fn().mockResolvedValue(conn),
      isBusy: jest.fn().mockReturnValue(true),
    } as unknown as RpoDeployService;
    const service = new ObjectInspectorService(rpo);
    const fetchObjects = jest
      .fn()
      .mockResolvedValueOnce([
        { name: 'A.PRW', date: '', srcStatus: 'P', rpoStatus: 'D' },
      ])
      .mockRejectedValueOnce(new Error('advpls não respondeu a "x" a tempo.'));
    service.fetchObjects = fetchObjects;
    await expect(service.list('env1')).resolves.toMatchObject({ total: 1 });
    await expect(service.list('env1', { refresh: true })).rejects.toThrow(
      /compila pode estar reiniciando/,
    );
  });

  it('lista vazia (appserver ainda carregando o RPO) não fica em cache', async () => {
    const { service, fetchObjects } = makeService();
    fetchObjects.mockResolvedValue([]);
    await service.list('env1');
    await service.list('env1');
    expect(fetchObjects).toHaveBeenCalledTimes(2);
  });

  it('deploy/rollback (rpoChanged) descarta a lista guardada daquele ambiente, e só dele', async () => {
    const rpo = {
      getCompilaConnection: jest.fn().mockResolvedValue(conn),
      rpoChanged: new EventEmitter(),
    } as unknown as RpoDeployService;
    const service = new ObjectInspectorService(rpo);
    const fetchObjects = jest
      .fn()
      .mockResolvedValue([
        { name: 'A.PRW', date: '', srcStatus: 'P', rpoStatus: 'D' },
      ]);
    service.fetchObjects = fetchObjects;
    await service.list('env1');
    await service.list('env2');
    expect(fetchObjects).toHaveBeenCalledTimes(2);
    rpo.rpoChanged.emit('changed', 'env1');
    await service.list('env1');
    await service.list('env2');
    expect(fetchObjects).toHaveBeenCalledTimes(3);
  });

  it('deploy (rpoChanged) troca o advpls pela reserva já inicializada, sem esperar uma partida nova', async () => {
    const children: ReturnType<typeof fakeAdvpls>[] = [];
    spawn.mockImplementation(() => {
      const c = fakeAdvpls();
      children.push(c);
      return c;
    });
    const rpo = {
      getCompilaConnection: jest.fn().mockResolvedValue(conn),
      getLastRpoEnvironmentId: jest.fn().mockReturnValue(undefined),
      rpoChanged: new EventEmitter(),
    } as unknown as RpoDeployService;
    const service = new ObjectInspectorService(rpo);
    try {
      await service.warm();
      await flush();
      await flush();
      // Principal + reserva, ambos já inicializados.
      expect(children).toHaveLength(2);
      rpo.rpoChanged.emit('changed', 'env1');
      // O principal antigo foi encerrado; a reserva assumiu (nenhum spawn a mais até aqui).
      expect(children[0].kill).toHaveBeenCalled();
      expect(children[1].kill).not.toHaveBeenCalled();
      const promoted = (service as unknown as { session: { client: unknown } })
        .session;
      expect(promoted).not.toBeNull();
      await flush();
      await flush();
      // E uma reserva nova já começou a subir para a próxima troca.
      expect(children).toHaveLength(3);
      expect(children[2].kill).not.toHaveBeenCalled();
    } finally {
      service.onModuleDestroy();
      spawn.mockReset();
    }
    expect(children.every((c) => c.kill.mock.calls.length > 0)).toBe(true);
  });

  it('avisa quando o advpls 2.1 não está na instalação', async () => {
    (existsSync as jest.Mock).mockReturnValue(false);
    const { service, fetchObjects } = makeService();
    await expect(service.list('env1')).rejects.toThrow(
      /Compilador do Inspetor/,
    );
    expect(fetchObjects).not.toHaveBeenCalled();
  });
});

describe('explainInspectorError', () => {
  it('traduz senha TDS recusada', () => {
    expect(explainInspectorError('MS_DBGPSWADM exec FAILED')).toMatch(
      /recusou o usuário\/senha TDS/,
    );
  });

  it('mantém as demais mensagens', () => {
    expect(explainInspectorError('algo raro')).toBe('algo raro');
  });
});

describe('parseInspectorFunction', () => {
  it('separa função, fonte e linha quando o texto traz o arquivo', () => {
    expect(parseInspectorFunction('U_MEUPRG MEUPRG.PRW 123')).toMatchObject({
      name: 'U_MEUPRG',
      source: 'MEUPRG.PRW',
      line: 123,
    });
    expect(parseInspectorFunction('MATA010 (MATA010.PRX:45)')).toMatchObject({
      name: 'MATA010',
      source: 'MATA010.PRX',
      line: 45,
    });
  });

  it('sem fonte no texto: só o nome, e o texto original é mantido', () => {
    const f = parseInspectorFunction('  MATA010  ');
    expect(f).toEqual({
      name: 'MATA010',
      source: '',
      line: null,
      raw: 'MATA010',
    });
  });

  it('linha vazia = null', () => {
    expect(parseInspectorFunction('   ')).toBeNull();
  });
});
