import {
  FEATURE_KEYS,
  FEATURES,
  PERM_CONFIG_MANAGE,
  PERM_USERS_MANAGE,
  defaultRolePermissions,
  deniedPermissions,
  hasPerm,
  normalizeRolePermissions,
  permissionsFor,
  requiredPermFor,
} from './roles';

describe('matriz de permissão (roles)', () => {
  it('admin tem tudo, inclusive configuração e usuários', () => {
    for (const k of [...FEATURE_KEYS, PERM_CONFIG_MANAGE, PERM_USERS_MANAGE]) {
      expect(hasPerm('admin', k)).toBe(true);
    }
  });

  it('padrão do operador: serviços, agendamentos, aplicar/rollback, Inspetor, desfragmentar e dicionário', () => {
    expect(defaultRolePermissions().operator).toEqual([
      'services.control',
      'schedules.manage',
      'rpo.deploy',
      'rpo.rollback',
      'rpo.objects',
      'rpo.defrag',
      'dictionary.run',
    ]);
    expect(hasPerm('operator', 'rpo.deploy')).toBe(true);
    expect(hasPerm('operator', 'services.control')).toBe(true);
    expect(hasPerm('operator', 'rpo.objects')).toBe(true);
    // fora do padrão (o admin pode conceder)
    for (const k of ['rpo.remove', 'ini.edit', 'dbclone.run', 'utils.run']) {
      expect(hasPerm('operator', k)).toBe(false);
    }
    expect(hasPerm('operator', PERM_CONFIG_MANAGE)).toBe(false);
    expect(hasPerm('operator', PERM_USERS_MANAGE)).toBe(false);
  });

  it('padrão do viewer: nada', () => {
    for (const k of [...FEATURE_KEYS, PERM_CONFIG_MANAGE, PERM_USERS_MANAGE]) {
      expect(hasPerm('viewer', k)).toBe(false);
    }
  });

  it('o admin pode conceder funcionalidades ao viewer e tirar do operator', () => {
    const matrix = normalizeRolePermissions({
      operator: ['rpo.deploy'],
      viewer: ['rpo.objects', 'services.control'],
    });
    expect(hasPerm('operator', 'rpo.deploy', matrix)).toBe(true);
    expect(hasPerm('operator', 'services.control', matrix)).toBe(false);
    expect(hasPerm('viewer', 'rpo.objects', matrix)).toBe(true);
    expect(hasPerm('viewer', 'rpo.deploy', matrix)).toBe(false);
  });

  it('configuração e usuários nunca são concedidos, nem se vierem na matriz', () => {
    const matrix = normalizeRolePermissions({
      operator: [PERM_CONFIG_MANAGE, PERM_USERS_MANAGE, 'rpo.deploy'],
    });
    expect(matrix.operator).toEqual(['rpo.deploy']);
    expect(hasPerm('operator', PERM_CONFIG_MANAGE, matrix)).toBe(false);
    expect(hasPerm('operator', PERM_USERS_MANAGE, matrix)).toBe(false);
  });

  it('normalize descarta chaves desconhecidas e repetidas, mantém a ordem de FEATURES e usa o padrão quando falta o papel', () => {
    const matrix = normalizeRolePermissions({
      viewer: ['utils.run', 'nada.disso', 'rpo.deploy', 'utils.run'],
    });
    expect(matrix.viewer).toEqual(['rpo.deploy', 'utils.run']);
    expect(matrix.operator).toEqual(defaultRolePermissions().operator);
    expect(normalizeRolePermissions(null)).toEqual(defaultRolePermissions());
    expect(normalizeRolePermissions('lixo')).toEqual(defaultRolePermissions());
  });

  it('permissionsFor e deniedPermissions se complementam', () => {
    const all = [...FEATURE_KEYS, PERM_CONFIG_MANAGE, PERM_USERS_MANAGE];
    for (const role of ['admin', 'operator', 'viewer'] as const) {
      const allowed = permissionsFor(role);
      const denied = deniedPermissions(role);
      expect([...allowed, ...denied].sort()).toEqual([...all].sort());
    }
    expect(permissionsFor('admin')).toContain(PERM_USERS_MANAGE);
    expect(permissionsFor('viewer')).toEqual([]);
  });

  it('toda funcionalidade tem rótulo e grupo', () => {
    for (const f of FEATURES) {
      expect(f.label.length).toBeGreaterThan(5);
      expect(f.group.length).toBeGreaterThan(2);
    }
  });
});

