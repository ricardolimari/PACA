import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  OPERATION_LOG_FILE_NAME,
  OperationLogService,
  buildOperationLogLine,
  formatOperationTimestamp,
  isSensitiveLogKey,
  redactLogText,
  redactLogValue,
} from './operation-log.service';

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), 'paca-oplog-'));
}

function readLog(dir: string, name = OPERATION_LOG_FILE_NAME): string {
  return readFileSync(join(dir, name), { encoding: 'utf-8' });
}

describe('OperationLogService (redação, formato, pasta, rotação)', () => {
  it('cria a pasta de logs (recursive) e escreve linha com timestamp, nível e origem', () => {
    const base = makeTempDir();
    const dir = join(base, 'a', 'b', 'logs');
    const svc = new OperationLogService({ dir });
    svc.info('api', 'POST /api/rpo/deploy 200 actor=admin');

    expect(existsSync(dir)).toBe(true);
    const content = readLog(dir);
    // Timestamp ISO-8601 com offset, nível e origem.
    expect(content).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2} \[INFO \] \[api {5}\] POST \/api\/rpo\/deploy 200 actor=admin\n$/,
    );
  });

  it('formatOperationTimestamp usa o fuso local com offset', () => {
    const text = formatOperationTimestamp(new Date(2026, 8, 20, 12, 0, 0, 0));
    expect(text).toMatch(/^2026-09-20T12:00:00\.000[+-]\d{2}:\d{2}$/);
  });

  it('helpers de nível escrevem o prefixo certo e quebram linha em extra', () => {
    const dir = makeTempDir();
    const svc = new OperationLogService({ dir });
    svc.warn('daemon', 'quase cheio');
    svc.error('schedule', 'falhou', { reason: 'x\ny' });
    svc.debug('system', 'detalhe');
    const lines = readLog(dir).trim().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain('[WARN ] [daemon  ] quase cheio');
    expect(lines[1]).toContain('[ERROR] [schedule] falhou');
    expect(lines[1]).not.toMatch(/\n/);
    expect(lines[2]).toContain('[DEBUG] [system  ] detalhe');
  });

  it('isSensitiveLogKey cobre a regra do AGENTS.md (*psw*/*password*/*senha*/*secret*/*token*/*webhook*)', () => {
    for (const key of [
      'tdsPsw',
      'DB_PASSWORD',
      'senhaBanco',
      'auth.secret',
      'notifyToken',
      'Notify.WebHook',
    ]) {
      expect(isSensitiveLogKey(key)).toBe(true);
    }
    expect(isSensitiveLogKey('host')).toBe(false);
    expect(isSensitiveLogKey('port')).toBe(false);
    expect(isSensitiveLogKey('username')).toBe(false);
  });

  it('redactLogValue redige chaves sensíveis, inclusive aninhadas e em JSON-string', () => {
    const out = redactLogValue({
      host: 'srv',
      tdsPsw: 'segredo123',
      nested: { password: 'abc', senha: 'def', ok: 1 },
      list: [{ token: 'tok', name: 'n' }],
      json: '{"user":"u","secret":"s3"}',
    }) as Record<string, unknown>;
    const text = JSON.stringify(out);
    expect(text).not.toContain('segredo123');
    expect(text).not.toContain('"abc"');
    expect(text).not.toContain('"def"');
    expect(text).not.toContain('"tok"');
    expect(text).not.toContain('s3');
    expect(text).toContain('srv');
    expect(out.tdsPsw).toBe('***');
    expect(out.json).toContain('***');
  });

  it('redactLogText redige segredos em texto livre (kv, JSON, Bearer)', () => {
    expect(redactLogText('conectar com password=segredo123 hoje')).toBe(
      'conectar com password=*** hoje',
    );
    expect(redactLogText('falhou {"tdsPsw": "segredo123"} aqui')).toBe(
      'falhou {"tdsPsw": "***"} aqui',
    );
    expect(redactLogText('GET /x Authorization: Bearer abc.def.ghi')).toBe(
      'GET /x Authorization: Bearer ***',
    );
    expect(redactLogText('PGPASSWORD=segredo123 pg_dump')).toBe(
      'PGPASSWORD=*** pg_dump',
    );
    // Texto sem segredo passa intacto.
    expect(redactLogText('deploy ok em ENV1')).toBe('deploy ok em ENV1');
  });

  it('log com extra sensível nunca grava a senha em texto plano', () => {
    const dir = makeTempDir();
    const svc = new OperationLogService({ dir });
    const secret = 'S3nh4-Sup3r-S3cr3t4';
    svc.auditLine({
      actor: 'admin',
      action: 'Réplica PostgreSQL',
      target: 'orig -> dest',
      result: 'failure',
      detail: { password: secret, host: 'srv' },
    });
    const content = readLog(dir);
    expect(content).not.toContain(secret);
    expect(content).toContain('***');
    expect(content).toContain(
      'Réplica PostgreSQL | actor=admin | target=orig -> dest | result=failure',
    );
  });

  it('acentos saem em UTF-8 legível (sem mojibake)', () => {
    const dir = makeTempDir();
    const svc = new OperationLogService({ dir });
    svc.info('deploy', 'ação compilação concluída: Aplicação de patch');
    const content = readLog(dir);
    expect(content).toContain('ação compilação concluída: Aplicação de patch');
    expect(content).not.toMatch(/Ã|â/);
  });

  it('rotação por tamanho: estoura, renomeia para .1/.2 e recomeça', () => {
    const dir = makeTempDir();
    const svc = new OperationLogService({
      dir,
      maxBytes: 300,
      maxRotated: 2,
    });
    for (let i = 0; i < 40; i += 1) {
      svc.info('api', `linha de preenchimento número ${i} abcdefghij`);
    }
    const files = readdirSync(dir).sort();
    // Atual + no máximo 2 rodados.
    expect(files).toContain(OPERATION_LOG_FILE_NAME);
    expect(files.length).toBeLessThanOrEqual(3);
    expect(files.some((f) => f === `${OPERATION_LOG_FILE_NAME}.1`)).toBe(true);
    // Arquivo atual continua recebendo linhas após rodar.
    svc.info('api', 'linha após rotação');
    expect(readLog(dir)).toContain('linha após rotação');
    // Nenhum arquivo passa muito do teto (só a linha corrente soma após rodar).
    for (const f of files) {
      const size = readFileSync(join(dir, f), { encoding: 'utf-8' }).length;
      expect(size).toBeLessThan(300 + 500);
    }
  });

  it('nunca lança quando o disco/pasta é inacessível (modo desabilitado)', () => {
    const base = makeTempDir();
    const blocker = join(base, 'blocker');
    // Cria um arquivo onde a pasta deveria ser: mkdir falha → desabilita.
    new OperationLogService({ dir: base }); // garante base válida
    writeFileSync(blocker, 'x', { encoding: 'utf-8' });
    const svc = new OperationLogService({ dir: blocker });
    expect(() => {
      svc.info('api', 'não deve lançar');
      svc.error('daemon', 'nem aqui', { a: 1 });
      svc.auditLine({ actor: 'a', action: 'b', result: 'success' });
    }).not.toThrow();
  });

  it('buildOperationLogLine monta o formato de uma linha por evento', () => {
    const line = buildOperationLogLine(
      'ERROR',
      'daemon',
      'schedule x failed: boom',
      undefined,
      new Date(2026, 8, 20, 12, 0, 0, 0),
    );
    expect(line).toMatch(
      /^2026-09-20T12:00:00\.000[+-]\d{2}:\d{2} \[ERROR\] \[daemon {2}\] schedule x failed: boom$/,
    );
    expect(line).not.toContain('\n');
  });
});
