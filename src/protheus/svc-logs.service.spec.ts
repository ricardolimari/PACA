import { mkdtempSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import {
  SvcLogsService,
  extractBinaryPath,
  extractConfigArg,
} from './svc-logs.service';
import { ScService } from './sc.service';
import { AuditLogService } from '../persistence';

function makeService(
  binaryPathName: string | null,
  state: 'RUNNING' | 'STOPPED' = 'STOPPED',
) {
  const calls: string[] = [];
  const sc = {
    binaryPathName: jest.fn().mockResolvedValue(binaryPathName),
    query: jest.fn().mockResolvedValue({ found: true, state }),
    stop: jest.fn().mockImplementation(() => {
      calls.push('stop');
      return Promise.resolve({ found: true, state: 'STOPPED' });
    }),
    start: jest.fn().mockImplementation(() => {
      calls.push('start');
      return Promise.resolve({ found: true, state: 'RUNNING' });
    }),
  } as unknown as ScService & {
    binaryPathName: jest.Mock;
    query: jest.Mock;
    stop: jest.Mock;
    start: jest.Mock;
  };
  const audit = { record: jest.fn() } as unknown as AuditLogService & {
    record: jest.Mock;
  };
  const service = new SvcLogsService(sc, audit);
  return { service, sc, audit, calls };
}

function makeFolder(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'paca-svclogs-'));
  for (const [name, content] of Object.entries(files)) {
    const full = join(dir, name);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content, { encoding: 'utf-8' });
  }
  return dir;
}

describe('extractBinaryPath', () => {
  it('remove aspas e argumentos (-service)', () => {
    expect(extractBinaryPath('"C:\\TOTVS\\bin\\appserver.exe" -service')).toBe(
      'C:\\TOTVS\\bin\\appserver.exe',
    );
  });

  it('pega o primeiro token quando sem aspas', () => {
    expect(extractBinaryPath('C:\\TOTVS\\bin\\appserver.exe -service')).toBe(
      'C:\\TOTVS\\bin\\appserver.exe',
    );
  });

  it('retorna null quando vazio', () => {
    expect(extractBinaryPath('')).toBeNull();
    expect(extractBinaryPath('   ')).toBeNull();
  });
});

describe('extractConfigArg', () => {
  it('extrai -config: apontando para o .ini', () => {
    expect(
      extractConfigArg(
        'C:\\BIN\\appserver.exe -config:C:\\TOTVS\\APPSERVER_X\\appserver.ini',
      ),
    ).toBe('C:\\TOTVS\\APPSERVER_X\\appserver.ini');
  });

  it('retorna null sem arg de config', () => {
    expect(
      extractConfigArg('"C:\\TOTVS\\bin\\appserver.exe" -service'),
    ).toBeNull();
  });
});

