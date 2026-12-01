import Database from 'better-sqlite3';
import { AuditLogService } from './audit-log.service';
import { DatabaseService } from './database.service';
import { SettingsRepository } from './settings.repository';
import {
  currentEnvOrUndefined,
  enterEnv,
  envFromPayload,
  runWithEnv,
} from './env-context';
import { envContextMiddleware } from './env-context.middleware';

function memDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT NOT NULL,
      actor TEXT NOT NULL, action TEXT NOT NULL, target TEXT,
      result TEXT NOT NULL, detail TEXT
    );
  `);
  return db;
}

const wrap = (db: Database.Database) =>
  ({ instance: db }) as unknown as DatabaseService;

describe('contexto de ambiente (etiqueta da operação)', () => {
  it('getters do repositório seguem a etiqueta do contexto', () => {
    const r = new SettingsRepository(wrap(memDb()));
    r.writeEnvField('prod', 'binPath', 'C:/PROD/bin');
    r.writeEnvField('hml', 'binPath', 'C:/HML/bin');
    r.writeEnvField('hml', 'dbaPaths', ['C:/HML/dba']);
    expect(r.binPath()).toBe('C:/PROD/bin'); // sem contexto = padrão
    runWithEnv('hml', () => {
      expect(r.binPath()).toBe('C:/HML/bin');
      expect(r.dbaPaths()).toEqual(['C:/HML/dba']);
      expect(r.licensePath()).toBe(''); // nunca cai na Produção
    });
    runWithEnv('dev', () => {
      expect(r.binPath()).toBe('');
      expect(r.dbaPaths()).toEqual([]);
    });
  });

  it('requisições concorrentes não vazam a etiqueta entre si', async () => {
    const seen: string[] = [];
    const task = (env: 'hml' | 'dev', ms: number) =>
      runWithEnv(env, async () => {
        await new Promise((res) => setTimeout(res, ms));
        seen.push(`${env}:${currentEnvOrUndefined()}`);
      });
    await Promise.all([task('hml', 15), task('dev', 5)]);
    expect(seen.sort()).toEqual(['dev:dev', 'hml:hml']);
  });

  it('enterEnv fixa e limpa a etiqueta (laço do daemon)', async () => {
    await runWithEnv('prod', async () => {
      enterEnv('hml');
      await Promise.resolve();
      expect(currentEnvOrUndefined()).toBe('hml');
      enterEnv(undefined);
      await Promise.resolve();
      expect(currentEnvOrUndefined()).toBeUndefined();
    });
  });

  it('envFromPayload lê a etiqueta do payload do agendamento', () => {
    expect(envFromPayload(JSON.stringify({ env: 'hml', x: 1 }))).toBe('hml');
    expect(envFromPayload({ env: 'dev' })).toBe('dev');
    expect(envFromPayload(JSON.stringify({ env: 'xyz' }))).toBeUndefined();
    expect(envFromPayload('não é json')).toBeUndefined();
    expect(envFromPayload(null)).toBeUndefined();
    expect(envFromPayload(undefined)).toBeUndefined();
  });

  it('middleware: cabeçalho válido entra no contexto; inválido/ausente não', () => {
    const run = (header?: string) => {
      let seen: string | undefined = 'untouched';
      envContextMiddleware(
        {
          headers: header === undefined ? {} : { 'x-paca-env': header },
        } as never,
        {} as never,
        () => {
          seen = currentEnvOrUndefined();
        },
      );
      return seen;
    };
    expect(run('HML')).toBe('hml');
    expect(run('dev')).toBe('dev');
    expect(run('xyz')).toBeUndefined();
    expect(run()).toBeUndefined();
  });

  it('auditoria registra a etiqueta no detalhe quando há contexto', () => {
    const db = memDb();
    const audit = new AuditLogService(wrap(db));
    runWithEnv('hml', () =>
      audit.record({
        actor: 'ana',
        action: 'Aplicação de patch',
        result: 'success',
        detail: { patch: 'a.ptm' },
      }),
    );
    audit.record({ actor: 'ana', action: 'Outra', result: 'success' });
    const rows = db
      .prepare(`SELECT action, detail FROM audit_log ORDER BY id`)
      .all() as Array<{ action: string; detail: string | null }>;
    expect(JSON.parse(rows[0].detail as string)).toEqual({
      patch: 'a.ptm',
      env: 'hml',
    });
    expect(rows[1].detail).toBeNull(); // sem contexto: nada muda
  });
});
