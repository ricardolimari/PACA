import { Injectable } from '@nestjs/common';
import { AuditLogService } from '../persistence/audit-log.service';
import { SettingsRepository } from '../persistence/settings.repository';
import { normalizeRolePermissions, type RolePermissions } from './roles';

const SETTING_KEY = 'auth.rolePermissions';

/**
 * Matriz "perfil × funcionalidade" que o admin edita na tela Usuários.
 * Guardada em settings; sem nada salvo vale o padrão original (operador faz
 * tudo menos remover fonte do RPO; leitor só lê). Cache em memória: o guard
 * consulta a cada requisição.
 */
@Injectable()
export class RolePermissionsService {
  private cache: RolePermissions | null = null;

  constructor(
    private readonly settings: SettingsRepository,
    private readonly audit: AuditLogService,
  ) {}

  get(): RolePermissions {
    if (!this.cache) {
      let parsed: unknown = null;
      const raw = this.settings.get(SETTING_KEY);
      if (raw) {
        try {
          parsed = JSON.parse(raw);
        } catch {
          parsed = null;
        }
      }
      this.cache = normalizeRolePermissions(parsed);
    }
    return this.cache;
  }

  set(actor: string, input: unknown): RolePermissions {
    const next = normalizeRolePermissions(input);
    this.settings.set(SETTING_KEY, JSON.stringify(next));
    this.cache = next;
    this.audit.record({
      actor,
      action: 'Alteração de permissões',
      target: 'perfis',
      result: 'success',
      detail: { operator: next.operator, viewer: next.viewer },
    });
    return next;
  }
}