describe('requiredPermFor (método + caminho → funcionalidade)', () => {
  it('leitura (GET) só exige autenticação', () => {
    expect(requiredPermFor('GET', '/api/services/scan')).toBeNull();
    expect(requiredPermFor('GET', '/api/rpo/history')).toBeNull();
    expect(requiredPermFor('GET', '/api/schedules')).toBeNull();
    expect(requiredPermFor('GET', '/api/audit')).toBeNull();
  });

  it('cada mutação cai na sua funcionalidade', () => {
    const cases: Array<[string, string, string]> = [
      ['POST', '/api/services/svc/start', 'services.control'],
      ['POST', '/api/services/svc/force-kill', 'services.control'],
      ['POST', '/api/services/svc/force-kill-decision', 'services.control'],
      ['POST', '/api/services/bulk', 'services.control'],
      ['POST', '/api/maintenance/exclusive', 'services.control'],
      ['POST', '/api/schedules', 'schedules.manage'],
      ['DELETE', '/api/schedules/1', 'schedules.manage'],
      ['POST', '/api/rpo/deploy', 'rpo.deploy'],
      ['POST', '/api/rpo/upload', 'rpo.deploy'],
      ['POST', '/api/rpo/includes/upload', 'rpo.deploy'],
      ['POST', '/api/git/pull', 'rpo.deploy'],
      ['POST', '/api/rpo/rollback', 'rpo.rollback'],
      ['POST', '/api/rpo/restart', 'rpo.rollback'],
      ['POST', '/api/rpo/objects', 'rpo.objects'],
      ['POST', '/api/rpo/functions', 'rpo.objects'],
      ['POST', '/api/rpo/defrag', 'rpo.defrag'],
      ['POST', '/api/compile/defrag', 'rpo.defrag'],
      ['POST', '/api/rpo/remove', 'rpo.remove'],
      ['PUT', '/api/ini/content', 'ini.edit'],
      ['POST', '/api/ini/restore', 'ini.edit'],
      ['POST', '/api/dictionary/run', 'dictionary.run'],
      ['POST', '/api/dbclone/clone', 'dbclone.run'],
      ['POST', '/api/dbclone/pg/clone', 'dbclone.run'],
      ['POST', '/api/utils/system-cleanup', 'utils.run'],
      ['POST', '/api/svc-logs/cleanup', 'utils.run'],
    ];
    for (const [method, path, perm] of cases) {
      expect([method, path, requiredPermFor(method, path)]).toEqual([
        method,
        path,
        perm,
      ]);
    }
  });

  it('navegar pelas pastas do servidor exige "ini.edit" (viewer e operator padrão não listam o disco)', () => {
    expect(requiredPermFor('GET', '/api/fs/list')).toBe('ini.edit');
    expect(requiredPermFor('GET', '/api/fs/list?path=C%3A%5C')).toBe(
      'ini.edit',
    );
    expect(hasPerm('viewer', 'ini.edit')).toBe(false);
    expect(hasPerm('operator', 'ini.edit')).toBe(false);
    expect(hasPerm('admin', 'ini.edit')).toBe(true);
    expect(requiredPermFor('GET', '/api/fs/detect')).toBeNull();
  });

  it('configuração exige "config.manage" (só admin)', () => {
    expect(requiredPermFor('POST', '/api/settings')).toBe(PERM_CONFIG_MANAGE);
    expect(requiredPermFor('POST', '/api/settings/dba-paths')).toBe(
      PERM_CONFIG_MANAGE,
    );
    expect(requiredPermFor('POST', '/api/services/rpo')).toBe(
      PERM_CONFIG_MANAGE,
    );
    expect(requiredPermFor('POST', '/api/rpo/config')).toBe(PERM_CONFIG_MANAGE);
    expect(requiredPermFor('POST', '/api/git/settings')).toBe(
      PERM_CONFIG_MANAGE,
    );
  });

  it('usuários e permissões exigem "users.manage" (só admin)', () => {
    expect(requiredPermFor('POST', '/api/auth/users')).toBe(PERM_USERS_MANAGE);
    expect(requiredPermFor('DELETE', '/api/auth/users/2')).toBe(
      PERM_USERS_MANAGE,
    );
    expect(requiredPermFor('PUT', '/api/auth/permissions')).toBe(
      PERM_USERS_MANAGE,
    );
    expect(requiredPermFor('GET', '/api/auth/permissions')).toBeNull();
  });

  it('navegação, sair e trocar a própria senha só exigem autenticação', () => {
    expect(requiredPermFor('POST', '/api/browse')).toBeNull();
    expect(requiredPermFor('POST', '/api/auth/logout')).toBeNull();
    expect(requiredPermFor('POST', '/api/auth/change-password')).toBeNull();
  });

  it('compilar fonte avulso pela API (/api/compile) é só do admin: não há funcionalidade para isso', () => {
    expect(requiredPermFor('POST', '/api/compile')).toBe(PERM_CONFIG_MANAGE);
    expect(FEATURE_KEYS).not.toContain('rpo.compile');
  });

  it('mutação desconhecida sob /api cai em "config.manage" (fechada por padrão)', () => {
    expect(requiredPermFor('POST', '/api/qualquer/coisa-nova')).toBe(
      PERM_CONFIG_MANAGE,
    );
  });

  it('pacote de diagnóstico revela caminhos: só admin, mesmo no GET', () => {
    expect(requiredPermFor('GET', '/api/support/bundle')).toBe(
      PERM_CONFIG_MANAGE,
    );
    expect(hasPerm('operator', PERM_CONFIG_MANAGE)).toBe(false);
    expect(hasPerm('viewer', PERM_CONFIG_MANAGE)).toBe(false);
  });
});
