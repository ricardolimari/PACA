import {
  ScService,
  parseScQcBinaryPath,
  parseScQueryEx,
  stuckContext,
} from './sc.service';

jest.mock('node:child_process', () => ({
  execFile: jest.fn(),
}));

import { execFile } from 'node:child_process';
import type { ExecFileException } from 'node:child_process';

const mockedExecFile = execFile as jest.MockedFunction<typeof execFile>;

function makeSc() {
  return new ScService();
}

function resolveWith(stdout: string) {
  mockedExecFile.mockImplementationOnce((...args: unknown[]) => {
    const callback = args[args.length - 1] as (
      err: Error | null,
      result?: { stdout: string; stderr: string },
    ) => void;
    callback(null, { stdout, stderr: '' });
    return {} as never;
  });
}

function rejectWith(code: number) {
  mockedExecFile.mockImplementationOnce((...args: unknown[]) => {
    const callback = args[args.length - 1] as (err: Error | null) => void;
    const error = new Error(`sc retornou ${code}`) as ExecFileException;
    error.code = code;
    callback(error);
    return {} as never;
  });
}

describe('ScService.parseState', () => {
  const service = new ScService();

  it('reconhece RUNNING pelo código numérico', () => {
    const out = [
      'SERVICE_NAME: appserver',
      '        TYPE               : 10  WIN32_OWN_PROCESS',
      '        STATE              : 4  RUNNING',
      '        WIN32_EXIT_CODE    : 0  (0x0)',
    ].join('\r\n');
    expect(service.parseState(out)).toBe('RUNNING');
  });

  it('reconhece STOPPED pelo código numérico', () => {
    const out = 'STATE              : 1  STOPPED';
    expect(service.parseState(out)).toBe('STOPPED');
  });

  it('reconhece por palavra quando não há código', () => {
    const out = 'STATE : RUNNING';
    expect(service.parseState(out)).toBe('RUNNING');
  });

  it('reconhece estado em Windows localizado (pt-BR)', () => {
    const out = [
      'NOME_DO_SERVICO: Spooler',
      '    TIPO                       : 110  WIN32_OWN_PROCESS  (interactive)',
      '    ESTADO                     : 4  RUNNING',
      '    CODIGO_DE_SAIDA_DO_WIN32   : 0  (0x0)',
    ].join('\r\n');
    expect(service.parseState(out)).toBe('RUNNING');
  });

  it('não confunde outras linhas numéricas', () => {
    const out = [
      '    TIPO    : 110  WIN32_OWN_PROCESS',
      '    ESTADO  : 1  STOPPED',
      '    SAIDA   : 0  (0x0)',
    ].join('\r\n');
    expect(service.parseState(out)).toBe('STOPPED');
  });

  it('retorna UNKNOWN para saída inválida', () => {
    expect(service.parseState('qualquer coisa')).toBe('UNKNOWN');
    expect(service.parseState('')).toBe('UNKNOWN');
  });
});

describe('ScService actions', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    mockedExecFile.mockReset();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('start: dispara sc start e aguarda RUNNING', async () => {
    const service = makeSc();
    resolveWith(
      'SERVICE_NAME: appserver\n        STATE              : 2  START_PENDING',
    );
    resolveWith('STATE              : 4  RUNNING');

    const promise = service.start('appserver');
    await jest.runAllTimersAsync();
    const result = await promise;

    expect(result).toEqual({ found: true, state: 'RUNNING' });
    expect(mockedExecFile).toHaveBeenCalledWith(
      'sc.exe',
      ['start', 'appserver'],
      expect.anything(),
    );
  });

  it('start: código 1056 (já em execução) é tratado como sucesso', async () => {
    const service = makeSc();
    rejectWith(1056);
    resolveWith('STATE              : 4  RUNNING');

    const promise = service.start('appserver');
    await jest.runAllTimersAsync();
    const result = await promise;

    expect(result.state).toBe('RUNNING');
  });

  it('start: 1056 marca already=true (nada mudou)', async () => {
    const service = makeSc();
    rejectWith(1056);
    resolveWith('STATE              : 4  RUNNING');

    const promise = service.start('appserver');
    await jest.runAllTimersAsync();
    const result = await promise;

    expect(result).toEqual({ found: true, state: 'RUNNING', already: true });
  });

  it('start: sem 1056 não marca already', async () => {
    const service = makeSc();
    resolveWith(
      'SERVICE_NAME: appserver\n        STATE              : 2  START_PENDING',
    );
    resolveWith('STATE              : 4  RUNNING');

    const promise = service.start('appserver');
    await jest.runAllTimersAsync();
    const result = await promise;

    expect(result).toEqual({ found: true, state: 'RUNNING' });
  });

  it('stop: código 1062 (já parado) é tratado como sucesso', async () => {
    const service = makeSc();
    rejectWith(1062);
    resolveWith('STATE              : 1  STOPPED');

    const promise = service.stop('appserver');
    await jest.runAllTimersAsync();
    const result = await promise;

    expect(result.state).toBe('STOPPED');
  });

  it('stop: 1062 marca already=true (nada mudou)', async () => {
    const service = makeSc();
    rejectWith(1062);
    resolveWith('STATE              : 1  STOPPED');

    const promise = service.stop('appserver');
    await jest.runAllTimersAsync();
    const result = await promise;

    expect(result).toEqual({ found: true, state: 'STOPPED', already: true });
  });

  it('start: erro inesperado é propagado', async () => {
    const service = makeSc();
    rejectWith(5);

    await expect(service.start('appserver')).rejects.toThrow();
  });

  it('stop: serviço não encontrado não fica esperando indefinidamente', async () => {
    const service = makeSc();
    rejectWith(1062);
    rejectWith(1060); // serviço não existe

    const promise = service.stop('nao-existe');
    await jest.runAllTimersAsync();
    const result = await promise;

    expect(result).toEqual({ found: false, state: 'UNKNOWN' });
  });
});

