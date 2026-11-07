import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthGuard } from './auth.guard';
import type { AuthService } from './auth.service';
import { defaultRolePermissions, type Role } from './roles';
import type { RolePermissionsService } from './role-permissions.service';
import { AgentTokenService } from '../agent/agent-token.service';
import type { SettingsRepository } from '../persistence/settings.repository';

function ctx(
  method: string,
  path: string,
  headers: Record<string, string> = {},
) {
  const req = { method, path, url: path, headers };
  return {
    req,
    ctx: {
      switchToHttp: () => ({ getRequest: () => req }),
      getHandler: () => ({}),
      getClass: () => ({}),
    } as never,
  };
}

const settings = {
  get: () => null,
  set: () => undefined,
} as unknown as SettingsRepository;

function guardFor(user: { role: Role } | null) {
  const auth = {
    verifyToken: jest
      .fn()
      .mockReturnValue(
        user
          ? { id: 1, username: 'u', mustChangePassword: false, ...user }
          : null,
      ),
  };
  return new AuthGuard(
    auth as unknown as AuthService,
    new Reflector(),
    {
      get: () => defaultRolePermissions(),
    } as unknown as RolePermissionsService,
    new AgentTokenService(settings),
  );
}

describe('AuthGuard — proxy para servidor remoto (principal)', () => {
  const OLD = process.env.PACA_MODE;
  beforeEach(() => delete process.env.PACA_MODE);
  afterAll(() => {
    if (OLD === undefined) delete process.env.PACA_MODE;
    else process.env.PACA_MODE = OLD;
  });

  it('a permissão é a do caminho no servidor remoto (operador pode reiniciar serviço, não editar settings)', () => {
    const g = guardFor({ role: 'operator' });
    const tok = { cookie: 'paca_token=t' };
    expect(
      g.canActivate(
        ctx('POST', '/api/remote/ab12/services/X/restart', tok).ctx,
      ),
    ).toBe(true);
    expect(() =>
      g.canActivate(ctx('POST', '/api/remote/ab12/settings', tok).ctx),
    ).toThrow(ForbiddenException);
  });

  it('sem sessão o proxy responde 401', () => {
    const g = guardFor(null);
    expect(() =>
      g.canActivate(ctx('GET', '/api/remote/ab12/services/scan').ctx),
    ).toThrow(UnauthorizedException);
  });
});

describe('AuthGuard — modo agente', () => {
  const OLD = process.env.PACA_MODE;
  const OLD_TOKEN = process.env.PACA_AGENT_TOKEN;
  beforeEach(() => {
    process.env.PACA_MODE = 'agent';
    process.env.PACA_AGENT_TOKEN = 'token-de-teste';
  });
  afterAll(() => {
    if (OLD === undefined) delete process.env.PACA_MODE;
    else process.env.PACA_MODE = OLD;
    if (OLD_TOKEN === undefined) delete process.env.PACA_AGENT_TOKEN;
    else process.env.PACA_AGENT_TOKEN = OLD_TOKEN;
  });

  it('aceita o token do principal e registra o autor como <usuário>@principal', () => {
    const g = guardFor(null);
    const c = ctx('POST', '/api/services/X/stop', {
      authorization: 'Bearer token-de-teste',
      'x-paca-actor': 'maria',
    });
    expect(g.canActivate(c.ctx)).toBe(true);
    expect(
      (c.req as { user?: { username: string; role: string } }).user,
    ).toMatchObject({
      username: 'maria@principal',
      role: 'admin',
    });
  });

  it('recusa token errado ou ausente (401) e cookie de sessão comum', () => {
    const g = guardFor({ role: 'admin' });
    expect(() =>
      g.canActivate(
        ctx('GET', '/api/services/scan', { authorization: 'Bearer outro' }).ctx,
      ),
    ).toThrow(UnauthorizedException);
    expect(() => g.canActivate(ctx('GET', '/api/services/scan').ctx)).toThrow(
      UnauthorizedException,
    );
    expect(() =>
      g.canActivate(
        ctx('GET', '/api/services/scan', { cookie: 'paca_token=t' }).ctx,
      ),
    ).toThrow(UnauthorizedException);
  });

  it('só /api/health é público; login/setup não existem no agente', () => {
    const g = guardFor(null);
    expect(g.canActivate(ctx('GET', '/api/health').ctx)).toBe(true);
    expect(() => g.canActivate(ctx('POST', '/api/auth/login').ctx)).toThrow(
      ForbiddenException,
    );
    expect(() => g.canActivate(ctx('POST', '/api/auth/setup').ctx)).toThrow(
      ForbiddenException,
    );
  });
});
