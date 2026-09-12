import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  buildListDatabasesArgs,
  buildPgDumpArgs,
  buildPgRestoreArgs,
  buildPsqlExecArgs,
  escapePgIdent,
  pgBinEmbeddedPath,
  pgBinInstallPath,
  PG_CLIENT_TOOLS_MISSING_ERROR,
  PG_CLONE_COMMAND_TIMEOUT_MS,
  PgCloneService,
  resolvePgBin,
  type PgCloneCreds,
  type PgCloneRunResult,
} from './pg-clone.service';
import { AuditLogService } from '../persistence';
import { pacaConfig } from '../config/paca.config';

const SECRET = 'S3nh4-Sup3r-S3cr3t4';
const CREDS: PgCloneCreds = {
  host: 'pgserver',
  port: 5432,
  user: 'postgres',
  password: SECRET,
  maintenanceDb: 'postgres',
};

interface SeenCall {
  bin: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
}

/** Fake injetado em `runner` (nenhum binário/banco real é tocado). */
function makeFake(
  behavior?: Partial<{
    databases: string;
    failBin: string;
    failOnArgs: RegExp;
    failMessage: string;
    missingBin: string;
  }>,
) {
  const seen: SeenCall[] = [];
  const runner = jest.fn(
    async (
      bin: string,
      args: string[],
      opts?: { env?: NodeJS.ProcessEnv },
    ): Promise<PgCloneRunResult> => {
      seen.push({ bin, args, env: opts?.env });
      if (behavior?.missingBin === bin && args.includes('--version')) {
        const err = new Error(`spawn ${bin} ENOENT`) as Error & {
          code: string;
        };
        err.code = 'ENOENT';
        throw err;
      }
      if (
        behavior?.failBin === bin &&
        (!behavior.failOnArgs || behavior.failOnArgs.test(args.join(' ')))
      ) {
        throw new Error(behavior.failMessage ?? 'falha simulada');
      }
      if (bin === 'psql' && args.includes('-tAc')) {
        return { stdout: behavior?.databases ?? 'orig\nreplica\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    },
  );
  return { runner, seen };
}

describe('PgCloneService', () => {
  let base: string;
  let dataDir: string;
  let audit: { record: jest.Mock };
  let service: PgCloneService;
  const originalDataDir = pacaConfig.dataDir;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'paca-pgclone-test-'));
    dataDir = join(base, 'data');
    pacaConfig.dataDir = dataDir;
    audit = { record: jest.fn() };
    service = new PgCloneService(audit as unknown as AuditLogService);
  });

  afterEach(() => {
    pacaConfig.dataDir = originalDataDir;
    rmSync(base, { recursive: true, force: true });
  });

  it('listDatabases monta psql -tAc e devolve os nomes', async () => {
    const { runner, seen } = makeFake({ databases: 'orig\nreplica\n' });
    service.runner = runner;
    const names = await service.listDatabases(CREDS);
    expect(names).toEqual(['orig', 'replica']);
    const psql = seen.find((s) => s.bin === 'psql' && s.args.includes('-tAc'));
    expect(psql).toBeDefined();
    expect(psql?.args).toContain('-tAc');
    expect(psql?.args.join(' ')).toMatch(/pg_database/i);
    // Senha via PGPASSWORD env (nunca em args).
    expect(psql?.env?.PGPASSWORD).toBe(SECRET);
    expect(JSON.stringify(seen.map((s) => ({ bin: s.bin, args: s.args })))).not.toContain(
      SECRET,
    );
  });

  it('clone monta pg_dump -Fc, DROP/CREATE e pg_restore na ordem', async () => {
    const { runner, seen } = makeFake();
    service.runner = runner;
    const result = await service.clone({
      sourceDb: 'orig',
      destDb: 'replica',
      creds: CREDS,
      actor: 'tester',
    });
    expect(result.ok).toBe(true);

    const dumpIdx = seen.findIndex((s) => s.bin === 'pg_dump' && !s.args.includes('--version'));
    const dropIdx = seen.findIndex(
      (s) => s.bin === 'psql' && /DROP DATABASE/i.test(s.args.join(' ')),
    );
    const createIdx = seen.findIndex(
      (s) => s.bin === 'psql' && /CREATE DATABASE/i.test(s.args.join(' ')),
    );
    const restoreIdx = seen.findIndex((s) => s.bin === 'pg_restore' && !s.args.includes('--version'));
    expect(dumpIdx).toBeGreaterThanOrEqual(0);
    expect(dropIdx).toBeGreaterThan(dumpIdx);
    expect(createIdx).toBeGreaterThan(dropIdx);
    expect(restoreIdx).toBeGreaterThan(createIdx);

    // pg_dump em formato custom (-Fc) da origem para o .dump do staging.
    const dumpArgs = seen[dumpIdx].args;
    expect(dumpArgs).toContain('-Fc');
    expect(dumpArgs).toContain('orig');
    expect(dumpArgs.join(' ')).toContain('.dump');
    expect(dumpArgs).not.toContain(SECRET);

    // DROP + CREATE com identificador entre aspas duplas.
    const drop = seen[dropIdx].args.join(' ');
    expect(drop).toMatch(/DROP DATABASE IF EXISTS "replica"/i);
    const create = seen[createIdx].args.join(' ');
    expect(create).toMatch(/CREATE DATABASE "replica"/i);
    expect(create).toMatch(/TEMPLATE template0/i);

    // pg_restore no destino a partir do mesmo .dump.
    const restoreArgs = seen[restoreIdx].args;
    expect(restoreArgs).toContain('replica');
    expect(restoreArgs).not.toContain(SECRET);

    // Senha via PGPASSWORD env (nunca em args).
    for (const call of seen) {
      if (call.args.includes('--version')) continue;
      expect(call.env?.PGPASSWORD).toBe(SECRET);
      expect(call.args).not.toContain(SECRET);
    }
    expect(JSON.stringify(seen.map((s) => s.args))).not.toContain(SECRET);

    // .dump ficou no staging default sob PACA_DATA_DIR.
    expect(result.dumpPath ?? '').toContain(dataDir);
    // Auditoria sem senha.
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        actor: 'tester',
        action: 'pgclone.clone',
        target: 'orig -> replica',
        result: 'success',
      }),
    );
    expect(JSON.stringify(audit.record.mock.calls)).not.toContain(SECRET);
    // Log em arquivo com as etapas.
    const log = await service.cloneLog('replica');
    expect(log.log).toMatch(/pg_dump/i);
    expect(log.log).toMatch(/pg_restore/i);
    expect(JSON.stringify(log)).not.toContain(SECRET);
  });

  it('destino existente prossegue (DROP + CREATE + RESTORE, sem confirmação no serviço)', async () => {
    const { runner, seen } = makeFake();
    service.runner = runner;
    const result = await service.clone({
      sourceDb: 'orig',
      destDb: 'replica_existe',
      creds: CREDS,
    });
    expect(result.ok).toBe(true);
    expect(seen.some((s) => /DROP DATABASE/i.test(s.args.join(' ')))).toBe(true);
    expect(seen.some((s) => s.bin === 'pg_restore')).toBe(true);
  });

  it('pg_dump ausente vira erro amigável (sem baixar/instalar nada)', async () => {
    const { runner } = makeFake({ missingBin: 'pg_dump' });
    service.runner = runner;
    const result = await service.clone({
      sourceDb: 'orig',
      destDb: 'replica',
      creds: CREDS,
    });
    expect(result.ok).toBe(false);
    expect(result.error ?? '').toContain(
      'ferramentas cliente Postgres não encontradas no servidor',
    );
    expect(result.error ?? '').not.toContain(SECRET);
    expect(JSON.stringify(audit.record.mock.calls)).not.toContain(SECRET);
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ result: 'failure' }),
    );
  });

  it('listDatabases sem psql vira o mesmo erro amigável', async () => {
    const { runner } = makeFake({ missingBin: 'psql' });
    service.runner = runner;
    await expect(service.listDatabases(CREDS)).rejects.toThrow(
      'ferramentas cliente Postgres não encontradas no servidor',
    );
  });

  it('erro de execução nunca vaza a senha (resultado, log e auditoria)', async () => {
    const { runner } = makeFake({
      failBin: 'pg_dump',
      failMessage: `permission denied for ${SECRET} object`,
    });
    service.runner = runner;
    const result = await service.clone({
      sourceDb: 'orig',
      destDb: 'replica',
      creds: CREDS,
    });
    expect(result.ok).toBe(false);
    expect(result.error ?? '').not.toContain(SECRET);
    expect(result.error ?? '').toContain('***');
    expect(result.log ?? '').not.toContain(SECRET);
    expect(JSON.stringify(audit.record.mock.calls)).not.toContain(SECRET);
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ result: 'failure' }),
    );
  });

  it('credenciais incompletas falham sem expor a senha nem chamar binários', async () => {
    const { runner, seen } = makeFake();
    service.runner = runner;
    const result = await service.clone({
      sourceDb: 'orig',
      destDb: 'replica',
      creds: { host: 'pgserver', user: 'postgres', password: '' },
    });
    expect(result.ok).toBe(false);
    expect(result.error ?? '').toMatch(/password/i);
    expect(result.error ?? '').not.toContain(SECRET);
    expect(seen).toHaveLength(0);
  });

  it('escapa identificadores contra injeção via nome de banco', () => {
    expect(escapePgIdent('X"; DROP TABLE users; --')).toBe('"X""; DROP TABLE users; --"');
    const required = { ...CREDS, port: 5432, maintenanceDb: 'postgres' };
    const dump = buildPgDumpArgs(required, 'orig', 'C:\\x\\a.dump');
    expect(dump[0]).toBe('-h');
    expect(dump).toContain('-Fc');
    const restore = buildPgRestoreArgs(required, 'replica', 'C:\\x\\a.dump');
    expect(restore).toContain('replica');
    const list = buildListDatabasesArgs(required);
    expect(list).toContain('-tAc');
    const exec = buildPsqlExecArgs(required, 'SELECT 1');
    expect(exec).toContain('-c');
  });

  it('timeouts longos (DUMP/RESTORE de bases grandes)', () => {
    expect(PG_CLONE_COMMAND_TIMEOUT_MS).toBeGreaterThanOrEqual(3_600_000);
    expect(PG_CLIENT_TOOLS_MISSING_ERROR).toContain(
      'ferramentas cliente Postgres não encontradas no servidor',
    );
  });

  it('log em arquivo registra as 6 etapas do clone', async () => {
    const { runner } = makeFake();
    service.runner = runner;
    const result = await service.clone({
      sourceDb: 'orig',
      destDb: 'replica',
      creds: CREDS,
    });
    expect(result.ok).toBe(true);
    const logPath = join(dataDir, 'pgclone-logs', 'replica', `${result.stamp}.log`);
    const content = readFileSync(logPath, 'utf-8');
    for (const n of [1, 2, 3, 4, 5, 6]) {
      expect(content).toMatch(new RegExp(`Etapa ${n}/6`));
    }
  });

  describe('binário embarcado (app/bin/pgsql, padrão advpls)', () => {
    const tools = ['pg_dump', 'pg_restore', 'psql'] as const;

    /** Cria dummies no caminho real do embarque (como o spec do advpls). */
    function createEmbeddedDummies(): string[] {
      const created: string[] = [];
      for (const tool of tools) {
        const full = pgBinInstallPath(tool);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, 'dummy');
        created.push(full);
      }
      return created;
    }

    function removeEmbeddedDummies(created: string[]): void {
      for (const full of created) rmSync(full, { force: true });
      try {
        rmSync(dirname(created[0]), { recursive: true, force: true });
      } catch {
        /* melhor esforço */
      }
    }

    it('prefere o embarcado quando existe, com fallback para o PATH', () => {
      // Sem embarcado (dev sem binários): nome puro → resolve pelo PATH.
      expect(pgBinEmbeddedPath('pg_dump')).toBeNull();
      expect(resolvePgBin('pg_dump')).toBe('pg_dump');
      expect(resolvePgBin('psql')).toBe('psql');

      const created = createEmbeddedDummies();
      try {
        // Com embarcado: caminho absoluto tem precedência (determinismo).
        expect(pgBinEmbeddedPath('pg_dump')).toBe(created[0]);
        expect(resolvePgBin('pg_dump')).toBe(created[0]);
        expect(resolvePgBin('pg_restore')).toBe(created[1]);
        expect(resolvePgBin('psql')).toBe(created[2]);
      } finally {
        removeEmbeddedDummies(created);
      }

      // Removido de novo: volta ao PATH.
      expect(pgBinEmbeddedPath('pg_dump')).toBeNull();
      expect(resolvePgBin('pg_dump')).toBe('pg_dump');
    });

    it('ensureClientTools chama o embarcado (--version) quando existe', async () => {
      const created = createEmbeddedDummies();
      const seen: string[] = [];
      service.runner = jest.fn(async (bin: string) => {
        seen.push(bin);
        return { stdout: `${bin} (PostgreSQL) 17.11`, stderr: '' };
      });
      try {
        await service.ensureClientTools(['pg_dump', 'pg_restore']);
        expect(seen).toEqual([created[0], created[1]]);
      } finally {
        removeEmbeddedDummies(created);
      }
    });

    it('onModuleInit testa --version no embarcado no boot e nunca falha o boot', async () => {
      // Sem embarcado: só loga o fallback, sem chamar runner, sem throw.
      const noCalls = jest.fn(async () => ({ stdout: '', stderr: '' }));
      service.runner = noCalls;
      await expect(service.onModuleInit()).resolves.toBeUndefined();
      expect(noCalls).not.toHaveBeenCalled();

      // Com embarcado: chama --version no caminho absoluto.
      const created = createEmbeddedDummies();
      const calls: { bin: string; args: string[] }[] = [];
      service.runner = jest.fn(async (bin: string, args: string[]) => {
        calls.push({ bin, args });
        return { stdout: 'pg_dump (PostgreSQL) 17.11', stderr: '' };
      });
      try {
        await expect(service.onModuleInit()).resolves.toBeUndefined();
        expect(calls).toEqual([{ bin: created[0], args: ['--version'] }]);
      } finally {
        removeEmbeddedDummies(created);
      }

      // Embarcado quebrado: loga warn e segue (fallback para o PATH).
      const broken = createEmbeddedDummies();
      service.runner = jest.fn(async () => {
        throw new Error('spawn EACCES');
      });
      try {
        await expect(service.onModuleInit()).resolves.toBeUndefined();
      } finally {
        removeEmbeddedDummies(broken);
      }
    });

    it('embarcado + PATH ambos ausentes → erro amigável (sem baixar nada)', async () => {
      expect(pgBinEmbeddedPath('pg_dump')).toBeNull();
      const { runner } = makeFake({ missingBin: 'pg_dump' });
      service.runner = runner;
      await expect(service.ensureClientTools(['pg_dump'])).rejects.toThrow(
        'ferramentas cliente Postgres não encontradas no servidor',
      );
      const result = await service.clone({
        sourceDb: 'orig',
        destDb: 'replica',
        creds: CREDS,
      });
      expect(result.ok).toBe(false);
      expect(result.error ?? '').toContain(
        'ferramentas cliente Postgres não encontradas no servidor',
      );
    });
  });
});