describe('parseScQcBinaryPath (independe do idioma do Windows)', () => {
  const EN = [
    '[SC] QueryServiceConfig SUCCESS',
    '',
    'SERVICE_NAME: dbaccess',
    '        TYPE               : 10  WIN32_OWN_PROCESS',
    '        START_TYPE         : 3   DEMAND_START',
    '        ERROR_CONTROL      : 1   NORMAL',
    '        BINARY_PATH_NAME   : C:/TOTVS/DBAccess/dbaccess64.exe',
    '        DISPLAY_NAME       : 01 - TOTVS | DBAccess',
  ].join('\r\n');
  // saída real do Windows em pt-BR: rótulo traduzido
  const PT = [
    '[SC] QueryServiceConfig \u00CAXITO',
    '',
    'NOME_DO_SERVI\u00C7O: dbaccess',
    '    TIPO                       : 10  WIN32_OWN_PROCESS',
    '    TIPO_DE_IN\u00CDCIO             : 3   DEMAND_START',
    '    CONTROLE_DE_ERRO           : 1   NORMAL',
    '    NOME_DO_CAMINHO_BIN\u00C1RIO    : "C:/TOTVS/appserver/appserver.exe" -service',
    '    GRUPO_DE_ORDEM_DE_CARREG.  : ',
  ].join('\r\n');

  it('inglês: rótulo BINARY_PATH_NAME', () => {
    expect(parseScQcBinaryPath(EN)).toBe('C:/TOTVS/DBAccess/dbaccess64.exe');
  });

  it('pt-BR: NOME_DO_CAMINHO_BINÁRIO, com aspas e argumentos preservados para o extrator', () => {
    expect(parseScQcBinaryPath(PT)).toBe(
      '"C:/TOTVS/appserver/appserver.exe" -service',
    );
  });

  it('rótulo desconhecido (outro idioma): usa a linha cujo valor é um executável', () => {
    const out = [
      '[SC] OK',
      'NOM_SERVICE: x',
      '  TYPE_X : 10',
      '  CHEMIN_BINAIRE : C:/Apps/x/svc.exe',
    ].join('\n');
    expect(parseScQcBinaryPath(out)).toBe('C:/Apps/x/svc.exe');
  });

  it('serviço inexistente / saída vazia: null', () => {
    expect(parseScQcBinaryPath('')).toBeNull();
    expect(parseScQcBinaryPath('[SC] OpenService FAILED 1060')).toBeNull();
  });
});

describe('describeScFailure', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { describeScFailure } = require('./sc.service') as {
    describeScFailure: (s: string, a: string, e: unknown) => string;
  };

  it('serviço inexistente (1060) vira frase do operador, sem "Command failed"', () => {
    const msg = describeScFailure('XPTO', 'stop', {
      code: 1060,
      message: 'Command failed: sc.exe stop XPTO',
    });
    expect(msg).toContain('"XPTO" não existe');
    expect(msg).not.toContain('Command failed');
  });

  it('acesso negado (5) e erro genérico', () => {
    expect(describeScFailure('S', 'start', { code: 5 })).toContain(
      'Acesso negado',
    );
    const generic = describeScFailure(
      'S',
      'start',
      new Error('Error: algo\nlinha2'),
    );
    expect(generic).toBe('Não foi possível executar "start" em "S": algo');
  });
});