describe('SvcLogsService', () => {
  it('resolve a pasta do serviço via sc PathName/binário (mockado)', async () => {
    const dir = makeFolder({});
    const { service, sc } = makeService(
      `"${join(dir, 'appserver.exe')}" -service`,
    );
    const resolved = await service.resolveFolder('APPSERVER_X');
    expect(sc.binaryPathName).toHaveBeenCalledWith('APPSERVER_X');
    expect(resolved.folder).toBe(dir);
  });

  it('lista só *.LOG e console.log com tamanho/data', async () => {
    const dir = makeFolder({
      'appserver.LOG': 'x'.repeat(10),
      'console.log': 'abc',
      'job.TSK': 'tsk',
      'custom.rpo': 'rpo-bytes',
      'nota.txt': 'nada',
    });
    const { service } = makeService(`"${join(dir, 'appserver.exe')}" -service`);
    const { folder, files } = await service.list('APPSERVER_X');
    expect(folder).toBe(dir);
    const names = files.map((f) => f.name);
    expect(names).toContain('appserver.LOG');
    expect(names).toContain('console.log');
    expect(names).not.toContain('job.TSK');
    expect(names).not.toContain('custom.rpo');
    expect(names).not.toContain('nota.txt');
    const entry = files.find((f) => f.name === 'appserver.LOG');
    expect(entry?.size).toBe(10);
    expect(typeof entry?.mtime).toBe('string');
  });

  it('bloqueia path traversal (400 fora da pasta)', async () => {
    const dir = makeFolder({ 'appserver.LOG': 'log' });
    const { service } = makeService(`"${join(dir, 'appserver.exe')}" -service`);
    await expect(
      service.resolveFile('SVC', '..\\windows\\system.ini'),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.resolveFile('SVC', '../evil.log'),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.resolveFile('SVC', 'sub\\dir.log'),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.resolveFile('SVC', '..')).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('resolveFile 404 quando o arquivo não existe', async () => {
    const dir = makeFolder({});
    const { service } = makeService(`"${join(dir, 'appserver.exe')}" -service`);
    await expect(
      service.resolveFile('SVC', 'ausente.LOG'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('tail devolve as últimas N linhas', async () => {
    const dir = makeFolder({ 'appserver.LOG': 'l1\nl2\nl3\nl4\nl5' });
    const { service } = makeService(`"${join(dir, 'appserver.exe')}" -service`);
    const tail = await service.tail('SVC', 'appserver.LOG', 2);
    expect(tail.lines).toEqual(['l4', 'l5']);
    expect(tail.total).toBe(5);
  });

  it('dryRun (preview) não apaga nada e soma arquivos/bytes', async () => {
    const dir = makeFolder({
      'a.LOG': '12345',
      'console.log': '123',
      'j.TSK': '12',
      'custom.rpo': 'keep',
    });
    const { service } = makeService(`"${join(dir, 'appserver.exe')}" -service`);
    const targets = service.validateTargets(['logs', 'tsk']);
    const preview = await service.preview('SVC', targets);
    expect(preview.count).toBe(3);
    expect(preview.bytes).toBe(5 + 3 + 2);
    // Nada foi apagado.
    expect(existsSync(join(dir, 'a.LOG'))).toBe(true);
    expect(existsSync(join(dir, 'console.log'))).toBe(true);
    expect(existsSync(join(dir, 'j.TSK'))).toBe(true);
    expect(existsSync(join(dir, 'custom.rpo'))).toBe(true);
  });

  it('cleanup apaga só os alvos e audita com actor', async () => {
    const dir = makeFolder({
      'a.LOG': '12345',
      'console.log': '123',
      'j.TSK': '12',
      'custom.rpo': 'keep',
      'nota.txt': 'keep',
    });
    const { service, audit } = makeService(
      `"${join(dir, 'appserver.exe')}" -service`,
    );
    const result = await service.cleanup('SVC', ['logs'], 'tester');
    expect(result.count).toBe(2);
    expect(result.bytes).toBe(5 + 3);
    expect(existsSync(join(dir, 'a.LOG'))).toBe(false);
    expect(existsSync(join(dir, 'console.log'))).toBe(false);
    // TSK fica (alvo não pedido) e o resto fica.
    expect(existsSync(join(dir, 'j.TSK'))).toBe(true);
    expect(existsSync(join(dir, 'custom.rpo'))).toBe(true);
    expect(existsSync(join(dir, 'nota.txt'))).toBe(true);
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        actor: 'tester',
        action: 'Limpeza de logs',
        target: 'SVC',
        result: 'success',
      }),
    );
  });

  it('cleanup com alvo tsk apaga só *.TSK', async () => {
    const dir = makeFolder({
      'a.LOG': 'log',
      'j.TSK': 'tsk',
      'k.tsk': 'tsk2',
    });
    const { service } = makeService(`"${join(dir, 'appserver.exe')}" -service`);
    const result = await service.cleanup('SVC', ['tsk'], 'tester');
    expect(result.count).toBe(2);
    expect(existsSync(join(dir, 'a.LOG'))).toBe(true);
    expect(existsSync(join(dir, 'j.TSK'))).toBe(false);
    expect(existsSync(join(dir, 'k.tsk'))).toBe(false);
  });

  it('prévia informa se o serviço está rodando (os logs só saem com ele parado)', async () => {
    const dir = makeFolder({ 'a.LOG': '1' });
    const run = makeService(
      `"${join(dir, 'appserver.exe')}" -service`,
      'RUNNING',
    );
    expect((await run.service.preview('SVC', ['logs'])).serviceRunning).toBe(
      true,
    );
    const stopped = makeService(
      `"${join(dir, 'appserver.exe')}" -service`,
      'STOPPED',
    );
    expect(
      (await stopped.service.preview('SVC', ['logs'])).serviceRunning,
    ).toBe(false);
  });

  it('cleanup só dos arquivos escolhidos (sem diferenciar maiúsculas); os demais ficam', async () => {
    const dir = makeFolder({
      'console.log': 'aaa',
      'webapp.log': 'bb',
      'appserver.LOG': 'c',
    });
    const { service } = makeService(`"${join(dir, 'appserver.exe')}" -service`);
    const result = await service.cleanup('SVC', ['logs'], 'tester', {
      files: ['WEBAPP.LOG', 'nao-existe.log'],
    });
    expect(result.removed).toEqual(['webapp.log']);
    expect(result.count).toBe(1);
    expect(existsSync(join(dir, 'webapp.log'))).toBe(false);
    expect(existsSync(join(dir, 'console.log'))).toBe(true);
    expect(existsSync(join(dir, 'appserver.LOG'))).toBe(true);
  });

  it('com restart e serviço rodando: PARA antes de apagar e RELIGA depois', async () => {
    const dir = makeFolder({ 'console.log': 'aaa' });
    const { service, sc, calls } = makeService(
      `"${join(dir, 'appserver.exe')}" -service`,
      'RUNNING',
    );
    const result = await service.cleanup('SVC', ['logs'], 'tester', {
      restart: true,
    });
    expect(calls).toEqual(['stop', 'start']);
    expect(sc.stop).toHaveBeenCalledWith('SVC');
    expect(result.restarted).toBe(true);
    expect(result.count).toBe(1);
    expect(existsSync(join(dir, 'console.log'))).toBe(false);
  });

  it('com restart mas serviço já parado: não mexe no serviço', async () => {
    const dir = makeFolder({ 'console.log': 'aaa' });
    const { service, calls } = makeService(
      `"${join(dir, 'appserver.exe')}" -service`,
      'STOPPED',
    );
    const result = await service.cleanup('SVC', ['logs'], 'tester', {
      restart: true,
    });
    expect(calls).toEqual([]);
    expect(result.restarted).toBe(false);
    expect(result.count).toBe(1);
  });

  it('sem restart nunca para nem religa o serviço', async () => {
    const dir = makeFolder({ 'console.log': 'aaa' });
    const { service, calls } = makeService(
      `"${join(dir, 'appserver.exe')}" -service`,
      'RUNNING',
    );
    await service.cleanup('SVC', ['logs'], 'tester');
    expect(calls).toEqual([]);
  });

  it('se religar falhar, o resultado diz (e a auditoria também)', async () => {
    const dir = makeFolder({ 'console.log': 'aaa' });
    const { service, sc, audit } = makeService(
      `"${join(dir, 'appserver.exe')}" -service`,
      'RUNNING',
    );
    sc.start.mockRejectedValueOnce(new Error('acesso negado'));
    const result = await service.cleanup('SVC', ['logs'], 'tester', {
      restart: true,
    });
    expect(result.restarted).toBe(false);
    expect(result.restartError).toContain('acesso negado');
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        detail: expect.objectContaining({ serviceRestarted: false }) as unknown,
      }),
    );
  });

  it('validateTargets rejeita alvos vazios/inválidos', () => {
    const { service } = makeService('C:\\x\\appserver.exe');
    expect(() => service.validateTargets([])).toThrow(BadRequestException);
    expect(() => service.validateTargets(['rpo'])).toThrow(BadRequestException);
    expect(() => service.validateTargets(undefined)).toThrow(
      BadRequestException,
    );
  });

  it('resolveFolder 404 quando sc qc não retorna binário', async () => {
    const { service } = makeService(null);
    await expect(service.resolveFolder('AUSENTE')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});
