/**
 * Papéis e permissões do Login.
 *
 * Papéis:
 * - admin: acesso total (inclui Configurações e Usuários). Fixo.
 * - operator / viewer: o que cada um pode fazer é escolhido pelo admin na tela
 *   Usuários (matriz "perfil × funcionalidade", guardada em settings).
 *
 * Funcionalidades (permissões que o admin pode conceder): ver `FEATURES`.
 * Duas permissões nunca são concedidas a outro papel:
 * - "config.manage": configuração do sistema (credenciais TDS, caminhos, etc.);
 * - "users.manage": usuários e permissões.
 *
 * Leitura (GET) basta estar autenticado: viewer vê tudo, não muda nada.
 *
 * Mapa método + caminho → funcionalidade exigida: `requiredPermFor`.
 */

export type Role = 'admin' | 'operator' | 'viewer';

export const ROLES: Role[] = ['admin', 'operator', 'viewer'];

/** Papéis cujas permissões o admin configura. */
export type ConfigurableRole = 'operator' | 'viewer';
export const CONFIGURABLE_ROLES: ConfigurableRole[] = ['operator', 'viewer'];

export const PERM_CONFIG_MANAGE = 'config.manage';
export const PERM_USERS_MANAGE = 'users.manage';

/** Chave de funcionalidade ("rpo.deploy") ou uma das duas fixas do admin. */
export type Permission = string;

export interface FeatureDef {
  key: string;
  /** Texto do checkbox, na linguagem do operador. */
  label: string;
  /** Agrupa na tela Usuários (mesma ordem do menu). */
  group: string;
  /** Marcada por padrão para o operador ("Restaurar padrão" volta a este conjunto). */
  operatorDefault: boolean;
}

export const FEATURES: FeatureDef[] = [
  {
    key: 'services.control',
    label:
      'Iniciar, parar e reiniciar serviços (inclui em massa e Modo Exclusivo)',
    group: 'Serviços',
    operatorDefault: true,
  },
  {
    key: 'schedules.manage',
    label: 'Criar e excluir agendamentos',
    group: 'Agendamentos',
    operatorDefault: true,
  },
  {
    key: 'rpo.deploy',
    label: 'Aplicar patch/fonte e agendar a aplicação',
    group: 'Patchs / Fontes',
    operatorDefault: true,
  },
  {
    key: 'rpo.rollback',
    label: 'Rollback e reinício pelo histórico de deploys',
    group: 'Patchs / Fontes',
    operatorDefault: true,
  },
  {
    key: 'rpo.objects',
    label: 'Inspetor de Objetos e de Funções (listar fontes e funções do RPO)',
    group: 'Patchs / Fontes',
    operatorDefault: true,
  },
  {
    key: 'rpo.defrag',
    label: 'Desfragmentar RPO',
    group: 'Patchs / Fontes',
    operatorDefault: true,
  },
  {
    key: 'rpo.remove',
    label: 'Remover fonte do RPO',
    group: 'Patchs / Fontes',
    operatorDefault: false,
  },
  {
    key: 'rpo.environments',
    label: 'Gerenciar ambientes de RPO (clonar, renomear e excluir cópias)',
    group: 'Patchs / Fontes',
    operatorDefault: false,
  },
  {
    key: 'ini.edit',
    label:
      'Editar arquivos .ini (inclui edição em lote e restauração de backup)',
    group: 'Arquivos .ini',
    operatorDefault: false,
  },
  {
    key: 'dictionary.run',
    label: 'Dicionário de dados (enviar e aplicar)',
    group: 'Dicionário',
    operatorDefault: true,
  },
  {
    key: 'dbclone.run',
    label: 'Réplica de Base (clonar banco)',
    group: 'Réplica de Base',
    operatorDefault: false,
  },
  {
    key: 'utils.run',
    label: 'Utilitários e limpeza de logs / arquivos TSK',
    group: 'Utilitários',
    operatorDefault: false,
  },
];

export const FEATURE_KEYS: string[] = FEATURES.map((f) => f.key);

export type RolePermissions = Record<ConfigurableRole, string[]>;

export function isRole(value: unknown): value is Role {
  return value === 'admin' || value === 'operator' || value === 'viewer';
}

/**
 * Padrão (também o de "Restaurar padrão"): operador com serviços, agendamentos, aplicar/rollback,
 * Inspetor, desfragmentar e dicionário — sem .ini, Réplica de Base, utilitários nem remover fonte;
 * leitor só consulta.
 */
export function defaultRolePermissions(): RolePermissions {
  return {
    operator: FEATURES.filter((f) => f.operatorDefault).map((f) => f.key),
    viewer: [],
  };
}

