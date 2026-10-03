import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  buildTediousConfig,
  DbCloneService,
  DB_CLONE_CONNECT_TIMEOUT_MS,
  DB_CLONE_REQUEST_TIMEOUT_MS,
  friendlyAuthMessage,
  type DbCloneCreds,
  type DbCloneSession,
} from './db-clone.service';
import { AuditLogService } from '../persistence';
import { pacaConfig } from '../config/paca.config';

const SECRET = 'S3nh4-Sup3r-S3cr3t4';
const CREDS: DbCloneCreds = {
  host: 'sqlsrv',
  port: 1433,
  user: 'sa',
  password: SECRET,
};

const FILELIST_ROWS = [
  { LogicalName: 'PROD_DADOS', PhysicalName: 'D:\\SQL\\PROD_DADOS.mdf', Type: 'D' },
  { LogicalName: 'PROD_LOG', PhysicalName: 'D:\\SQL\\PROD_LOG.ldf', Type: 'L' },
];

/** Fake injetado em `connectionFactory` (nenhum banco real é tocado). */
function makeFake(
  behavior?: Partial<{
    filelist: Array<Record<string, unknown>>;
    failOn: RegExp;
    failMessage: string;
    failConnect: boolean;
    dataDir: string | null;
  }>,
) {
  const seen: string[] = [];
  const fake: DbCloneSession = {
    exec: jest.fn(async (sql: string) => {
      seen.push(sql);
      if (behavior?.failOn?.test(sql)) {
        throw new Error(behavior.failMessage ?? 'falha simulada');
      }
      if (/SERVERPROPERTY/i.test(sql)) {
        if (behavior?.dataDir === null) return [];
        return [{ dataPath: behavior?.dataDir ?? 'E:\\Dados\\' }];
      }
      if (/FILELISTONLY/i.test(sql)) {
        return behavior?.filelist ?? FILELIST_ROWS;
      }
      if (/sys\.databases/i.test(sql)) {
        return [{ name: 'PROD' }, { name: 'TESTE' }];
      }
      return [];
    }),
    close: jest.fn(),
  };
  return { fake, seen };
}

