import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthGuard, extractToken } from './auth.guard';
import type { AuthService } from './auth.service';
import {
  defaultRolePermissions,
  normalizeRolePermissions,
  type Role,
  type RolePermissions,
} from './roles';
import type { RolePermissionsService } from './role-permissions.service';

function buildCtx(method: string, path: string, token?: string) {
  const headers: Record<string, string> = {};
  if (token) headers.cookie = `paca_token=${token}`;
  return {
    switchToHttp: () => ({
      getRequest: () => ({ method, path, url: path, headers }),
    }),
    getHandler: () => ({}),
    getClass: () => ({}),
  } as never;
}

type TestUser = {
  id: number;
  username: string;
  role: Role;
  mustChangePassword?: boolean;
};

function buildGuard(
  user: TestUser | null,
  matrix: RolePermissions = defaultRolePermissions(),
) {
  const full = user ? { mustChangePassword: false, ...user } : null;
  const auth = { verifyToken: jest.fn().mockReturnValue(full) };
  const rolePerms = { get: () => matrix } as unknown as RolePermissionsService;
  const guard = new AuthGuard(
    auth as unknown as AuthService,
    new Reflector(),
    rolePerms,
  );
  return { guard, auth };
}

describe('AuthGuard (401/403 e rotas públicas)', () => {
  it('libera /api/health e /api/auth/login|setup|status sem token', () => {
    const { guard } = buildGuard(null);
    expect(guard.canActivate(buildCtx('GET', '/api/health'))).toBe(true);
    expect(guard.canActivate(buildCtx('POST', '/api/auth/login'))).toBe(true);
    expect(guard.canActivate(buildCtx('POST', '/api/auth/setup'))).toBe(true);
    expect(guard.canActivate(buildCtx('GET', '/api/auth/status'))).toBe(true);
  });

  it('libera arquivos fora de /api (index.html estático)', () => {
    const { guard } = buildGuard(null);
    expect(guard.canActivate(buildCtx('GET', '/'))).toBe(true);
  });

  it('retorna 401 sem token em rota protegida', () => {
    const { guard } = buildGuard(null);
    expect(() =>
      guard.canActivate(buildCtx('GET', '/api/rpo/history')),
    ).toThrow(UnauthorizedException);
  });

  it('retorna 401 com token inválido', () => {
    const { guard } = buildGuard(null);
    expect(() =>
      guard.canActivate(buildCtx('GET', '/api/rpo/history', 'invalido')),
    ).toThrow(UnauthorizedException);
  });

  it('viewer lê (GET), mas recebe 403 em mutação de operador', () => {
    const { guard } = buildGuard({ id: 1, username: 'ana', role: 'viewer' });
    expect(guard.canActivate(buildCtx('GET', '/api/rpo/history', 'abc'))).toBe(
      true,
    );
    expect(() =>
      guard.canActivate(buildCtx('POST', '/api/rpo/deploy', 'abc')),
    ).toThrow(ForbiddenException);
  });

  it('operator opera, mas recebe 403 em configuração (só admin)', () => {
    const { guard } = buildGuard({ id: 2, username: 'beto', role: 'operator' });
    expect(guard.canActivate(buildCtx('POST', '/api/rpo/deploy', 'abc'))).toBe(
      true,
    );
    expect(() =>
      guard.canActivate(buildCtx('POST', '/api/settings', 'abc')),
    ).toThrow(ForbiddenException);
  });

  it('admin tem acesso total, incluindo configuração', () => {
    const { guard } = buildGuard({ id: 3, username: 'root', role: 'admin' });
    expect(guard.canActivate(buildCtx('POST', '/api/settings', 'abc'))).toBe(
      true,
    );
    expect(guard.canActivate(buildCtx('POST', '/api/rpo/deploy', 'abc'))).toBe(
      true,
    );
    expect(guard.canActivate(buildCtx('GET', '/api/audit', 'abc'))).toBe(true);
  });

  it('permissões configuradas pelo admin valem: viewer com "rpo.deploy" aplica; operator sem "services.control" não reinicia serviço', () => {
    const matrix = normalizeRolePermissions({
      operator: ['rpo.deploy'],
      viewer: ['rpo.deploy'],
    });
    const viewer = buildGuard(
      { id: 1, username: 'ana', role: 'viewer' },
      matrix,
    ).guard;
    expect(viewer.canActivate(buildCtx('POST', '/api/rpo/deploy', 'abc'))).toBe(
      true,
    );
    expect(() =>
      viewer.canActivate(buildCtx('POST', '/api/rpo/rollback', 'abc')),
    ).toThrow(ForbiddenException);
    const operator = buildGuard(
      { id: 2, username: 'beto', role: 'operator' },
      matrix,
    ).guard;
    expect(() =>
      operator.canActivate(
        buildCtx('POST', '/api/services/svc/restart', 'abc'),
      ),
    ).toThrow(ForbiddenException);
  });

  it('remover fonte é só do admin até o admin conceder', () => {
    const op = buildGuard({ id: 2, username: 'beto', role: 'operator' }).guard;
    expect(() =>
      op.canActivate(buildCtx('POST', '/api/rpo/remove', 'abc')),
    ).toThrow(ForbiddenException);
    const granted = buildGuard(
      { id: 2, username: 'beto', role: 'operator' },
      normalizeRolePermissions({ operator: ['rpo.remove'] }),
    ).guard;
    expect(
      granted.canActivate(buildCtx('POST', '/api/rpo/remove', 'abc')),
    ).toBe(true);
  });

  it('senha provisória: só /me, sair e trocar a senha funcionam; o resto dá 403 PASSWORD_CHANGE_REQUIRED', () => {
    const { guard } = buildGuard({
      id: 4,
      username: 'novo',
      role: 'operator',
      mustChangePassword: true,
    });
    expect(guard.canActivate(buildCtx('GET', '/api/auth/me', 'abc'))).toBe(
      true,
    );
    expect(guard.canActivate(buildCtx('POST', '/api/auth/logout', 'abc'))).toBe(
      true,
    );
    expect(
      guard.canActivate(buildCtx('POST', '/api/auth/change-password', 'abc')),
    ).toBe(true);
    for (const [m, p] of [
      ['GET', '/api/rpo/history'],
      ['POST', '/api/rpo/deploy'],
      ['GET', '/api/audit'],
    ]) {
      let err: unknown;
      try {
        guard.canActivate(buildCtx(m, p, 'abc'));
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(ForbiddenException);
      expect((err as ForbiddenException).getResponse()).toMatchObject({
        code: 'PASSWORD_CHANGE_REQUIRED',
      });
    }
  });

  it('extrai token do cookie e do cabeçalho Bearer', () => {
    expect(
      extractToken({
        headers: { cookie: 'outro=1; paca_token=abc123' },
      } as never),
    ).toBe('abc123');
    expect(
      extractToken({ headers: { authorization: 'Bearer xyz789' } } as never),
    ).toBe('xyz789');
    expect(extractToken({ headers: {} } as never)).toBeNull();
  });
});
