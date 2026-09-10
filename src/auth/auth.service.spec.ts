import Database from 'better-sqlite3';
import { AuthService } from './auth.service';
import { UsersRepository } from './users.repository';
import { SettingsRepository } from '../persistence/settings.repository';
import { AuditLogService } from '../persistence/audit-log.service';
import type { DatabaseService } from '../persistence/database.service';

function makeAuth() {
  const mem = new Database(':memory:');
  mem.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp TEXT NOT NULL,
      actor TEXT NOT NULL,
      action TEXT NOT NULL,
      target TEXT,
      result TEXT NOT NULL,
      detail TEXT
    );
  `);
  const db = { instance: mem } as DatabaseService;
  const users = new UsersRepository(db);
  const settings = new SettingsRepository(db);
  const audit = new AuditLogService(db);
  const auditSpy = jest.spyOn(audit, 'record');
  const service = new AuthService(users, settings, db, audit);
  return { service, users, settings, auditSpy, mem };
}

describe('AuthService (setup/login/sessão)', () => {
  it('setup cria o admin inicial quando a tabela está vazia', async () => {
    const { service, users } = makeAuth();
    const result = await service.setup('admin', 'senha-secreta-123');
    expect(result.user.username).toBe('admin');
    expect(result.user.role).toBe('admin');
    expect(result.token).toContain('.');
    expect(users.count()).toBe(1);
  });

  it('setup rejeita senha curta e bloqueia quando já há usuário', async () => {
    const { service } = makeAuth();
    await expect(service.setup('admin', 'curta')).rejects.toThrow(
      'ao menos 8 caracteres',
    );
    await service.setup('admin', 'senha-secreta-123');
    await expect(
      service.setup('outro', 'outra-senha-123'),
    ).rejects.toThrow('configuração inicial já foi concluída');
  });

  it('login emite token e logout invalida a sessão', async () => {
    const { service } = makeAuth();
    await service.setup('admin', 'senha-secreta-123');
    const logged = await service.login('admin', 'senha-secreta-123');
    expect(service.verifyToken(logged.token)?.username).toBe('admin');
    await service.logout(logged.token);
    expect(service.verifyToken(logged.token)).toBeNull();
  });

  it('login falha com mensagem genérica (usuário inexistente ou senha errada)', async () => {
    const { service } = makeAuth();
    await service.setup('admin', 'senha-secreta-123');
    await expect(service.login('admin', 'senha-errada-123')).rejects.toThrow(
      'Usuário ou senha inválidos.',
    );
    await expect(service.login('ninguem', 'qualquer-123')).rejects.toThrow(
      'Usuário ou senha inválidos.',
    );
  });

  it('token adulterado ou com assinatura inválida é rejeitado', async () => {
    const { service } = makeAuth();
    await service.setup('admin', 'senha-secreta-123');
    const logged = await service.login('admin', 'senha-secreta-123');
    const parts = logged.token.split('.');
    const tampered = `${parts[0]}.${parts[1]}.${parts[2]}.${'0'.repeat(64)}`;
    expect(service.verifyToken(tampered)).toBeNull();
    expect(service.verifyToken('formato-invalido')).toBeNull();
    // Token válido continua funcionando após as tentativas inválidas.
    expect(service.verifyToken(logged.token)?.username).toBe('admin');
  });

  it('segredo HMAC é gerado uma vez e persistido em settings', async () => {
    const { service, settings } = makeAuth();
    expect(settings.get('auth.secret')).toBeNull();
    await service.setup('admin', 'senha-secreta-123');
    const first = settings.get('auth.secret');
    expect(first).toBeTruthy();
    await service.login('admin', 'senha-secreta-123');
    expect(settings.get('auth.secret')).toBe(first);
  });

  it('auditoria registra o nome do usuário logado (actor)', async () => {
    const { service, auditSpy } = makeAuth();
    await service.setup('admin', 'senha-secreta-123');
    await service.login('admin', 'senha-secreta-123');
    const actors = auditSpy.mock.calls.map((call) => call[0].actor);
    expect(actors).toContain('admin');
  });
});