/** Aceita o que veio do banco/da tela: descarta chaves desconhecidas e repetidas. */
export function normalizeRolePermissions(input: unknown): RolePermissions {
  const defaults = defaultRolePermissions();
  const src =
    input && typeof input === 'object'
      ? (input as Record<string, unknown>)
      : {};
  const clean = (value: unknown, fallback: string[]): string[] => {
    if (!Array.isArray(value)) return fallback;
    const out: string[] = [];
    for (const k of value) {
      if (
        typeof k === 'string' &&
        FEATURE_KEYS.includes(k) &&
        !out.includes(k)
      ) {
        out.push(k);
      }
    }
    // ordem estável (a mesma de FEATURES)
    return FEATURE_KEYS.filter((k) => out.includes(k));
  };
  return {
    operator: clean(src.operator, defaults.operator),
    viewer: clean(src.viewer, defaults.viewer),
  };
}

/** Informa se o papel concede a permissão (admin concede tudo). */
export function hasPerm(
  role: Role,
  perm: Permission,
  matrix: RolePermissions = defaultRolePermissions(),
): boolean {
  if (role === 'admin') return true;
  if (perm === PERM_CONFIG_MANAGE || perm === PERM_USERS_MANAGE) return false;
  return matrix[role as ConfigurableRole]?.includes(perm) ?? false;
}

/** Permissões concedidas ao papel (ordem estável, para o frontend). */
export function permissionsFor(
  role: Role,
  matrix: RolePermissions = defaultRolePermissions(),
): Permission[] {
  if (role === 'admin') {
    return [...FEATURE_KEYS, PERM_CONFIG_MANAGE, PERM_USERS_MANAGE];
  }
  return [...(matrix[role as ConfigurableRole] ?? [])];
}

/** O que o papel NÃO pode: o painel esconde os controles marcados com estas chaves. */
export function deniedPermissions(
  role: Role,
  matrix: RolePermissions = defaultRolePermissions(),
): Permission[] {
  const allowed = new Set(permissionsFor(role, matrix));
  return [...FEATURE_KEYS, PERM_CONFIG_MANAGE, PERM_USERS_MANAGE].filter(
    (k) => !allowed.has(k),
  );
}

/**
 * Mapa central por método + caminho: devolve a funcionalidade exigida para
 * mutações ou null quando basta estar autenticado (leitura).
 *
 * Mutação que não está mapeada aqui cai em "config.manage" (só admin): é mais
 * seguro esquecer uma rota fechada do que aberta.
 */
export function requiredPermFor(
  method: string,
  rawPath: string,
): Permission | null {
  const verb = method.toUpperCase();
  const path = rawPath.split('?')[0].replace(/\/+$/, '') || '/';

  // Pacote de diagnóstico (revela caminhos/servidores/INIs): só admin, mesmo no GET.
  if (path === '/api/support/bundle') return PERM_CONFIG_MANAGE;

  // Navegar pelas pastas do servidor (modal "Navegar no servidor") só para quem edita configuração/.ini:
  // senão qualquer usuário logado, até o viewer, listaria o disco inteiro.
  if (path === '/api/fs/list') return 'ini.edit';

  if (verb === 'GET' || verb === 'HEAD' || verb === 'OPTIONS') return null;

  // Navegação e sessão: sem mutação, basta autenticação.
  if (
    verb === 'POST' &&
    (path === '/api/browse' ||
      path === '/api/auth/logout' ||
      path === '/api/auth/change-password')
  ) {
    return null;
  }

  // Usuários e permissões: só admin.
  if (path === '/api/auth/users' || path.startsWith('/api/auth/users/')) {
    return PERM_USERS_MANAGE;
  }
  if (path === '/api/auth/permissions') return PERM_USERS_MANAGE;

  // Configuração do sistema: só admin.
  if (
    path === '/api/settings' ||
    path.startsWith('/api/settings/') ||
    path === '/api/services/rpo' ||
    path === '/api/rpo/config' ||
    path === '/api/git/settings'
  ) {
    return PERM_CONFIG_MANAGE;
  }

  // Funcionalidades
  if (path === '/api/utils/tds-key') return 'ini.edit';
  if (path === '/api/rpo/remove') return 'rpo.remove';
  if (path.startsWith('/api/rpo/library/')) return 'rpo.environments';
  if (path === '/api/rpo/objects' || path === '/api/rpo/functions')
    return 'rpo.objects';
  if (path === '/api/rpo/defrag' || path === '/api/compile/defrag') {
    return 'rpo.defrag';
  }
  if (path === '/api/rpo/rollback' || path === '/api/rpo/restart') {
    return 'rpo.rollback';
  }
  if (path.startsWith('/api/rpo/') || path === '/api/git/pull') {
    return 'rpo.deploy';
  }
  if (path === '/api/schedules' || path.startsWith('/api/schedules/')) {
    return 'schedules.manage';
  }
  if (
    path.startsWith('/api/services/') ||
    path === '/api/maintenance/exclusive'
  ) {
    return 'services.control';
  }
  if (path.startsWith('/api/ini/')) return 'ini.edit';
  if (path.startsWith('/api/dictionary/')) return 'dictionary.run';
  if (path.startsWith('/api/dbclone/')) return 'dbclone.run';
  if (path.startsWith('/api/utils/') || path === '/api/svc-logs/cleanup') {
    return 'utils.run';
  }

  // Qualquer outra mutação sob /api: só admin.
  if (path.startsWith('/api/')) return PERM_CONFIG_MANAGE;

  return null;
}
