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
      active INTEGER NOT NULL DEFAULT 1,
      must_change_password INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE TABLE sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_activity TEXT,
      pending_close_at TEXT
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
    await expect(service.setup('outro', 'outra-senha-123')).rejects.toThrow(
      'configuração inicial já foi concluída',
    );
  });

  it('login emite token e logout invalida a sessão', async () => {
    const { service } = makeAuth();
    await service.setup('admin', 'senha-secreta-123');
    const logged = await service.login('admin', 'senha-secreta-123');
    expect(service.verifyToken(logged.token)?.username).toBe('admin');
    await service.logout(logged.token);
    expect(service.verifyToken(logged.token)).toBeNull();
  });

  it('sessão só expira por ociosidade: quem segue usando depois de 3 h do login continua logado', async () => {
    const { service, mem } = makeAuth();
    await service.setup('admin', 'senha-secreta-123');
    const logged = await service.login('admin', 'senha-secreta-123');
    const threeHoursAgo = new Date(Date.now() - 3 * 3600 * 1000).toISOString();
    // login há 3 h, mas com requisição agora há pouco (usuário trabalhando)
    mem
      .prepare(`UPDATE sessions SET created_at = ?, last_activity = ?`)
      .run(threeHoursAgo, new Date().toISOString());
    expect(service.verifyToken(logged.token)?.username).toBe('admin');
  });

  it('sessão ociosa por mais de 2 h cai na próxima requisição (sem esperar a limpeza periódica)', async () => {
    const { service, mem } = makeAuth();
    await service.setup('admin', 'senha-secreta-123');
    const logged = await service.login('admin', 'senha-secreta-123');
    const threeHoursAgo = new Date(Date.now() - 3 * 3600 * 1000).toISOString();
    mem.prepare(`UPDATE sessions SET last_activity = ?`).run(threeHoursAgo);
    expect(service.verifyToken(logged.token)).toBeNull();
    // a sessão foi apagada: nem repetindo volta
    expect(service.verifyToken(logged.token)).toBeNull();
  });

  it('sessão sem atividade registrada usa a data do login como referência de ociosidade', async () => {
    const { service, mem } = makeAuth();
    await service.setup('admin', 'senha-secreta-123');
    const logged = await service.login('admin', 'senha-secreta-123');
    mem
      .prepare(`UPDATE sessions SET last_activity = NULL, created_at = ?`)
      .run(new Date(Date.now() - 3 * 3600 * 1000).toISOString());
    expect(service.verifyToken(logged.token)).toBeNull();
  });

  it('o teto absoluto da sessão é de 24 h (o token não morre mais aos 120 min)', async () => {
    const { service } = makeAuth();
    await service.setup('admin', 'senha-secreta-123');
    const logged = await service.login('admin', 'senha-secreta-123');
    const ms = Date.parse(logged.expiresAt) - Date.now();
    expect(ms).toBeGreaterThan(23 * 3600 * 1000);
    expect(ms).toBeLessThanOrEqual(24 * 3600 * 1000);
  });

  it('fechar a aba só marca a sessão (logoff adiado) e a volta da página desfaz', async () => {
    const { service, mem } = makeAuth();
    await service.setup('admin', 'senha-secreta-123');
    const a = await service.login('admin', 'senha-secreta-123');
    service.markClosing(a.token);
    // Marca presente, mas a sessão continua viva na janela de graça
    const marked = mem
      .prepare(`SELECT pending_close_at FROM sessions ORDER BY id DESC LIMIT 1`)
      .get() as { pending_close_at: string | null };
    expect(marked.pending_close_at).toBeTruthy();
    // Volta da página (F5/reabrir): o próximo request autenticado limpa a
    // marca e a sessão sobrevive — atualizar não perde o login.
    expect(service.verifyToken(a.token)?.username).toBe('admin');
    const cleared = mem
      .prepare(`SELECT pending_close_at FROM sessions ORDER BY id DESC LIMIT 1`)
      .get() as { pending_close_at: string | null };
    expect(cleared.pending_close_at).toBeNull();
  });

  it('sessão marcada sem volta da página é apagada pelo prune (graça vencida)', async () => {
    const { service, mem } = makeAuth();
    await service.setup('admin', 'senha-secreta-123');
    const a = await service.login('admin', 'senha-secreta-123');
    service.markClosing(a.token);
    // Simula a janela de graça vencida sem volta da página
    mem
      .prepare(`UPDATE sessions SET pending_close_at = ?`)
      .run(new Date(Date.now() - 60_000).toISOString());
    // Qualquer request autenticado roda o prune — aqui, de outra sessão
    const b = await service.login('admin', 'senha-secreta-123');
    expect(service.verifyToken(b.token)?.username).toBe('admin');
    expect(service.verifyToken(a.token)).toBeNull();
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

  it('auditoria registra o setup e login/logout não gravam auth.login/auth.logout', async () => {
    const { service, auditSpy } = makeAuth();
    await service.setup('admin', 'senha-secreta-123');
    const logged = await service.login('admin', 'senha-secreta-123');
    await service.logout(logged.token);
    const actors = auditSpy.mock.calls.map((call) => call[0].actor);
    expect(actors).toContain('admin');
    const actions = auditSpy.mock.calls.map((call) => call[0].action);
    expect(actions).not.toContain('auth.login');
    expect(actions).not.toContain('auth.logout');
  });

  it('gestão de usuários: criar, trocar papel e desativar/reativar', async () => {
    const { service } = makeAuth();
    const root = await service.setup('root', 'senha-secreta-123');
    const created = await service.createUser(
      root.user,
      'operador',
      'outra-senha-123',
      'operator',
    );
    expect(created.username).toBe('operador');
    expect(created.role).toBe('operator');
    expect(created.active).toBe(true);
    expect(service.listUsers()).toHaveLength(2);
    await expect(
      service.createUser(root.user, 'operador', 'outra-senha-123', 'viewer'),
    ).rejects.toThrow('já existe');
    await expect(
      service.createUser(root.user, 'novo', 'curta', 'viewer'),
    ).rejects.toThrow('ao menos 8 caracteres');

    const changed = await service.updateUserRole(
      root.user,
      created.id,
      'viewer',
    );
    expect(changed.role).toBe('viewer');
    const off = await service.setUserActive(root.user, created.id, false);
    expect(off.active).toBe(false);
    // Desativado não loga nem mantém sessão válida.
    await expect(service.login('operador', 'outra-senha-123')).rejects.toThrow(
      'desativado',
    );
    const on = await service.setUserActive(root.user, created.id, true);
    expect(on.active).toBe(true);
  });

  it('usuário criado com "trocar a senha no primeiro acesso" entra marcado e só sai da marca trocando a senha', async () => {
    const { service, auditSpy } = makeAuth();
    const root = await service.setup('root', 'senha-secreta-123');
    const created = await service.createUser(
      root.user,
      'novato',
      'senha-provisoria-1',
      'operator',
      true,
    );
    expect(created.mustChangePassword).toBe(true);
    expect(
      service.listUsers().find((u) => u.username === 'novato')
        ?.mustChangePassword,
    ).toBe(true);
    // sem a marca: padrão
    const normal = await service.createUser(
      root.user,
      'normal',
      'senha-normal-123',
      'viewer',
    );
    expect(normal.mustChangePassword).toBe(false);

    const logged = await service.login('novato', 'senha-provisoria-1');
    expect(logged.user.mustChangePassword).toBe(true);
    expect(service.verifyToken(logged.token)?.mustChangePassword).toBe(true);

    await expect(
      service.changePassword(logged.user, 'errada-errada', 'nova-senha-1234'),
    ).rejects.toThrow('Senha atual incorreta');
    await expect(
      service.changePassword(logged.user, 'senha-provisoria-1', 'curta'),
    ).rejects.toThrow('ao menos 8 caracteres');
    await expect(
      service.changePassword(
        logged.user,
        'senha-provisoria-1',
        'senha-provisoria-1',
      ),
    ).rejects.toThrow('diferente da atual');

    await service.changePassword(
      logged.user,
      'senha-provisoria-1',
      'nova-senha-1234',
    );
    expect(service.verifyToken(logged.token)?.mustChangePassword).toBe(false);
    expect(
      service.listUsers().find((u) => u.username === 'novato')
        ?.mustChangePassword,
    ).toBe(false);
    // a senha antiga deixa de valer; a nova entra sem marca
    await expect(service.login('novato', 'senha-provisoria-1')).rejects.toThrow(
      'inválidos',
    );
    const again = await service.login('novato', 'nova-senha-1234');
    expect(again.user.mustChangePassword).toBe(false);
    expect(auditSpy).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'Troca de senha', actor: 'novato' }),
    );
  });

  it('nunca remove o último admin ativo nem a si mesmo', async () => {
    const { service } = makeAuth();
    const root = await service.setup('root', 'senha-secreta-123');
    await expect(
      service.updateUserRole(root.user, root.user.id, 'viewer'),
    ).rejects.toThrow('próprio papel');
    await expect(
      service.setUserActive(root.user, root.user.id, false),
    ).rejects.toThrow('próprio acesso');
    await expect(service.removeUser(root.user, root.user.id)).rejects.toThrow(
      'próprio usuário',
    );

    const second = await service.createUser(
      root.user,
      'admin2',
      'outra-senha-123',
      'admin',
    );
    // Com dois admins, rebaixar um deles é permitido.
    await service.updateUserRole(root.user, second.id, 'viewer');
    expect(service.listUsers()).toHaveLength(2);

    // Guarda do último admin (ator distinto do alvo, nível de serviço).
    const ghost = { id: 9999, username: 'fantasma', role: 'admin' } as const;
    await expect(
      service.updateUserRole(ghost, root.user.id, 'viewer'),
    ).rejects.toThrow('último administrador');
    await expect(
      service.setUserActive(ghost, root.user.id, false),
    ).rejects.toThrow('último administrador');
    await expect(service.removeUser(ghost, root.user.id)).rejects.toThrow(
      'último administrador',
    );
  });

  it('token de usuário desativado deixa de valer', async () => {
    const { service } = makeAuth();
    const root = await service.setup('root', 'senha-secreta-123');
    const created = await service.createUser(
      root.user,
      'operador',
      'outra-senha-123',
      'operator',
    );
    const logged = await service.login('operador', 'outra-senha-123');
    expect(service.verifyToken(logged.token)?.username).toBe('operador');
    await service.setUserActive(root.user, created.id, false);
    expect(service.verifyToken(logged.token)).toBeNull();
  });
});