const QUERYEX_STUCK_PTBR = [
  'NOME_DO_SERVIÇO: appserver_scdl',
  '        TIPO               : 10  WIN32_OWN_PROCESS',
  '        ESTADO             : 3  STOP_PENDING',
  '                                (STOPPABLE, NOT_PAUSABLE, ACCEPTS_PRESHUTDOWN)',
  '        CÓDIGO_DE_SAÍDA_DO_WIN32   : 0  (0x0)',
  '        PONTO_DE_VERIFICAÇÃO       : 0x4',
  '        AGUARDAR_DICA              : 0x0',
  '        PID                        : 28716',
  '        FLAGS              :',
].join('\r\n');

describe('parseScQueryEx (sc queryex em qualquer idioma)', () => {
  it('lê PID, tipo e estado do pt-BR', () => {
    expect(parseScQueryEx(QUERYEX_STUCK_PTBR)).toEqual({
      pid: 28716,
      ownProcess: true,
      state: 'STOP_PENDING',
    });
  });

  it('serviço compartilhado não é processo próprio; sem PID vira 0', () => {
    const out = [
      '        TYPE               : 20  WIN32_SHARE_PROCESS',
      '        STATE              : 4  RUNNING',
      '        PID                : 0',
    ].join('\n');
    expect(parseScQueryEx(out)).toEqual({
      pid: 0,
      ownProcess: false,
      state: 'RUNNING',
    });
    expect(parseScQueryEx('')).toEqual({
      pid: 0,
      ownProcess: false,
      state: 'UNKNOWN',
    });
  });
});

