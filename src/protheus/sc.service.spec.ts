import { ScService, parseScQcBinaryPath } from './sc.service';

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
