import Database from 'better-sqlite3';
import { SettingsRepository } from './settings.repository';
import { DatabaseService } from './database.service';
import { migrateGlobalToEnvset } from './env-settings';

function memDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  return db;
}

function repo(db: Database.Database): SettingsRepository {
  return new SettingsRepository({ instance: db } as unknown as DatabaseService);
}

function put(db: Database.Database, k: string, v: string): void {
  db.prepare(`INSERT INTO settings (key, value) VALUES (?, ?)`).run(k, v);
}

describe('migrateGlobalToEnvset', () => {
  it('copia as chaves globais antigas para a etiqueta padrão (prod)', () => {
    const db = memDb();
    put(db, 'lastBinPath', 'C:\\TOTVS\\bin');
    put(db, 'lastLicensePath', 'C:\\TOTVS\\lic');
    put(db, 'lastDbaPath', 'C:\\TOTVS\\dba'); // legado string única
    put(db, 'lastTssPaths', JSON.stringify(['C:\\tss1', 'C:\\tss2']));
    put(db, 'lastRpoEnv', 'appserver_exc');
    expect(migrateGlobalToEnvset(db)).toBe(5);
    const r = repo(db);
    expect(r.getEnvOwn('prod', 'binPath')).toBe('C:\\TOTVS\\bin');
    expect(r.getEnvOwn('prod', 'dbaPaths')).toEqual(['C:\\TOTVS\\dba']);
    expect(r.getEnvOwn('prod', 'tssPaths')).toEqual(['C:\\tss1', 'C:\\tss2']);
    expect(r.getEnvOwn('prod', 'rpoEnv')).toBe('appserver_exc');
    expect(r.getEnvOwn('hml', 'binPath')).toBe('');
  });

  it('é idempotente e não sobrescreve o que já existe em envset', () => {
    const db = memDb();
    put(db, 'lastBinPath', 'C:\\antigo');
    migrateGlobalToEnvset(db);
    db.prepare(`UPDATE settings SET value = ? WHERE key = ?`).run(
      'C:\\novo',
      'envset.prod.binPath',
    );
    expect(migrateGlobalToEnvset(db)).toBe(0);
    expect(repo(db).getEnvOwn('prod', 'binPath')).toBe('C:\\novo');
  });

  it('banco sem configuração não grava nada', () => {
    const db = memDb();
    expect(migrateGlobalToEnvset(db)).toBe(0);
  });

  it('respeita env.default quando não é prod', () => {
    const db = memDb();
    put(db, 'env.default', 'hml');
    put(db, 'lastBinPath', 'C:\\bin');
    migrateGlobalToEnvset(db);
    expect(repo(db).getEnvOwn('hml', 'binPath')).toBe('C:\\bin');
  });
});

