import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  buildListDatabasesArgs,
  buildPgDumpArgs,
  buildPgRestoreArgs,
  buildPsqlExecArgs,
  escapePgIdent,
  friendlyAuthMessage,
  parsePgServerMajorVersion,
  parsePgToolMajorVersion,
  pgBinEmbeddedPath,
  pgBinInstallPath,
  pgMajorMismatchError,
  pgServerVersionedPath,
  pgUnsupportedServerMajorError,
  PG_CLIENT_TOOLS_MISSING_ERROR,
  PG_CLONE_COMMAND_TIMEOUT_MS,
  PgCloneService,
  resolvePgBin,
  SUPPORTED_PG_MAJORS,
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
    /** Saída de `SHOW server_version_num` (default: PG17). */
    serverVersionNum: string;
    /** Saída de `--version` por bin exato (só o número, ex.: '16.9'). */
    toolVersions: Record<string, string>;
    /** Número de versão default para `--version` (default: '17.11'). */
    defaultToolVersion: string;
  }>,
) {
  const seen: SeenCall[] = [];
  const versionDefault = behavior?.defaultToolVersion ?? '17.11';
  const runner = jest.fn(
    async (
      bin: string,
      args: string[],
      opts?: { env?: NodeJS.ProcessEnv },
    ): Promise<PgCloneRunResult> => {
      seen.push({ bin, args, env: opts?.env });
      if (behavior?.missingBin === bin) {
        const err = new Error(`spawn ${bin} ENOENT`) as Error & {
          code: string;
        };
        err.code = 'ENOENT';
        throw err;
      }
      // failBin vale para a operação real, nunca para sondagem --version
      // (a resolução precisa enxergar a versão mesmo no teste de vazamento).
      if (
        behavior?.failBin === bin &&
        !args.includes('--version') &&
        (!behavior.failOnArgs || behavior.failOnArgs.test(args.join(' ')))
      ) {
        throw new Error(behavior.failMessage ?? 'falha simulada');
      }
      if (args.join(' ').includes('server_version_num')) {
        return { stdout: behavior?.serverVersionNum ?? '170011\n', stderr: '' };
      }
      if (args.includes('--version')) {
        const version = behavior?.toolVersions?.[bin] ?? versionDefault;
        const tool =
          bin
            .split(/[\\/]/)
            .pop()
            ?.replace(/\.exe$/, '') ?? bin;
        return { stdout: `${tool} (PostgreSQL) ${version}`, stderr: '' };
      }
      if (bin === 'psql' && args.includes('-tAc')) {
        return { stdout: behavior?.databases ?? 'orig\nreplica\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    },
  );
  return { runner, seen };
}

/** Cria dummies no caminho real do embarque (como o spec do advpls). */
function createEmbeddedDummies(): string[] {
  const tools = ['pg_dump', 'pg_restore', 'psql'] as const;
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

/** Cria dummies versionados (`app/bin/pgsql/<major>/<tool>.exe`). */
function createEmbeddedDummiesForMajor(major: number): string[] {
  const tools = ['pg_dump', 'pg_restore', 'psql'] as const;
  const created: string[] = [];
  for (const tool of tools) {
    const full = pgBinInstallPath(tool, major);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, 'dummy');
    created.push(full);
  }
  return created;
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
    // Hermético: sem isso, uma instalação real de Postgres na máquina
    // (C:\Program Files\PostgreSQL\<major>\bin) mudaria a resolução de
    // binários entre ambientes. Testes de caminho alternativo sobrescrevem.
    service.fileExists = () => false;
  });

  afterEach(() => {
    pacaConfig.dataDir = originalDataDir;
    rmSync(base, { recursive: true, force: true });
  });

  it('listDatabases conecta na origem e devolve os nomes', async () => {
    const { runner, seen } = makeFake({ databases: 'orig\nreplica\n' });
    service.runner = runner;
    const names = await service.listDatabases(CREDS, 'orig');
    expect(names).toEqual(['orig', 'replica']);
    const psql = seen.find((s) => s.bin === 'psql' && s.args.includes('-tAc'));
    expect(psql).toBeDefined();
    expect(psql?.args).toContain('-tAc');
    expect(psql?.args.join(' ')).toMatch(/pg_database/i);
    // Conexão na origem (sem banco de manutenção): -d orig.
    expect(psql?.args[psql.args.indexOf('-d') + 1]).toBe('orig');
    // Senha via PGPASSWORD env (nunca em args).
    expect(psql?.env?.PGPASSWORD).toBe(SECRET);
    expect(
      JSON.stringify(seen.map((s) => ({ bin: s.bin, args: s.args }))),
    ).not.toContain(SECRET);
  });

  it('listDatabases ignora chave antiga de maintenanceDb (sem -d maintenanceDb)', async () => {
    const { runner, seen } = makeFake({ databases: 'orig\nreplica\n' });
    service.runner = runner;
    const legacy = { ...CREDS, maintenanceDb: 'postgres' };
    const names = await service.listDatabases(legacy, 'orig');
    expect(names).toEqual(['orig', 'replica']);
    for (const call of seen) {
      if (call.args.includes('--version')) continue;
      const dIdx = call.args.indexOf('-d');
      if (dIdx >= 0) expect(call.args[dIdx + 1]).not.toBe('postgres');
    }
    const listing = seen.find((s) => s.args.includes('-tAc'));
    expect(listing?.args[listing.args.indexOf('-d') + 1]).toBe('orig');
  });

  it('listDatabases sem sourceDb tenta postgres e devolve os nomes', async () => {
    const { runner, seen } = makeFake({ databases: 'orig\nreplica\n' });
    service.runner = runner;
    const names = await service.listDatabases(CREDS, '');
    expect(names).toEqual(['orig', 'replica']);
    const listing = seen.find((s) => s.args.includes('-tAc'));
    expect(listing?.args[listing.args.indexOf('-d') + 1]).toBe('postgres');
    expect(listing?.env?.PGPASSWORD).toBe(SECRET);
  });

  it('listDatabases sem sourceDb cai para template1 quando postgres falha', async () => {
    const seen: SeenCall[] = [];
    service.runner = jest.fn(
      async (
        bin: string,
        args: string[],
        opts?: { env?: NodeJS.ProcessEnv },
      ): Promise<PgCloneRunResult> => {
        seen.push({ bin, args, env: opts?.env });
        if (args.join(' ').includes('server_version_num')) {
          return { stdout: '170011\n', stderr: '' };
        }
        if (args.includes('--version')) {
          const tool =
            bin
              .split(/[\\/]/)
              .pop()
              ?.replace(/\.exe$/, '') ?? bin;
          return { stdout: `${tool} (PostgreSQL) 17.11`, stderr: '' };
        }
        if (args.includes('-tAc')) {
          const dIdx = args.indexOf('-d');
          if (args[dIdx + 1] === 'postgres') {
            throw new Error('database "postgres" does not exist');
          }
          return { stdout: 'orig\nreplica\n', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
    );
    const names = await service.listDatabases(CREDS, undefined);
    expect(names).toEqual(['orig', 'replica']);
    const listings = seen.filter((s) => s.args.includes('-tAc'));
    expect(listings.map((s) => s.args[s.args.indexOf('-d') + 1])).toEqual([
      'postgres',
      'template1',
    ]);
  });

  it('listDatabases sem sourceDb e com os dois falhando pede um banco existente', async () => {
    const { runner, seen } = makeFake({
      failBin: 'psql',
      failOnArgs: /-tAc/,
      failMessage: 'connection failed',
    });
    service.runner = runner;
    await expect(service.listDatabases(CREDS, '')).rejects.toThrow(
      'informe o nome de um banco existente',
    );
    const listings = seen.filter((s) => s.args.includes('-tAc'));
    expect(listings.map((s) => s.args[s.args.indexOf('-d') + 1])).toEqual([
      'postgres',
      'template1',
    ]);
  });

  it('clone ainda exige sourceDb', async () => {
    const { runner, seen } = makeFake();
    service.runner = runner;
    const result = await service.clone({
      sourceDb: '',
      destDb: 'replica',
      creds: CREDS,
    });
    expect(result.ok).toBe(false);
    expect(result.error ?? '').toMatch(/Informe "sourceDb"/);
    expect(seen).toHaveLength(0);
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

    const dumpIdx = seen.findIndex(
      (s) => s.bin === 'pg_dump' && !s.args.includes('--version'),
    );
    const dropIdx = seen.findIndex(
      (s) => s.bin === 'psql' && /DROP DATABASE/i.test(s.args.join(' ')),
    );
    const createIdx = seen.findIndex(
      (s) => s.bin === 'psql' && /CREATE DATABASE/i.test(s.args.join(' ')),
    );
    const restoreIdx = seen.findIndex(
      (s) => s.bin === 'pg_restore' && !s.args.includes('--version'),
    );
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
        action: 'Réplica PostgreSQL',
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

  it('DROP/CREATE e terminate conectam na origem (sem -d maintenanceDb)', async () => {
    const { runner, seen } = makeFake();
    service.runner = runner;
    const result = await service.clone({
      sourceDb: 'orig',
      destDb: 'replica',
      creds: CREDS,
      actor: 'tester',
    });
    expect(result.ok).toBe(true);
    const maintenance = seen.filter(
      (s) =>
        s.bin === 'psql' &&
        !s.args.includes('--version') &&
        !s.args.includes('-tAc') &&
        !s.args.join(' ').includes('server_version_num'),
    );
    // terminate + DROP + CREATE: todos via -d orig.
    expect(maintenance.length).toBeGreaterThanOrEqual(3);
    for (const call of maintenance) {
      const dIdx = call.args.indexOf('-d');
      expect(dIdx).toBeGreaterThanOrEqual(0);
      expect(call.args[dIdx + 1]).toBe('orig');
    }
    expect(
      maintenance.some((s) => /pg_terminate_backend/i.test(s.args.join(' '))),
    ).toBe(true);
    expect(
      maintenance.some((s) => /DROP DATABASE/i.test(s.args.join(' '))),
    ).toBe(true);
    expect(
      maintenance.some((s) => /CREATE DATABASE/i.test(s.args.join(' '))),
    ).toBe(true);
    // Nenhum comando usa banco de manutenção como conexão.
    for (const call of seen) {
      if (call.args.includes('--version')) continue;
      const dIdx = call.args.indexOf('-d');
      if (dIdx >= 0) expect(call.args[dIdx + 1]).not.toBe('postgres');
    }
  });

  it('origem igual ao destino (case-insensitive) aborta antes de qualquer comando', async () => {
    const { runner, seen } = makeFake();
    service.runner = runner;
    const result = await service.clone({
      sourceDb: 'Orig',
      destDb: 'oRiG',
      creds: CREDS,
      actor: 'tester',
    });
    expect(result.ok).toBe(false);
    expect(result.error ?? '').toMatch(
      /banco de origem e destino não podem ser iguais/i,
    );
    expect(seen).toHaveLength(0);
    expect(audit.record).not.toHaveBeenCalled();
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
    expect(seen.some((s) => /DROP DATABASE/i.test(s.args.join(' ')))).toBe(
      true,
    );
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
    await expect(service.listDatabases(CREDS, 'orig')).rejects.toThrow(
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
    expect(escapePgIdent('X"; DROP TABLE users; --')).toBe(
      '"X""; DROP TABLE users; --"',
    );
    const required = { ...CREDS, port: 5432 };
    const dump = buildPgDumpArgs(required, 'orig', 'C:\\x\\a.dump');
    expect(dump[0]).toBe('-h');
    expect(dump).toContain('-Fc');
    const restore = buildPgRestoreArgs(required, 'replica', 'C:\\x\\a.dump');
    expect(restore).toContain('replica');
    // psql (listagem e manutenção) conecta na origem, sem maintenanceDb.
    const list = buildListDatabasesArgs(required, 'orig');
    expect(list).toContain('-tAc');
    expect(list[list.indexOf('-d') + 1]).toBe('orig');
    const exec = buildPsqlExecArgs(required, 'SELECT 1', 'orig');
    expect(exec).toContain('-c');
    expect(exec[exec.indexOf('-d') + 1]).toBe('orig');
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
    const logPath = join(
      dataDir,
      'pgclone-logs',
      'replica',
      `${result.stamp}.log`,
    );
    const content = readFileSync(logPath, 'utf-8');
    for (const n of [1, 2, 3, 4, 5, 6]) {
      expect(content).toMatch(new RegExp(`Etapa ${n}/6`));
    }
  });

  describe('binário embarcado (app/bin/pgsql, padrão advpls)', () => {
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

  describe('seleção de binários por major do servidor', () => {
    const REQUIRED = { ...CREDS, port: 5432 };

    it('parse de --version extrai o major (função pura)', () => {
      expect(parsePgToolMajorVersion('pg_restore (PostgreSQL) 17.11')).toBe(17);
      expect(parsePgToolMajorVersion('psql (PostgreSQL) 16.9')).toBe(16);
      expect(parsePgToolMajorVersion('pg_dump (PostgreSQL) 10.23')).toBe(10);
      expect(parsePgToolMajorVersion('')).toBeNull();
      expect(parsePgToolMajorVersion('sem versão aqui')).toBeNull();
    });

    it('parse de server_version_num extrai o major (função pura)', () => {
      expect(parsePgServerMajorVersion('170011\n')).toBe(17);
      expect(parsePgServerMajorVersion('160002')).toBe(16);
      expect(parsePgServerMajorVersion('90601')).toBe(9);
      expect(parsePgServerMajorVersion('')).toBeNull();
      expect(parsePgServerMajorVersion('lixo')).toBeNull();
      // Saída real do psql com cabeçalho e rodapé
      expect(
        parsePgServerMajorVersion(
          'server_version_num\n--------------------\n160015\n(1 row)\n',
        ),
      ).toBe(16);
      expect(
        parsePgServerMajorVersion(
          'server_version_num\n------------------\n170011\n(1 row)\n',
        ),
      ).toBe(17);
    });

    it('pgServerVersionedPath aponta a instalação oficial do major', () => {
      const resolved = pgServerVersionedPath('pg_restore', 16);
      expect(resolved).toContain('16');
      expect(resolved).toContain('pg_restore');
    });

    it('pgMajorMismatchError cita os majors e orienta sem baixar nada', () => {
      const message = pgMajorMismatchError('pg_restore', 17, 16);
      expect(message).toContain('17');
      expect(message).toContain('16');
      expect(message).toContain('pg_restore');
      expect(message).toMatch(/client tools/i);
      expect(message).toMatch(/não baixa/i);
    });

    it('getServerMajorVersion lê SHOW server_version_num na origem (senha só via env)', async () => {
      const { runner, seen } = makeFake({ serverVersionNum: '160002\n' });
      service.runner = runner;
      const major = await service.getServerMajorVersion(REQUIRED, 'orig');
      expect(major).toBe(16);
      const show = seen.find((s) =>
        s.args.join(' ').includes('server_version_num'),
      );
      expect(show).toBeDefined();
      expect(show?.args[show.args.indexOf('-d') + 1]).toBe('orig');
      expect(show?.env?.PGPASSWORD).toBe(SECRET);
      expect(show?.args).not.toContain(SECRET);
      expect(JSON.stringify(show?.args)).not.toContain(SECRET);
    });

    it('getServerMajorVersion falha sem vazar a senha', async () => {
      service.runner = jest.fn(async () => {
        throw new Error(`password authentication failed for ${SECRET}`);
      });
      const error = await service
        .getServerMajorVersion(REQUIRED, 'orig')
        .catch((err) => err);
      expect(String(error?.message ?? error)).toMatch(
        /usuário ou senha inválidos/i,
      );
      expect(String(error?.message ?? error)).not.toContain(SECRET);
    });

    it('getServerMajorVersion sem psql vira erro amigável de ferramentas ausentes', async () => {
      const { runner } = makeFake({ missingBin: 'psql' });
      service.runner = runner;
      await expect(
        service.getServerMajorVersion(REQUIRED, 'orig'),
      ).rejects.toThrow(
        'ferramentas cliente Postgres não encontradas no servidor',
      );
    });

    it('friendlyAuthMessage: falha de login vira frase curta; resto passa', () => {
      expect(
        friendlyAuthMessage('password authentication failed for "x"'),
      ).toMatch(/usuário ou senha inválidos/i);
      expect(friendlyAuthMessage('FATAL: role "x" does not exist')).toMatch(
        /usuário ou senha inválidos/i,
      );
      expect(friendlyAuthMessage('connection refused')).toBeNull();
    });

    it('usa o embarcado quando os majors são iguais', async () => {
      const created = createEmbeddedDummies();
      try {
        const { runner, seen } = makeFake({
          serverVersionNum: '170011\n',
          toolVersions: { [created[0]]: '17.11' },
        });
        service.runner = runner;
        const bin = await service.resolveCompatiblePgBin('pg_dump', 17);
        expect(bin).toBe(created[0]);
        const result = await service.clone({
          sourceDb: 'orig',
          destDb: 'replica',
          creds: CREDS,
        });
        expect(result.ok).toBe(true);
        const dump = seen.find(
          (s) => !s.args.includes('--version') && s.args.includes('-Fc'),
        );
        expect(dump?.bin).toBe(created[0]);
      } finally {
        removeEmbeddedDummies(created);
      }
    });

    it('usa o binário do major do servidor quando o embarcado diverge', async () => {
      const created = createEmbeddedDummies();
      try {
        const fake16 = join(base, 'pgsql16', 'pg_dump.exe');
        mkdirSync(dirname(fake16), { recursive: true });
        writeFileSync(fake16, 'dummy');
        service.versionedBinPath = () => fake16;
        service.fileExists = (resolved) => resolved === fake16;
        const { runner } = makeFake({
          serverVersionNum: '160002\n',
          toolVersions: {
            [created[0]]: '17.11',
            [fake16]: '16.9',
            pg_dump: '17.11',
          },
        });
        service.runner = runner;
        const bin = await service.resolveCompatiblePgBin('pg_dump', 16);
        expect(bin).toBe(fake16);
      } finally {
        removeEmbeddedDummies(created);
      }
    });

    it('usa o PATH quando ele tem o major do servidor', async () => {
      const created = createEmbeddedDummies();
      try {
        const { runner } = makeFake({
          serverVersionNum: '160002\n',
          toolVersions: { [created[0]]: '17.11', pg_dump: '16.4' },
        });
        service.runner = runner;
        const bin = await service.resolveCompatiblePgBin('pg_dump', 16);
        expect(bin).toBe('pg_dump');
      } finally {
        removeEmbeddedDummies(created);
      }
    });

    it('sem alternativa compatível: segue com o embarcado e o clone falha com erro amigável', async () => {
      const created = createEmbeddedDummies();
      try {
        const { runner, seen } = makeFake({
          serverVersionNum: '160002\n',
          defaultToolVersion: '17.11',
        });
        service.runner = runner;
        // Seleção cai no fallback (embarcado 17, sem alternativa 16).
        const fallback = await service.resolveCompatiblePgBin('pg_restore', 16);
        expect(fallback).toBe(created[1]);
        const result = await service.clone({
          sourceDb: 'orig',
          destDb: 'replica',
          creds: CREDS,
        });
        expect(result.ok).toBe(false);
        expect(result.error ?? '').toContain('17');
        expect(result.error ?? '').toContain('16');
        expect(result.error ?? '').toMatch(/client tools/i);
        expect(result.error ?? '').toMatch(/não baixa/i);
        expect(result.error ?? '').not.toContain(SECRET);
        expect(JSON.stringify(audit.record.mock.calls)).not.toContain(SECRET);
        // Nenhum dump/restore chegou a rodar com binário incompatível.
        expect(
          seen.some(
            (s) => s.bin === 'pg_dump' && !s.args.includes('--version'),
          ),
        ).toBe(false);
        expect(
          seen.some(
            (s) => s.bin === 'pg_restore' && !s.args.includes('--version'),
          ),
        ).toBe(false);
      } finally {
        removeEmbeddedDummies(created);
      }
    });

    it('clone usa os binários do major do servidor de ponta a ponta', async () => {
      const created = createEmbeddedDummies();
      try {
        const dir16 = join(base, 'pgsql16');
        mkdirSync(dir16, { recursive: true });
        const dump16 = join(dir16, 'pg_dump.exe');
        const restore16 = join(dir16, 'pg_restore.exe');
        writeFileSync(dump16, 'dummy');
        writeFileSync(restore16, 'dummy');
        service.versionedBinPath = (tool) => join(dir16, `${tool}.exe`);
        service.fileExists = (resolved) =>
          resolved === dump16 || resolved === restore16;
        const { runner, seen } = makeFake({
          serverVersionNum: '160002\n',
          toolVersions: {
            [created[0]]: '17.11',
            [created[1]]: '17.11',
            [created[2]]: '17.11',
            [dump16]: '16.9',
            [restore16]: '16.9',
            pg_dump: '17.11',
            pg_restore: '17.11',
            psql: '16.9',
          },
        });
        service.runner = runner;
        const result = await service.clone({
          sourceDb: 'orig',
          destDb: 'replica',
          creds: CREDS,
          actor: 'tester',
        });
        expect(result.ok).toBe(true);
        const dump = seen.find(
          (s) => !s.args.includes('--version') && s.args.includes('-Fc'),
        );
        expect(dump?.bin).toBe(dump16);
        const restore = seen.find(
          (s) =>
            !s.args.includes('--version') &&
            s.bin !== 'psql' &&
            s.args.includes('replica'),
        );
        expect(restore?.bin).toBe(restore16);
        const psqlCalls = seen.filter(
          (s) => s.bin === 'psql' && !s.args.includes('--version'),
        );
        expect(psqlCalls.length).toBeGreaterThan(0);
        for (const call of seen) {
          if (call.args.includes('--version')) continue;
          expect(call.env?.PGPASSWORD).toBe(SECRET);
          expect(call.args).not.toContain(SECRET);
        }
        expect(JSON.stringify(audit.record.mock.calls)).not.toContain(SECRET);
      } finally {
        removeEmbeddedDummies(created);
      }
    });

    it('listDatabases usa o psql do major do servidor (conectado na origem)', async () => {
      const created = createEmbeddedDummies();
      try {
        const { runner, seen } = makeFake({
          serverVersionNum: '160002\n',
          databases: 'orig\nreplica\n',
          toolVersions: { [created[2]]: '17.11', psql: '16.9' },
        });
        service.runner = runner;
        const names = await service.listDatabases(CREDS, 'orig');
        expect(names).toEqual(['orig', 'replica']);
        const listing = seen.find((s) => s.args.includes('-tAc'));
        expect(listing?.bin).toBe('psql');
        expect(listing?.args[listing.args.indexOf('-d') + 1]).toBe('orig');
      } finally {
        removeEmbeddedDummies(created);
      }
    });
  });

  describe('embarcado versionado 15/16/17 (seleção por major)', () => {
    it('SUPPORTED_PG_MAJORS é [15, 16, 17]', () => {
      expect([...SUPPORTED_PG_MAJORS]).toEqual([15, 16, 17]);
    });

    it.each([15, 16, 17])(
      'pgBinEmbeddedPath(tool, %i) aponta pgsql/<major>/<tool>.exe',
      (major) => {
        const created = createEmbeddedDummiesForMajor(major);
        try {
          for (const tool of ['pg_dump', 'pg_restore', 'psql'] as const) {
            const expected = pgBinInstallPath(tool, major);
            expect(pgBinEmbeddedPath(tool, major)).toBe(expected);
            expect(expected).toContain(String(major));
          }
          expect(resolvePgBin('pg_dump', major)).toBe(created[0]);
        } finally {
          removeEmbeddedDummies(created);
        }
        expect(pgBinEmbeddedPath('pg_dump', major)).toBeNull();
      },
    );

    it.each([15, 16, 17])(
      'resolveCompatiblePgBin usa o embarcado do major %i com determinismo total (sem sondar PATH)',
      async (major) => {
        const created = createEmbeddedDummiesForMajor(major);
        try {
          const { runner } = makeFake({ defaultToolVersion: '99.0' });
          service.runner = runner;
          (runner as jest.Mock).mockClear();
          for (const tool of ['pg_dump', 'pg_restore', 'psql'] as const) {
            const bin = await service.resolveCompatiblePgBin(tool, major);
            const expected = pgBinInstallPath(tool, major);
            expect(bin).toBe(expected);
          }
          // Determinismo: nenhum --version foi sondado (retorno direto).
          expect(runner).not.toHaveBeenCalled();
          expect(created).toHaveLength(3);
        } finally {
          removeEmbeddedDummies(created);
        }
      },
    );

    it('fallback para o PATH quando o embarcado do major não existe', async () => {
      expect(pgBinEmbeddedPath('pg_dump', 16)).toBeNull();
      expect(pgBinEmbeddedPath('pg_dump')).toBeNull();
      const { runner } = makeFake({
        toolVersions: { pg_dump: '16.9', pg_restore: '16.9', psql: '16.9' },
      });
      service.runner = runner;
      expect(await service.resolveCompatiblePgBin('pg_dump', 16)).toBe(
        'pg_dump',
      );
      expect(await service.resolveCompatiblePgBin('pg_restore', 16)).toBe(
        'pg_restore',
      );
      expect(await service.resolveCompatiblePgBin('psql', 16)).toBe('psql');
    });

    it('fallback para C:\\Program Files do major quando embarcado ausente', async () => {
      const fake16 = join(base, 'pgsql16', 'pg_dump.exe');
      mkdirSync(dirname(fake16), { recursive: true });
      writeFileSync(fake16, 'dummy');
      service.versionedBinPath = () => fake16;
      service.fileExists = (resolved) => resolved === fake16;
      const { runner } = makeFake({
        toolVersions: { [fake16]: '16.9', pg_dump: '17.11' },
      });
      service.runner = runner;
      expect(pgBinEmbeddedPath('pg_dump', 16)).toBeNull();
      const bin = await service.resolveCompatiblePgBin('pg_dump', 16);
      expect(bin).toBe(fake16);
    });

    it.each([14, 18, 13, 99])(
      'major não homologado (%i) vira erro amigável exato',
      async (major) => {
        const expected = `Versão do servidor PostgreSQL (${major}) não homologada no PACA (suportados: 15, 16, 17).`;
        expect(pgUnsupportedServerMajorError(major)).toBe(expected);
        await expect(
          service.resolveCompatiblePgBin('pg_dump', major),
        ).rejects.toThrow(expected);
        await expect(
          service.ensureCompatibleBins(major, ['pg_dump']),
        ).rejects.toThrow(expected);
      },
    );

    it('clone com servidor não homologado retorna o erro amigável (sem vazar senha)', async () => {
      const { runner } = makeFake({ serverVersionNum: '140024\n' });
      service.runner = runner;
      const result = await service.clone({
        sourceDb: 'orig',
        destDb: 'replica',
        creds: CREDS,
      });
      expect(result.ok).toBe(false);
      expect(result.error ?? '').toBe(
        'Versão do servidor PostgreSQL (14) não homologada no PACA (suportados: 15, 16, 17).',
      );
      expect(result.error ?? '').not.toContain(SECRET);
      expect(JSON.stringify(audit.record.mock.calls)).not.toContain(SECRET);
    });
  });
});
