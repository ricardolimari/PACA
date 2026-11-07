import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { isAgentMode } from '../agent/agent-mode';
import { AgentTokenService } from '../agent/agent-token.service';
import { unwrapRemotePath } from '../agent/remote-path';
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
    @Optional() private readonly agentToken?: AgentTokenService,
  ) {}

  /**
   * Modo agente: não há usuários nem login — só o PACA principal, com o token de pareamento, entra (e com
   * acesso total, como o admin de lá). O nome de quem agiu no principal vem em `x-paca-actor` e vai para a
   * auditoria do agente como `<usuário>@principal`.
   */
  private checkAgent(
    req: RequestWithUser,
    method: string,
    path: string,
  ): boolean {
    if (method === 'GET' && path === '/api/health') return true;
    if (path === '/api/auth' || path.startsWith('/api/auth/')) {
      throw new ForbiddenException(
        'Este servidor é um agente PACA: não tem login de usuários.',
      );
    }
    const token = extractToken(req);
    if (!token || !this.agentToken || !this.agentToken.verify(token)) {
      throw new UnauthorizedException(
        'Agente PACA: token de pareamento ausente ou inválido.',
      );
    }
    const raw = req.headers['x-paca-actor'];
    const actor = (Array.isArray(raw) ? raw[0] : (raw ?? ''))
      .replace(/[^\w.@ -]/g, '')
      .trim()
      .slice(0, 64);
    req.user = {
      id: 0,
      username: `${actor || 'principal'}@principal`,
      role: 'admin',
      mustChangePassword: false,
    };
    return true;
  }

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<RequestWithUser>();
    const rawPath =
      (req as Request & { path?: string }).path ??
      (req.url ? req.url.split('?')[0] : '/');
    const path = normalizePath(rawPath);
    const method = (req.method ?? 'GET').toUpperCase();

    // Fora de /api (index.html estático, raiz) não exige autenticação.
    if (!path.startsWith('/api')) return true;

    if (isAgentMode()) return this.checkAgent(req, method, path);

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
      ) ?? requiredPermFor(method, unwrapRemotePath(path) ?? path);
    if (!required) return true;
    if (!hasPerm(user.role, required, this.rolePermissions.get())) {
      throw new ForbiddenException(
        'Seu perfil não tem permissão para esta ação.',
      );
    }
    return true;
  }
}