describe('DbCloneService', () => {
  let base: string;
  let dataDir: string;
  let audit: { record: jest.Mock };
  let service: DbCloneService;
  const originalDataDir = pacaConfig.dataDir;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'paca-dbclone-test-'));
    dataDir = join(base, 'data');
    pacaConfig.dataDir = dataDir;
    audit = { record: jest.fn() };
    service = new DbCloneService(audit as unknown as AuditLogService);
  });

  afterEach(() => {
    pacaConfig.dataDir = originalDataDir;
    rmSync(base, { recursive: true, force: true });
  });

  it('listDatabases executa SELECT em sys.databases e devolve os nomes', async () => {
    const { fake, seen } = makeFake();
    service.connectionFactory = jest.fn(async () => fake);
    const names = await service.listDatabases(CREDS);
    expect(names).toEqual(['PROD', 'TESTE']);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatch(/sys\.databases/i);
  });

  it('listDatabases com login inválido vira frase curta', async () => {
    const { fake } = makeFake({
      failOn: /sys\.databases/i,
      failMessage: "Login failed for user 'sa'.",
    });
    service.connectionFactory = jest.fn(async () => fake);
    await expect(service.listDatabases(CREDS)).rejects.toThrow(
      /usuário ou senha inválidos/i,
    );
  });

  it('friendlyAuthMessage: 18456 vira frase curta; resto passa', () => {
    expect(friendlyAuthMessage("Login failed for user 'sa'.")).toMatch(
      /usuário ou senha inválidos/i,
    );
    expect(friendlyAuthMessage('timeout expired')).toBeNull();
  });

  it('clone monta BACKUP/RESTORE/MOVE com SINGLE_USER antes e MULTI_USER depois', async () => {
    const { fake, seen } = makeFake();
    service.connectionFactory = jest.fn(async () => fake);
    const result = await service.clone({
      sourceDb: 'PROD',
      destDb: 'REPLICA',
      creds: CREDS,
      actor: 'tester',
    });
    expect(result.ok).toBe(true);

    const backupIdx = seen.findIndex((s) => /BACKUP DATABASE/i.test(s));
    const filelistIdx = seen.findIndex((s) => /FILELISTONLY/i.test(s));
    const singleIdx = seen.findIndex((s) => /SET SINGLE_USER/i.test(s));
    const restoreIdx = seen.findIndex((s) => /RESTORE DATABASE/i.test(s));
    const multiIdx = seen.findIndex((s) => /SET MULTI_USER/i.test(s));
    expect(backupIdx).toBeGreaterThanOrEqual(0);
    expect(filelistIdx).toBeGreaterThan(backupIdx);
    expect(singleIdx).toBeGreaterThan(filelistIdx);
    expect(restoreIdx).toBeGreaterThan(singleIdx);
    expect(multiIdx).toBeGreaterThan(restoreIdx);

    const backup = seen[backupIdx];
    expect(backup).toMatch(/\[PROD\]/);
    expect(backup).toMatch(/WITH CHECKSUM, INIT/i);
    expect(backup).not.toContain(SECRET);

    const restore = seen[restoreIdx];
    expect(restore).toMatch(/\[REPLICA\]/);
    expect(restore).toMatch(/WITH REPLACE/i);
    // MOVE mapeia cada logical para um arquivo do destino.
    expect(restore).toMatch(/MOVE N'PROD_DADOS' TO N'[^']*REPLICA\.mdf'/i);
    expect(restore).toMatch(/MOVE N'PROD_LOG' TO N'[^']*REPLICA_log\.ldf'/i);
    expect(restore).not.toContain(SECRET);

    const single = seen[singleIdx];
    expect(single).toMatch(/\[REPLICA\]/);
    expect(single).toMatch(/WITH ROLLBACK IMMEDIATE/i);

    // .bak ficou no staging default sob PACA_DATA_DIR.
    expect(result.backupPath ?? '').toContain(dataDir);
    // Auditoria sem senha.
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        actor: 'tester',
        action: 'Réplica SQL Server',
        target: 'PROD -> REPLICA',
        result: 'success',
      }),
    );
    expect(JSON.stringify(audit.record.mock.calls)).not.toContain(SECRET);
    // Log em arquivo com as etapas.
    const log = await service.cloneLog('REPLICA');
    expect(log.log).toMatch(/BACKUP/i);
    expect(log.log).toMatch(/RESTORE/i);
    expect(JSON.stringify(log)).not.toContain(SECRET);
  });

  it('destino existente prossegue (SINGLE_USER ok, sem confirmação no serviço)', async () => {
    const { fake, seen } = makeFake();
    service.connectionFactory = jest.fn(async () => fake);
    const result = await service.clone({
      sourceDb: 'PROD',
      destDb: 'REPLICA_EXISTE',
      creds: CREDS,
    });
    expect(result.ok).toBe(true);
    expect(seen.some((s) => /SET SINGLE_USER/i.test(s))).toBe(true);
    expect(seen.some((s) => /RESTORE DATABASE/i.test(s))).toBe(true);
  });

  it('destino novo prossegue mesmo quando SINGLE_USER falha', async () => {
    const { fake, seen } = makeFake({
      failOn: /SET SINGLE_USER/i,
      failMessage: 'Database does not exist',
    });
    service.connectionFactory = jest.fn(async () => fake);
    const result = await service.clone({
      sourceDb: 'PROD',
      destDb: 'REPLICA_NOVA',
      creds: CREDS,
    });
    expect(result.ok).toBe(true);
    expect(seen.some((s) => /RESTORE DATABASE/i.test(s))).toBe(true);
  });

  it('erro de execução nunca vaza a senha (resultado, log e auditoria)', async () => {
    const { fake } = makeFake({
      failOn: /BACKUP DATABASE/i,
      failMessage: 'Operating system error 5 (acesso negado)',
    });
    service.connectionFactory = jest.fn(async () => fake);
    const result = await service.clone({
      sourceDb: 'PROD',
      destDb: 'REPLICA',
      creds: CREDS,
    });
    expect(result.ok).toBe(false);
    expect(result.error ?? '').toMatch(/acesso negado/);
    expect(result.error ?? '').not.toContain(SECRET);
    expect(result.log ?? '').not.toContain(SECRET);
    expect(JSON.stringify(audit.record.mock.calls)).not.toContain(SECRET);
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ result: 'failure' }),
    );
  });

  it('credenciais incompletas falham sem expor a senha', async () => {
    const factory = jest.fn();
    service.connectionFactory = factory;
    const result = await service.clone({
      sourceDb: 'PROD',
      destDb: 'REPLICA',
      creds: { host: 'sqlsrv', user: 'sa', password: '' },
    });
    expect(result.ok).toBe(false);
    expect(result.error ?? '').toMatch(/password/i);
    expect(result.error ?? '').not.toContain(SECRET);
    expect(factory).not.toHaveBeenCalled();
  });

  it('timeouts longos (conexão e comando comportam BACKUP/RESTORE grandes)', () => {
    expect(DB_CLONE_CONNECT_TIMEOUT_MS).toBeGreaterThanOrEqual(30_000);
    expect(DB_CLONE_REQUEST_TIMEOUT_MS).toBeGreaterThanOrEqual(3_600_000);
    const config = buildTediousConfig(CREDS);
    expect(config.options.connectTimeout).toBe(DB_CLONE_CONNECT_TIMEOUT_MS);
    expect(config.options.requestTimeout).toBe(DB_CLONE_REQUEST_TIMEOUT_MS);
    expect(config.server).toBe('sqlsrv');
    expect(config.options.port).toBe(1433);
    // A senha vai para a conexão (necessária), nunca para log/auditoria.
    expect(config.authentication.options.password).toBe(SECRET);
  });

  it('escapa identificadores contra injeção via nome de banco', async () => {
    const { fake, seen } = makeFake();
    service.connectionFactory = jest.fn(async () => fake);
    const evil = 'X]; DROP TABLE users; --';
    const result = await service.clone({
      sourceDb: 'PROD',
      destDb: evil,
      creds: CREDS,
    });
    expect(result.ok).toBe(true);
    const restore = seen.find((s) => /RESTORE DATABASE/i.test(s)) ?? '';
    expect(restore).toContain('[X]]; DROP TABLE users; --]');
    const logPath = join(
      dataDir,
      'dbclone-logs',
      'X___DROP_TABLE_users__--',
    );
    const log = await service.cloneLog(evil);
    expect(log.log).toMatch(/RESTORE/i);
    expect(readFileSync(join(logPath, `${log.stamp}.log`), 'utf-8')).toContain(
      'RESTORE',
    );
  });
});