describe('ScService — serviço travado em "Parando…" (60 s)', () => {
  type Call = { cmd: string; args: string[] };
  let calls: Call[];
  let stateNow: 'RUNNING' | 'STOP_PENDING' | 'STOPPED';
  let queryexOverride: string | null;

  function route(onKill: () => void = () => undefined) {
    mockedExecFile.mockImplementation((...args: unknown[]) => {
      const cmd = String(args[0]);
      const argv = args[1] as string[];
      const callback = args[args.length - 1] as (
        err: Error | null,
        result?: { stdout: string; stderr: string },
      ) => void;
      calls.push({ cmd, args: argv });
      const out = (stdout: string) => callback(null, { stdout, stderr: '' });
      if (cmd === 'taskkill.exe') {
        onKill();
        out('SUCCESS');
      } else if (argv[0] === 'query') {
        out(
          `        STATE              : ${stateNow === 'RUNNING' ? '4  RUNNING' : stateNow === 'STOPPED' ? '1  STOPPED' : '3  STOP_PENDING'}`,
        );
      } else if (argv[0] === 'queryex') {
        out(queryexOverride ?? QUERYEX_STUCK_PTBR);
      } else {
        out(''); // sc stop / sc start
      }
      return {} as never;
    });
  }

  beforeEach(() => {
    jest.useFakeTimers();
    mockedExecFile.mockReset();
    calls = [];
    stateNow = 'STOP_PENDING';
    queryexOverride = null;
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('sem handler: depois de 60 s devolve stuck (com PID) e NÃO mata nada', async () => {
    route();
    const promise = makeSc().stop('appserver_scdl');
    await jest.runAllTimersAsync();
    const result = await promise;
    expect(result.state).toBe('STOP_PENDING');
    expect(result.stuck?.pid).toBe(28716);
    expect(result.stuck?.waitedMs).toBeGreaterThanOrEqual(60_000);
    expect(calls.some((c) => c.cmd === 'taskkill.exe')).toBe(false);
  });

  it('handler "kill": mata só o PID do serviço (taskkill /PID n /F) e devolve STOPPED + forcedKill', async () => {
    route(() => {
      stateNow = 'STOPPED';
    });
    const promise = makeSc().stop('appserver_scdl', undefined, {
      onStuck: () => Promise.resolve('kill'),
    });
    await jest.runAllTimersAsync();
    const result = await promise;
    expect(result.state).toBe('STOPPED');
    expect(result.forcedKill?.pid).toBe(28716);
    const kill = calls.find((c) => c.cmd === 'taskkill.exe');
    expect(kill?.args).toEqual(['/PID', '28716', '/F']);
  });

  it('handler "leave": relata stuck e não mata', async () => {
    route();
    const promise = makeSc().stop('appserver_scdl', undefined, {
      onStuck: () => Promise.resolve('leave'),
    });
    await jest.runAllTimersAsync();
    const result = await promise;
    expect(result.stuck).toBeDefined();
    expect(calls.some((c) => c.cmd === 'taskkill.exe')).toBe(false);
  });

  it('serviço que para sozinho antes dos 60 s não chama o handler', async () => {
    route();
    const onStuck = jest.fn(() => Promise.resolve('kill' as const));
    const promise = makeSc().stop('appserver_scdl', undefined, { onStuck });
    setTimeout(() => {
      stateNow = 'STOPPED';
    }, 5_000);
    await jest.runAllTimersAsync();
    const result = await promise;
    expect(result.state).toBe('STOPPED');
    expect(onStuck).not.toHaveBeenCalled();
  });

  it('forceKill recusa serviço que divide processo (svchost) e serviço que já não está travado', async () => {
    route();
    queryexOverride = QUERYEX_STUCK_PTBR.replace(
      'WIN32_OWN_PROCESS',
      'WIN32_SHARE_PROCESS',
    );
    await expect(makeSc().forceKill('x')).rejects.toThrow(/divide o processo/);
    queryexOverride = QUERYEX_STUCK_PTBR.replace(
      '3  STOP_PENDING',
      '4  RUNNING',
    );
    await expect(makeSc().forceKill('x')).rejects.toThrow(
      /não está mais travado/,
    );
    expect(calls.some((c) => c.cmd === 'taskkill.exe')).toBe(false);
  });

  it('restart travado sem kill não religa o serviço; com kill religa e informa forcedKill', async () => {
    route();
    let promise = makeSc().restart('appserver_scdl');
    await jest.runAllTimersAsync();
    const stuck = await promise;
    expect(stuck.stuck).toBeDefined();
    expect(calls.some((c) => c.args[0] === 'start')).toBe(false);

    calls = [];
    stateNow = 'STOP_PENDING';
    route(() => {
      stateNow = 'STOPPED';
    });
    // depois do kill o "sc start" põe o serviço para rodar
    const original = mockedExecFile.getMockImplementation();
    mockedExecFile.mockImplementation((...args: unknown[]) => {
      if ((args[1] as string[])[0] === 'start') stateNow = 'RUNNING';
      return (original as (...a: unknown[]) => never)(...args);
    });
    promise = makeSc().restart('appserver_scdl', undefined, {
      onStuck: () => Promise.resolve('kill'),
    });
    await jest.runAllTimersAsync();
    const done = await promise;
    expect(done.state).toBe('RUNNING');
    expect(done.forcedKill?.pid).toBe(28716);
    expect(calls.some((c) => c.args[0] === 'start')).toBe(true);
  });

  it('o contexto (agendamento) manda matar sem passar handler no stop e chama onForcedKill', async () => {
    route(() => {
      stateNow = 'STOPPED';
    });
    const forced = jest.fn();
    const promise = stuckContext.run(
      { onStuck: () => Promise.resolve('kill'), onForcedKill: forced },
      () => makeSc().stop('appserver_scdl'),
    );
    await jest.runAllTimersAsync();
    const result = await promise;
    expect(result.forcedKill?.pid).toBe(28716);
    expect(forced).toHaveBeenCalledWith(
      expect.objectContaining({ service: 'appserver_scdl', pid: 28716 }),
    );
  });

  it('sc stop recusado com 1061 (já está em "Parando…") aguarda e cai no fluxo de travado', async () => {
    mockedExecFile.mockImplementation((...args: unknown[]) => {
      const argv = args[1] as string[];
      const callback = args[args.length - 1] as (
        err: Error | null,
        result?: { stdout: string; stderr: string },
      ) => void;
      if (argv[0] === 'stop') {
        const error = new Error('1061') as Error & { code: number };
        error.code = 1061;
        callback(error);
      } else if (argv[0] === 'queryex') {
        callback(null, { stdout: QUERYEX_STUCK_PTBR, stderr: '' });
      } else {
        callback(null, { stdout: 'STATE : 3  STOP_PENDING', stderr: '' });
      }
      return {} as never;
    });
    const promise = makeSc().stop('appserver_scdl');
    await jest.runAllTimersAsync();
    const result = await promise;
    expect(result.stuck?.pid).toBe(28716);
  });
});
