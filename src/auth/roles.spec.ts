import {
  hasPerm,
  permissionsFor,
  requiredPermFor,
  PERM_OPERATE,
  PERM_CONFIG_MANAGE,
  PERM_USERS_MANAGE,
} from './roles';

describe('matriz de permissão (roles)', () => {
  it('admin tem todas as permissões', () => {
    expect(hasPerm('admin', PERM_OPERATE)).toBe(true);
    expect(hasPerm('admin', PERM_CONFIG_MANAGE)).toBe(true);
    expect(hasPerm('admin', PERM_USERS_MANAGE)).toBe(true);
  });

  it('operator opera, mas não gerencia usuários nem configuração', () => {
    expect(hasPerm('operator', PERM_OPERATE)).toBe(true);
    expect(hasPerm('operator', PERM_CONFIG_MANAGE)).toBe(false);
    expect(hasPerm('operator', PERM_USERS_MANAGE)).toBe(false);
  });

  it('viewer não tem permissão de mutação (só leitura)', () => {
    expect(hasPerm('viewer', PERM_OPERATE)).toBe(false);
    expect(hasPerm('viewer', PERM_CONFIG_MANAGE)).toBe(false);
    expect(hasPerm('viewer', PERM_USERS_MANAGE)).toBe(false);
  });

  it('leitura (GET) libera para viewer (só autenticação)', () => {
    expect(requiredPermFor('GET', '/api/services/scan')).toBeNull();
    expect(requiredPermFor('GET', '/api/rpo/history')).toBeNull();
    expect(requiredPermFor('GET', '/api/schedules')).toBeNull();
    expect(requiredPermFor('GET', '/api/audit')).toBeNull();
  });

  it('mutação operacional exige "operate"', () => {
    expect(requiredPermFor('POST', '/api/services/svc/start')).toBe(
      PERM_OPERATE,
    );
    expect(requiredPermFor('POST', '/api/rpo/deploy')).toBe(PERM_OPERATE);
    expect(requiredPermFor('POST', '/api/rpo/rollback')).toBe(PERM_OPERATE);
    expect(requiredPermFor('POST', '/api/patch/apply')).toBe(PERM_OPERATE);
    expect(requiredPermFor('POST', '/api/dictionary/run')).toBe(PERM_OPERATE);
    expect(requiredPermFor('POST', '/api/schedules')).toBe(PERM_OPERATE);
    expect(requiredPermFor('DELETE', '/api/schedules/1')).toBe(PERM_OPERATE);
  });

  it('configuração exige "config.manage" (só admin)', () => {
    expect(requiredPermFor('POST', '/api/settings')).toBe(PERM_CONFIG_MANAGE);
    expect(requiredPermFor('POST', '/api/services/rpo')).toBe(
      PERM_CONFIG_MANAGE,
    );
    expect(requiredPermFor('POST', '/api/rpo/config')).toBe(PERM_CONFIG_MANAGE);
    expect(requiredPermFor('POST', '/api/rpo/remove')).toBe(
      PERM_CONFIG_MANAGE,
    );
  });

  it('gestão de usuários exige "users.manage" (só admin)', () => {
    expect(requiredPermFor('POST', '/api/auth/users')).toBe(PERM_USERS_MANAGE);
    expect(requiredPermFor('DELETE', '/api/auth/users/2')).toBe(
      PERM_USERS_MANAGE,
    );
  });

  it('navegação e sessão exigem só autenticação', () => {
    expect(requiredPermFor('POST', '/api/browse')).toBeNull();
    expect(requiredPermFor('POST', '/api/auth/logout')).toBeNull();
  });

  it('permissionsFor espelha a matriz (para o GET /api/auth/me)', () => {
    expect(permissionsFor('admin')).toEqual([
      PERM_OPERATE,
      PERM_CONFIG_MANAGE,
      PERM_USERS_MANAGE,
    ]);
    expect(permissionsFor('operator')).toEqual([PERM_OPERATE]);
    expect(permissionsFor('viewer')).toEqual([]);
  });
});

describe('pacote de diagnóstico (roles)', () => {
  it('GET /api/support/bundle exige config.manage (só admin), apesar de ser GET', () => {
    expect(requiredPermFor('GET', '/api/support/bundle')).toBe(
      PERM_CONFIG_MANAGE,
    );
    expect(hasPerm('operator', PERM_CONFIG_MANAGE)).toBe(false);
    expect(hasPerm('viewer', PERM_CONFIG_MANAGE)).toBe(false);
  });
});
