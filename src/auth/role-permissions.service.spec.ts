import { RolePermissionsService } from './role-permissions.service';
import { defaultRolePermissions } from './roles';
import type { SettingsRepository } from '../persistence/settings.repository';
import type { AuditLogService } from '../persistence/audit-log.service';

function make(initial: string | null = null) {
  const store = new Map<string, string>();
  if (initial !== null) store.set('auth.rolePermissions', initial);
  const settings = {
    get: (k: string) => store.get(k) ?? null,
    set: (k: string, v: string) => void store.set(k, v),
  } as unknown as SettingsRepository;
  const audit = { record: jest.fn() } as unknown as AuditLogService & {
    record: jest.Mock;
  };
  return { service: new RolePermissionsService(settings, audit), store, audit };
}

describe('RolePermissionsService', () => {
  it('sem nada salvo vale o padrão original', () => {
    expect(make().service.get()).toEqual(defaultRolePermissions());
  });

  it('JSON salvo inválido ou com chaves velhas não derruba: normaliza', () => {
    expect(make('{quebrado').service.get()).toEqual(defaultRolePermissions());
    const { service } = make(
      JSON.stringify({
        operator: ['rpo.deploy', 'removida.antiga'],
        viewer: [],
      }),
    );
    expect(service.get().operator).toEqual(['rpo.deploy']);
  });

  it('set grava, atualiza o cache na hora e audita com quem mudou', () => {
    const { service, store, audit } = make();
    const saved = service.set('admin', {
      operator: ['services.control', 'rpo.remove'],
      viewer: ['rpo.objects', 'config.manage'],
    });
    expect(saved).toEqual({
      operator: ['services.control', 'rpo.remove'],
      viewer: ['rpo.objects'],
    });
    expect(service.get()).toEqual(saved);
    expect(JSON.parse(store.get('auth.rolePermissions')!)).toEqual(saved);
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        actor: 'admin',
        action: 'Alteração de permissões',
        result: 'success',
      }),
    );
  });
});