describe('SettingsRepository — conjunto por etiqueta', () => {
  it('hml: valor próprio vence herança e global', () => {
    const db = memDb();
    const r = repo(db);
    put(db, 'lastBinPath', 'C:\global');
    r.setEnvOwn('prod', 'binPath', 'C:\prod');
    r.setEnvOwn('hml', 'binPath', 'C:\hml');
    expect(r.resolveEnv('hml', 'binPath')).toBe('C:\hml');
  });

  it('transição: na padrão a chave global vence o espelho envset', () => {
    const db = memDb();
    const r = repo(db);
    put(db, 'lastBinPath', 'C:\global-novo');
    r.setEnvOwn('prod', 'binPath', 'C:\espelho-velho');
    expect(r.resolveEnv('prod', 'binPath')).toBe('C:\global-novo');
  });

  it('herda de outra etiqueta quando o campo está vazio', () => {
    const r = repo(memDb());
    r.setEnvOwn('prod', 'licensePath', 'C:\\lic');
    r.setEnvInherit('hml', 'licensePath', 'prod');
    expect(r.resolveEnv('hml', 'licensePath')).toBe('C:\\lic');
    r.setEnvOwn('hml', 'licensePath', 'C:\\lic-hml');
    expect(r.resolveEnv('hml', 'licensePath')).toBe('C:\\lic-hml');
  });

  it('segue cadeia de herança (dev → hml → prod) e remove a herança', () => {
    const r = repo(memDb());
    r.setEnvOwn('prod', 'dbaPaths', ['C:\\dba']);
    r.setEnvInherit('hml', 'dbaPaths', 'prod');
    r.setEnvInherit('dev', 'dbaPaths', 'hml');
    expect(r.resolveEnv('dev', 'dbaPaths')).toEqual(['C:\\dba']);
    r.setEnvInherit('dev', 'dbaPaths', null);
    expect(r.resolveEnv('dev', 'dbaPaths')).toEqual([]);
  });

  it('ciclo de herança não trava e devolve vazio', () => {
    const r = repo(memDb());
    r.setEnvInherit('hml', 'licensePath', 'dev');
    r.setEnvInherit('dev', 'licensePath', 'hml');
    expect(r.resolveEnv('hml', 'licensePath')).toBe('');
  });

  it('pasta bin nunca herda: recusa gravar e ignora valor legado', () => {
    const db = memDb();
    const r = repo(db);
    r.setEnvOwn('prod', 'binPath', 'C:\prod');
    expect(() => r.setEnvInherit('hml', 'binPath', 'prod')).toThrow();
    expect(() => r.setEnvInherit('hml', 'tssPaths', 'prod')).toThrow();
    put(db, 'envset.hml.inherit', JSON.stringify({ binPath: 'prod' }));
    expect(r.getEnvInherit('hml')).toEqual({});
    expect(r.resolveEnv('hml', 'binPath')).toBe('');
  });

  it('etiqueta não herda dela mesma', () => {
    expect(() =>
      repo(memDb()).setEnvInherit('hml', 'licensePath', 'hml'),
    ).toThrow();
  });

  it('SEGURANÇA: hml/dev nunca caem na configuração global (que é da Produção)', () => {
    const db = memDb();
    put(db, 'lastBinPath', 'C:\\PRODUCAO\\bin');
    put(db, 'lastDbaPaths', JSON.stringify(['C:\\PRODUCAO\\dba']));
    const r = repo(db);
    expect(r.resolveEnv('hml', 'binPath')).toBe('');
    expect(r.resolveEnv('dev', 'dbaPaths')).toEqual([]);
    // a padrão ainda enxerga o global (instalação não migrada / escrita antiga)
    expect(r.resolveEnv('prod', 'binPath')).toBe('C:\\PRODUCAO\\bin');
    expect(r.resolveEnv('prod', 'dbaPaths')).toEqual(['C:\\PRODUCAO\\dba']);
  });

  it('herança inválida gravada à mão é ignorada', () => {
    const db = memDb();
    put(
      db,
      'envset.hml.inherit',
      JSON.stringify({ binPath: 'xyz', foo: 'prod' }),
    );
    expect(repo(db).getEnvInherit('hml')).toEqual({});
  });

  it('writeEnvField: prod grava global + espelho; hml grava só envset', () => {
    const db = memDb();
    const r = repo(db);
    r.writeEnvField('prod', 'dbaPaths', ['C:\a', 'C:\b', 'C:\a']);
    expect(r.get('lastDbaPath')).toBe('C:\a');
    expect(r.getArray('lastDbaPaths')).toEqual(['C:\a', 'C:\b']);
    expect(r.getEnvOwn('prod', 'dbaPaths')).toEqual(['C:\a', 'C:\b']);
    r.writeEnvField('hml', 'dbaPaths', ['C:\h']);
    r.writeEnvField('hml', 'binPath', 'C:\hbin');
    expect(r.getArray('lastDbaPaths')).toEqual(['C:\a', 'C:\b']); // intacto
    expect(r.get('lastBinPath')).toBeNull();
    expect(r.resolveEnv('hml', 'dbaPaths')).toEqual(['C:\h']);
  });

  it('overlayForEnv: prod devolve igual; hml troca as chaves de pasta', () => {
    const db = memDb();
    const r = repo(db);
    put(db, 'lastBinPath', 'C:\PROD');
    put(db, 'envTag.svc', 'Produção');
    r.writeEnvField('hml', 'tssPaths', ['C:\htss']);
    const all = r.all();
    expect(r.overlayForEnv(all, 'prod')).toBe(all);
    const hml = r.overlayForEnv(all, 'hml');
    expect(hml.lastBinPath).toBe('');
    expect(hml.lastTssPath).toBe('C:\htss');
    expect(JSON.parse(hml.lastTssPaths)).toEqual(['C:\htss']);
    expect(hml['envTag.svc']).toBe('Produção'); // outras chaves intactas
  });

  it('envFromHeader: inválido/ausente cai na padrão', () => {
    const r = repo(memDb());
    expect(r.envFromHeader('HML')).toBe('hml');
    expect(r.envFromHeader('xyz')).toBe('prod');
    expect(r.envFromHeader(undefined)).toBe('prod');
  });
});
