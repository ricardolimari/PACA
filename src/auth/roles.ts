/**
 * Papéis e matriz de permissão da FASE A (backend) do Login + Permissões.
 *
 * Papéis:
 * - admin: acesso total, incluindo gerenciar usuários e configuração.
 * - operator: opera o dia a dia (serviços, patch, deploy, rollback,
 *   dicionário e agendamentos), sem gerenciar usuários ou configuração.
 * - viewer: somente leitura (requisições de consulta).
 *
 * Permissões lógicas usadas pelo AuthGuard:
 * - null (somente autenticação): leitura liberada para viewer.
 * - "operate": qualquer mutação operacional (operator e admin).
 * - "config.manage": configuração do sistema (só admin).
 * - "users.manage": gerenciamento de usuários (só admin, reservado para
 *   a fase de gestão de usuários).
 *
 * Matriz de permissão por endpoint (método + caminho → papel mínimo):
 *
 * Público (sem token):
 * - GET /api/health → público
 * - POST /api/auth/setup → público (só quando não há usuário)
 * - GET /api/auth/status → público (informa se falta a configuração inicial)
 * - POST /api/auth/login → público
 * - demais arquivos estáticos (index.html) → públicos (fora de /api)
 *
 * Somente autenticação (viewer ou superior):
 * - GET /api/auth/me, POST /api/auth/logout
 * - GET /api/audit
 * - GET /api/settings
 * - GET /api/services/scan, /refresh, /discover, /rpo
 * - GET /api/system
 * - GET /api/fs/detect, /api/fs/list
 * - POST /api/browse (navegação, sem mutação)
 * - GET /api/patch/inspect, /api/patch/backups
 * - GET /api/rpo/config, /detect, /impact, /check, /discover, /separate,
 *   /clone-preview, /deploy/status, /deploy/last-result, /log, /history
 * - GET /api/compare/last
 * - GET /api/schedules
 * - GET /api/dictionary/status, /log, /last-result
 * - GET /api/dbclone/databases, /status, /log, /last-result
 * - GET /api/dbclone/pg/databases, /status, /log, /last-result
 * - GET /api/dbclone/oracle/databases, /status, /log, /last-result
 * - GET /api/metrics
 * - GET /api/ini/list, /api/ini/content, /api/ini/backups
 *
 * Mutação operacional (operator ou admin, permissão "operate"):
 * - POST /api/services/scan, POST /api/services/:serviço/start|stop|restart
 * - POST /api/services/bulk (ação em massa: um registro de auditoria)
 * - POST /api/patch/apply, POST /api/patch/restore
 * - POST /api/rpo/deploy, /restart, /rollback, /upload, /dry-run, /upload/cleanup
 * - POST /api/compare/sources
 * - POST /api/dictionary/upload, /upload/cleanup, /prepare, /job-config, /run
 * - POST /api/dbclone/clone
 * - POST /api/dbclone/pg/clone
 * - POST /api/dbclone/oracle/clone
 * - POST /api/schedules, DELETE /api/schedules/:id
 * - PUT /api/ini/content, /api/ini/batch; POST /api/ini/diff, /api/ini/restore
 *
 * Administração (só admin, permissão "config.manage"):
 * - GET /api/support/bundle (pacote de diagnóstico)
 * - POST /api/settings
 * - POST /api/services/rpo
 * - POST /api/rpo/config
 * - POST /api/rpo/remove (remover fonte do RPO)
 *
 * Administração (só admin, permissão "users.manage", reservada):
 * - /api/auth/users* (gestão de usuários, fase futura)
 */

export type Role = 'admin' | 'operator' | 'viewer';

export const ROLES: Role[] = ['admin', 'operator', 'viewer'];

export const PERM_OPERATE = 'operate';
export const PERM_CONFIG_MANAGE = 'config.manage';
export const PERM_USERS_MANAGE = 'users.manage';

export type Permission =
  typeof PERM_OPERATE | typeof PERM_CONFIG_MANAGE | typeof PERM_USERS_MANAGE;

export function isRole(value: unknown): value is Role {
  return value === 'admin' || value === 'operator' || value === 'viewer';
}

/** Informa se o papel concede a permissão (admin concede tudo). */
export function hasPerm(role: Role, perm: Permission): boolean {
  if (role === 'admin') return true;
  if (role === 'operator') return perm === PERM_OPERATE;
  return false;
}

/** Lista as permissões concedidas ao papel (ordem estável, para o frontend). */
export function permissionsFor(role: Role): Permission[] {
  if (role === 'admin') {
    return [PERM_OPERATE, PERM_CONFIG_MANAGE, PERM_USERS_MANAGE];
  }
  if (role === 'operator') return [PERM_OPERATE];
  return [];
}

/**
 * Mapa central por método + caminho: devolve a permissão exigida para
 * mutações ou null quando basta estar autenticado (leitura).
 */
export function requiredPermFor(
  method: string,
  rawPath: string,
): Permission | null {
  const verb = method.toUpperCase();
  const path = rawPath.split('?')[0].replace(/\/+$/, '') || '/';

  // Pacote de diagnóstico (revela caminhos/servidores/INIs): só admin, mesmo no GET.
  if (path === '/api/support/bundle') return PERM_CONFIG_MANAGE;

  if (verb === 'GET' || verb === 'HEAD' || verb === 'OPTIONS') return null;

  // Navegação e sessão: sem mutação, basta autenticação.
  if (
    verb === 'POST' &&
    (path === '/api/browse' || path === '/api/auth/logout')
  ) {
    return null;
  }

  // Configuração do sistema: só admin.
  if (
    (verb === 'POST' && path === '/api/settings') ||
    (verb === 'POST' && path === '/api/services/rpo') ||
    (verb === 'POST' && path === '/api/rpo/config') ||
    // Remover fonte do RPO (deleteProg): apaga código do RPO, só admin.
    (verb === 'POST' && path === '/api/rpo/remove')
  ) {
    return PERM_CONFIG_MANAGE;
  }

  // Gestão de usuários (fase futura): só admin.
  if (path === '/api/auth/users' || path.startsWith('/api/auth/users/')) {
    return PERM_USERS_MANAGE;
  }

  // Qualquer outra mutação sob /api exige operador (ou admin).
  if (path.startsWith('/api/')) return PERM_OPERATE;

  return null;
}
