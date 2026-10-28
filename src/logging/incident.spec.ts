import { BadRequestException, type ArgumentsHost } from '@nestjs/common';
import {
  describeExecError,
  newIncidentId,
  shouldTagIncident,
  tagMessageWithIncident,
} from './incident';
import { IncidentExceptionFilter } from './incident.filter';
import type { OperationLogService } from './operation-log.service';

describe('incidente', () => {
  it('ID tem o formato ERR-XXXXXX', () => {
    expect(newIncidentId()).toMatch(/^ERR-[0-9A-F]{6}$/);
  });

  it('401/403/404 não recebem ID; 400 e 500 recebem', () => {
    expect(shouldTagIncident(401)).toBe(false);
    expect(shouldTagIncident(403)).toBe(false);
    expect(shouldTagIncident(404)).toBe(false);
    expect(shouldTagIncident(400)).toBe(true);
    expect(shouldTagIncident(500)).toBe(true);
    expect(shouldTagIncident(200)).toBe(false);
  });

  it('acrescenta o ID a string e a lista de mensagens', () => {
    expect(tagMessageWithIncident('falhou', 'ERR-AAAAAA')).toBe(
      'falhou [ID ERR-AAAAAA]',
    );
    expect(tagMessageWithIncident(['a', 'b'], 'ERR-AAAAAA')).toEqual([
      'a',
      'b',
      '[ID ERR-AAAAAA]',
    ]);
  });

  it('describeExecError extrai comando, código e saída; ignora erro comum', () => {
    const exec = Object.assign(new Error('Command failed: sc.exe start X'), {
      cmd: 'sc.exe start X',
      code: 5,
      stdout: '',
      stderr: 'Acesso negado.',
    });
    expect(describeExecError(exec)).toEqual({
      cmd: 'sc.exe start X',
      exitCode: 5,
      stderr: 'Acesso negado.',
    });
    expect(describeExecError(new Error('x'))).toBeUndefined();
  });
});

describe('IncidentExceptionFilter', () => {
  function run(exception: unknown, incidentId?: string) {
    const logged: unknown[][] = [];
    const oplog = {
      error: (...args: unknown[]) => logged.push(args),
    } as unknown as OperationLogService;
    const json = jest.fn<void, [Record<string, unknown>]>();
    const res = {
      headersSent: false,
      status: jest.fn().mockReturnThis(),
      json,
    };
    const req = { method: 'POST', url: '/api/x?a=1', incidentId };
    const host = {
      switchToHttp: () => ({ getResponse: () => res, getRequest: () => req }),
    } as unknown as ArgumentsHost;
    new IncidentExceptionFilter(oplog).catch(exception, host);
    return { res, json, logged, req };
  }

  it('erro inesperado vira 500 com ID na mensagem e linha no log', () => {
    const { res, json, logged } = run(new Error('boom'));
    expect(res.status).toHaveBeenCalledWith(500);
    const body = json.mock.calls[0][0] as {
      message: string;
      incidentId: string;
    };
    expect(body.incidentId).toMatch(/^ERR-/);
    expect(body.message).toBe(`Erro interno do PACA. [ID ${body.incidentId}]`);
    expect(String(logged[0][1])).toContain(`incident=${body.incidentId}`);
  });

  it('HttpException mantém o formato Nest e ganha o ID', () => {
    const { json } = run(new BadRequestException('Campo inválido'));
    const body = json.mock.calls[0][0];
    expect(body.statusCode).toBe(400);
    expect(body.error).toBe('Bad Request');
    expect(body.message).toMatch(/^Campo inválido \[ID ERR-/);
  });

  it('reaproveita o ID gerado pelo interceptor e não loga de novo', () => {
    const { json, logged } = run(new Error('x'), 'ERR-123456');
    const body = json.mock.calls[0][0] as { incidentId: string };
    expect(body.incidentId).toBe('ERR-123456');
    expect(logged).toHaveLength(0);
  });

  it('erro de middleware com status 413 preserva status e mensagem', () => {
    const { res, json } = run(
      Object.assign(new Error('request entity too large'), { status: 413 }),
    );
    expect(res.status).toHaveBeenCalledWith(413);
    expect((json.mock.calls[0][0] as { message: string }).message).toMatch(
      /^request entity too large \[ID /,
    );
  });
});
