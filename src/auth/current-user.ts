import {
  createParamDecorator,
  type ExecutionContext,
} from '@nestjs/common';
import type { Request } from 'express';
import type { AuthUser } from './auth.service';

export interface RequestWithUser extends Request {
  user?: AuthUser;
}

/** Extrai o usuário autenticado anexado pelo AuthGuard. */
export const CurrentUser = createParamDecorator(
  (data: unknown, ctx: ExecutionContext): AuthUser | undefined => {
    const req = ctx.switchToHttp().getRequest<RequestWithUser>();
    return req.user;
  },
);

/** Nome do responsável para a auditoria (usuário logado ou reserva). */
export function actorFromRequest(
  req?: Partial<RequestWithUser> | null,
): string {
  const username = req?.user?.username?.trim();
  return username ? username : 'web-ui';
}
