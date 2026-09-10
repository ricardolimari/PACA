import {
  ForbiddenException,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthGuard, extractToken } from './auth.guard';
import type { AuthService } from './auth.service';
import type { Role } from './roles';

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

function buildGuard(
  user: { id: number; username: string; role: Role } | null,
) {
  const auth = { verifyToken: jest.fn().mockReturnValue(user) };
  const guard = new AuthGuard(auth as unknown as AuthService, new Reflector());
  return { guard, auth };
}

describe('AuthGuard (401/403 e rotas públicas)', () => {
  it('libera /api/health e /api/auth/login|setup|status sem token', () => {
    const { guard } = buildGuard(null);
    expect(
      guard.canActivate(buildCtx('GET', '/api/health')),
    ).toBe(true);
    expect(
      guard.canActivate(buildCtx('POST', '/api/auth/login')),
    ).toBe(true);
    expect(
      guard.canActivate(buildCtx('POST', '/api/auth/setup')),
    ).toBe(true);
    expect(
      guard.canActivate(buildCtx('GET', '/api/auth/status')),
    ).toBe(true);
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
    expect(
      guard.canActivate(buildCtx('GET', '/api/rpo/history', 'abc')),
    ).toBe(true);
    expect(() =>
      guard.canActivate(buildCtx('POST', '/api/rpo/deploy', 'abc')),
    ).toThrow(ForbiddenException);
  });

  it('operator opera, mas recebe 403 em configuração (só admin)', () => {
    const { guard } = buildGuard({ id: 2, username: 'beto', role: 'operator' });
    expect(
      guard.canActivate(buildCtx('POST', '/api/rpo/deploy', 'abc')),
    ).toBe(true);
    expect(() =>
      guard.canActivate(buildCtx('POST', '/api/settings', 'abc')),
    ).toThrow(ForbiddenException);
  });

  it('admin tem acesso total, incluindo configuração', () => {
    const { guard } = buildGuard({ id: 3, username: 'root', role: 'admin' });
    expect(
      guard.canActivate(buildCtx('POST', '/api/settings', 'abc')),
    ).toBe(true);
    expect(
      guard.canActivate(buildCtx('POST', '/api/rpo/deploy', 'abc')),
    ).toBe(true);
    expect(
      guard.canActivate(buildCtx('GET', '/api/audit', 'abc')),
    ).toBe(true);
  });

  it('extrai token do cookie e do cabeçalho Bearer', () => {
    expect(
      extractToken({ headers: { cookie: 'outro=1; paca_token=abc123' } } as never),
    ).toBe('abc123');
    expect(
      extractToken({ headers: { authorization: 'Bearer xyz789' } } as never),
    ).toBe('xyz789');
    expect(extractToken({ headers: {} } as never)).toBeNull();
  });
});
