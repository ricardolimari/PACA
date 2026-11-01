import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { AuthService } from './auth.service';
import { IS_PUBLIC_KEY, REQUIRE_PERM_KEY } from './require-perm.decorator';
import { hasPerm, requiredPermFor, type Permission } from './roles';
import { RolePermissionsService } from './role-permissions.service';
import type { RequestWithUser } from './current-user';

export const AUTH_COOKIE_NAME = 'paca_token';

/** Extrai o token do cookie httpOnly ou do cabeçalho Authorization. */
export function extractToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (header) {
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    if (match) return match[1].trim();
  }
  const cookieHeader = req.headers.cookie;
  if (cookieHeader) {
    for (const part of cookieHeader.split(';')) {
      const index = part.indexOf('=');
      if (index < 0) continue;
      const name = part.slice(0, index).trim();
      if (name === AUTH_COOKIE_NAME) {
        const value = part.slice(index + 1).trim();
        if (value) return decodeURIComponent(value);
      }
    }
  }
  return null;
}

function normalizePath(raw: string): string {
  const withoutQuery = raw.split('?')[0];
  const trimmed = withoutQuery.replace(/\/+$/, '');
  return trimmed || '/';
}

/** Com senha provisória só isto funciona: ver quem sou, sair e trocar a senha. */
function isAllowedWhilePasswordPending(method: string, path: string): boolean {
  if (method === 'GET' && path === '/api/auth/me') return true;
  if (method === 'POST' && path === '/api/auth/logout') return true;
  if (method === 'POST' && path === '/api/auth/change-password') return true;
  return false;
}

function isPublicRoute(method: string, path: string): boolean {
  if (method === 'GET' && path === '/api/health') return true;
  if (method === 'GET' && path === '/api/auth/status') return true;
  if (method === 'POST' && path === '/api/auth/login') return true;
  if (method === 'POST' && path === '/api/auth/setup') return true;
  return false;
}

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly auth: AuthService,
    private readonly reflector: Reflector,
    private readonly rolePermissions: RolePermissionsService,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<RequestWithUser>();
    const rawPath =
      (req as Request & { path?: string }).path ??
      (req.url ? req.url.split('?')[0] : '/');
    const path = normalizePath(rawPath);
    const method = (req.method ?? 'GET').toUpperCase();

    // Fora de /api (index.html estático, raiz) não exige autenticação.
    if (!path.startsWith('/api')) return true;

    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;
    if (isPublicRoute(method, path)) return true;

    const token = extractToken(req);
    if (!token) {
      throw new UnauthorizedException('É necessário entrar para acessar.');
    }
    const user = this.auth.verifyToken(token);
    if (!user) {
      throw new UnauthorizedException(
        'Sessão inválida ou expirada. Entre novamente.',
      );
    }
    req.user = user;

    if (
      user.mustChangePassword &&
      !isAllowedWhilePasswordPending(method, path)
    ) {
      throw new ForbiddenException({
        message: 'Defina uma nova senha para continuar.',
        code: 'PASSWORD_CHANGE_REQUIRED',
      });
    }

    const required =
      this.reflector.getAllAndOverride<Permission | undefined>(
        REQUIRE_PERM_KEY,
        [context.getHandler(), context.getClass()],
      ) ?? requiredPermFor(method, path);
    if (!required) return true;
    if (!hasPerm(user.role, required, this.rolePermissions.get())) {
      throw new ForbiddenException(
        'Seu perfil não tem permissão para esta ação.',
      );
    }
    return true;
  }
}
