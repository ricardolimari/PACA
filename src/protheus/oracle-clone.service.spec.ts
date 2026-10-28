import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  buildConnectDescriptor,
  buildExpdpParfile,
  buildImpdpParfile,
  buildSqlplusScript,
  escapeOraIdent,
  friendlyAuthMessage,
  normalizeOracleServiceKind,
  ORACLE_CLIENT_TOOLS_MISSING_ERROR,
  ORACLE_CLONE_COMMAND_TIMEOUT_MS,
  OracleCloneService,
  type OracleCloneCreds,
  type OracleCloneRunResult,
} from './oracle-clone.service';
import { AuditLogService } from '../persistence';
import { pacaConfig } from '../config/paca.config';

const SECRET = 'S3nh4-Sup3r-S3cr3t4';
const CREDS: OracleCloneCreds = {
  host: 'oraserver',
  port: 1521,
  service: 'ORCL',
  user: 'system',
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
    schemas: string;
    failDbaUsers: boolean;
    failBin: string;
    failOnArgs: RegExp;
    failMessage: string;
    missingBin: string;
  }>,
) {
  const seen: SeenCall[] = [];
  const scripts: string[] = [];
  const parfiles: string[] = [];
  const runner = jest.fn(
    async (
      bin: string,
      args: string[],
      opts?: { env?: NodeJS.ProcessEnv },
    ): Promise<OracleCloneRunResult> => {
      seen.push({ bin, args, env: opts?.env });
      if (behavior?.missingBin === bin && args.includes('-help')) {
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
      if (bin === 'sqlplus') {
        const at = args.find((a) => a.startsWith('@'));
        if (at) {
          try {
            scripts.push(readFileSync(at.slice(1), 'utf-8'));
          } catch {
            /* script pode já ter sido removido */
          }
        }
        const script = scripts[scripts.length - 1] ?? '';
        if (/dba_users/i.test(script) && behavior?.failDbaUsers) {
          throw new Error('ORA-00942: table or view does not exist');
        }
        if (/FROM\s+(dba_users|all_users)/i.test(script)) {
          return { stdout: behavior?.schemas ?? 'ORIG\nREPLICA\n', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      }
      if (bin === 'expdp' || bin === 'impdp') {
        const pf = args.find((a) => a.startsWith('parfile='));
        if (pf) {
          try {
            parfiles.push(readFileSync(pf.slice('parfile='.length), 'utf-8'));
          } catch {
            /* parfile pode já ter sido removido */
          }
        }
        return { stdout: '', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    },
  );
  return { runner, seen, scripts, parfiles };
}

describe('OracleCloneService', () => {
  let base: string;
  let dataDir: string;
  let audit: { record: jest.Mock };
  let service: OracleCloneService;
  const originalDataDir = pacaConfig.dataDir;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'paca-oracleclone-test-'));
    dataDir = join(base, 'data');
    pacaConfig.dataDir = dataDir;
    audit = { record: jest.fn() };
    service = new OracleCloneService(audit as unknown as AuditLogService);
  });

  afterEach(() => {
    pacaConfig.dataDir = originalDataDir;
    rmSync(base, { recursive: true, force: true });
  });

  it('listDatabases monta sqlplus com CONNECT e devolve os schemas', async () => {
    const { runner, seen, scripts } = makeFake({ schemas: 'ORIG\nREPLICA\n' });
    service.runner = runner;
    const names = await service.listDatabases(CREDS);
    expect(names).toEqual(['ORIG', 'REPLICA']);
    const sqlplus = seen.find(
      (s) => s.bin === 'sqlplus' && s.args.some((a) => a.startsWith('@')),
    );
    expect(sqlplus).toBeDefined();
    expect(scripts.join('\n')).toMatch(/dba_users/i);
    expect(scripts.join('\n')).toMatch(
      /CONNECT\s+"system"\/".*"@\/\/oraserver:1521\/ORCL/,
    );
    // Senha via script/parfile apagado em seguida (nunca em argv).
    expect(sqlplus?.env?.PACA_ORACLE_PASSWORD).toBe(SECRET);
    expect(
      JSON.stringify(seen.map((s) => ({ bin: s.bin, args: s.args }))),
    ).not.toContain(SECRET);
  });

  it('listDatabases sem acesso a dba_users cai para all_users', async () => {
    const { runner } = makeFake({
      schemas: 'APP\n',
      failDbaUsers: true,
    });
    service.runner = runner;
    const names = await service.listDatabases(CREDS);
    expect(names).toEqual(['APP']);
  });

  it('clone monta expdp, DROP/CREATE e impdp na ordem', async () => {
    const { runner, seen, scripts, parfiles } = makeFake();
    service.runner = runner;
    const result = await service.clone({
      sourceSchema: 'orig',
      destSchema: 'replica',
      creds: CREDS,
      actor: 'tester',
    });
    expect(result.ok).toBe(true);

    const expIdx = seen.findIndex(
      (s) => s.bin === 'expdp' && !s.args.includes('-help'),
    );
    const dropIdx = scripts.findIndex((s) => /DROP USER/i.test(s));
    const createIdx = scripts.findIndex((s) => /CREATE USER/i.test(s));
    const impIdx = seen.findIndex(
      (s) => s.bin === 'impdp' && !s.args.includes('-help'),
    );
    expect(expIdx).toBeGreaterThanOrEqual(0);
    expect(dropIdx).toBeGreaterThanOrEqual(0);
    expect(createIdx).toBeGreaterThan(dropIdx);
    expect(impIdx).toBeGreaterThanOrEqual(0);

    // Ordem entre ferramentas: expdp antes do DROP, impdp depois do CREATE.
    const dropCallIdx = seen.findIndex(
      (s, i) =>
        s.bin === 'sqlplus' &&
        i > expIdx &&
        /DROP USER/i.test(scripts.join('\n')),
    );
    expect(dropCallIdx).toBeGreaterThan(expIdx);
    expect(impIdx).toBeGreaterThan(dropCallIdx);

    // expdp do schema origem (parfile com schemas=ORIG).
    const expPar = parfiles.find((p) => /schemas=/i.test(p));
    expect(expPar).toMatch(/schemas=ORIG/);
    expect(expPar).toMatch(/directory=PACA_DP/);
    expect(expPar).toMatch(/dumpfile=.*\.dmp/);

    // DROP USER destino CASCADE + CREATE USER.
    expect(scripts[dropIdx]).toMatch(/DROP USER "REPLICA" CASCADE/i);
    expect(scripts[createIdx]).toMatch(/CREATE USER "REPLICA" IDENTIFIED BY/i);

    // impdp com remap_schema=ORIG:REPLICA.
    const impPar = parfiles.find((p) => /remap_schema=/i.test(p));
    expect(impPar).toMatch(/remap_schema=ORIG:REPLICA/i);

    // Senha nunca em argv (vai em script/parfile apagado em seguida).
    expect(JSON.stringify(seen.map((s) => s.args))).not.toContain(SECRET);

    // Parfiles/scripts com senha são apagados após o uso.
    const leftovers = readdirSync(join(dataDir, 'oracleclone-staging')).filter(
      (f) => f.endsWith('.par') || f.endsWith('.sql'),
    );
    expect(leftovers).toEqual([]);

    // .dmp ficou no staging default sob PACA_DATA_DIR.
    expect(result.dumpPath ?? '').toContain(dataDir);
    // Senha do destino recriado volta só no resultado.
    expect(result.destPassword).toBeTruthy();
    // Auditoria sem senha alguma.
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        actor: 'tester',
        action: 'Réplica Oracle',
        target: 'ORIG -> REPLICA',
        result: 'success',
      }),
    );
    expect(JSON.stringify(audit.record.mock.calls)).not.toContain(SECRET);
    expect(JSON.stringify(audit.record.mock.calls)).not.toContain(
      String(result.destPassword),
    );
    // Log em arquivo com as etapas e sem senhas.
    const log = await service.cloneLog('REPLICA');
    expect(log.log).toMatch(/expdp/i);
    expect(log.log).toMatch(/impdp/i);
    expect(JSON.stringify(log)).not.toContain(SECRET);
  });

  it('destino inexistente (ORA-01918 no DROP) prossegue e cria', async () => {
    const { runner } = makeFake({
      failBin: 'sqlplus',
      failOnArgs: /DROP USER/i,
      failMessage: 'ORA-01918: user does not exist',
    });
    service.runner = runner;
    const result = await service.clone({
      sourceSchema: 'orig',
      destSchema: 'replica_nova',
      creds: CREDS,
    });
    expect(result.ok).toBe(true);
  });

  it('expdp ausente vira erro amigável (sem baixar/instalar nada)', async () => {
    const { runner } = makeFake({ missingBin: 'expdp' });
    service.runner = runner;
    const result = await service.clone({
      sourceSchema: 'orig',
      destSchema: 'replica',
      creds: CREDS,
    });
    expect(result.ok).toBe(false);
    expect(result.error ?? '').toContain(
      'ferramentas cliente Oracle não encontradas no servidor',
    );
    expect(result.error ?? '').not.toContain(SECRET);
    expect(JSON.stringify(audit.record.mock.calls)).not.toContain(SECRET);
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ result: 'failure' }),
    );
  });

  it('listDatabases sem sqlplus vira o mesmo erro amigável', async () => {
    const { runner } = makeFake({ missingBin: 'sqlplus' });
    service.runner = runner;
    await expect(service.listDatabases(CREDS)).rejects.toThrow(
      'ferramentas cliente Oracle não encontradas no servidor',
    );
  });

  it('erro de execução nunca vaza a senha (resultado, log e auditoria)', async () => {
    const { runner } = makeFake({
      failBin: 'expdp',
      failMessage: `permission denied for ${SECRET} object`,
    });
    service.runner = runner;
    const result = await service.clone({
      sourceSchema: 'orig',
      destSchema: 'replica',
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
      sourceSchema: 'orig',
      destSchema: 'replica',
      creds: {
        host: 'oraserver',
        service: 'ORCL',
        user: 'system',
        password: '',
      },
    });
    expect(result.ok).toBe(false);
    expect(result.error ?? '').toMatch(/password/i);
    expect(result.error ?? '').not.toContain(SECRET);
    expect(seen).toHaveLength(0);
  });

  it('schemas iguais falham sem tocar em binários', async () => {
    const { runner, seen } = makeFake();
    service.runner = runner;
    const result = await service.clone({
      sourceSchema: 'orig',
      destSchema: 'ORIG',
      creds: CREDS,
    });
    expect(result.ok).toBe(false);
    expect(result.error ?? '').toMatch(/mesmo schema/i);
    expect(seen).toHaveLength(0);
  });

  it('builders montam parfiles, script sqlplus e descritor de conexão', () => {
    const required = {
      ...CREDS,
      port: 1521,
      service: 'ORCL',
      serviceKind: 'service' as const,
    };
    expect(buildConnectDescriptor(required)).toBe('//oraserver:1521/ORCL');
    expect(buildConnectDescriptor({ ...required, serviceKind: 'sid' })).toBe(
      'oraserver:1521:ORCL',
    );
    const exp = buildExpdpParfile({
      creds: required,
      sourceSchema: 'ORIG',
      dpDirectory: 'PACA_DP',
      dumpFile: 'ORIG_x.dmp',
      logFile: 'exp.log',
    });
    expect(exp).toMatch(/schemas=ORIG/);
    expect(exp).toMatch(/directory=PACA_DP/);
    expect(exp).toMatch(/dumpfile=ORIG_x\.dmp/);
    const imp = buildImpdpParfile({
      creds: required,
      sourceSchema: 'ORIG',
      destSchema: 'REPLICA',
      dpDirectory: 'PACA_DP',
      dumpFile: 'ORIG_x.dmp',
      logFile: 'imp.log',
    });
    expect(imp).toMatch(/remap_schema=ORIG:REPLICA/);
    const script = buildSqlplusScript({
      creds: required,
      statements: ['SELECT 1 FROM DUAL'],
    });
    expect(script).toMatch(/CONNECT\s+"system"\/".*"@\/\/oraserver:1521\/ORCL/);
    expect(script).toContain('SELECT 1 FROM DUAL;');
    expect(escapeOraIdent('A"B')).toBe('"A""B"');
  });

  it('timeouts longos (EXPDP/IMPDP de schemas grandes)', () => {
    expect(ORACLE_CLONE_COMMAND_TIMEOUT_MS).toBeGreaterThanOrEqual(3_600_000);
    expect(ORACLE_CLIENT_TOOLS_MISSING_ERROR).toContain(
      'ferramentas cliente Oracle não encontradas no servidor',
    );
  });

  it('friendlyAuthMessage: ORA-01017 vira frase curta; resto passa', () => {
    expect(
      friendlyAuthMessage('ORA-01017: invalid username/password; logon denied'),
    ).toMatch(/usuário ou senha inválidos/i);
    expect(friendlyAuthMessage('ORA-12154: TNS:could not resolve')).toBeNull();
  });

  it('normalizeOracleServiceKind: só "sid" vira sid; resto é service', () => {
    expect(normalizeOracleServiceKind('sid')).toBe('sid');
    expect(normalizeOracleServiceKind('SID')).toBe('sid');
    expect(normalizeOracleServiceKind('service')).toBe('service');
    expect(normalizeOracleServiceKind(undefined)).toBe('service');
    expect(normalizeOracleServiceKind('')).toBe('service');
  });

  it('log em arquivo registra as 6 etapas do clone', async () => {
    const { runner } = makeFake();
    service.runner = runner;
    const result = await service.clone({
      sourceSchema: 'orig',
      destSchema: 'replica',
      creds: CREDS,
    });
    expect(result.ok).toBe(true);
    const logPath = join(
      dataDir,
      'oracleclone-logs',
      'REPLICA',
      `${result.stamp}.log`,
    );
    const content = readFileSync(logPath, 'utf-8');
    for (const n of [1, 2, 3, 4, 5, 6]) {
      expect(content).toMatch(new RegExp(`Etapa ${n}/6`));
    }
  });
});
