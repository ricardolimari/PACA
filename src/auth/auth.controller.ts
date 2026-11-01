import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Put,
  Req,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { AuthService } from './auth.service';
import { extractToken, AUTH_COOKIE_NAME } from './auth.guard';
import { Public, RequirePerm } from './require-perm.decorator';
import {
  FEATURES,
  PERM_USERS_MANAGE,
  defaultRolePermissions,
  deniedPermissions,
  permissionsFor,
} from './roles';
import { RolePermissionsService } from './role-permissions.service';
import type { RequestWithUser } from './current-user';
import type { Role } from './roles';

const COOKIE_MAX_AGE_MS = 2 * 60 * 60 * 1000; // 2 horas

function setAuthCookie(res: Response, token: string): void {
  res.cookie(AUTH_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    maxAge: COOKIE_MAX_AGE_MS,
  });
}

function clearAuthCookie(res: Response): void {
  res.clearCookie(AUTH_COOKIE_NAME, { path: '/' });
}

@Controller('api/auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly rolePermissions: RolePermissionsService,
  ) {}

  @Public()
  @Get('status')
  status() {
    return { ok: true, needsSetup: this.auth.needsSetup() };
  }

  @Public()
  @Post('setup')
  async setup(
    @Body() body: { username?: string; password?: string },
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.auth.setup(
      body.username?.trim() ?? '',
      body.password ?? '',
    );
    setAuthCookie(res, result.token);
    return { ok: true, user: result.user, expiresAt: result.expiresAt };
  }

  @Public()
  @Post('login')
  async login(
    @Body() body: { username?: string; password?: string },
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.auth.login(
      body.username?.trim() ?? '',
      body.password ?? '',
    );
    setAuthCookie(res, result.token);
    return { ok: true, user: result.user, expiresAt: result.expiresAt };
  }

  @Post('logout')
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    await this.auth.logout(extractToken(req));
    clearAuthCookie(res);
    return { ok: true };
  }

  @Public()
  @Post('logout-public')
  async logoutPublic(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const token = extractToken(req);
    await this.auth.logout(token);
    clearAuthCookie(res);
    return { ok: true };
  }

  /**
   * Beacon de fechar a aba/janela: SÓ MARCA a sessão como fechando
   * (logoff adiado ~30s). Atualizar a página (F5) ou reabrir logo em
   * seguida desfaz a marca no próximo request e a sessão sobrevive — o
   * login só se perde de verdade quando a aba é fechada e não volta.
   */
  @Public()
  @Post('page-close')
  async pageClose(@Req() req: Request) {
    this.auth.markClosing(extractToken(req));
    return { ok: true };
  }

  @Get('me')
  me(@Req() req: RequestWithUser) {
    if (!req.user) {
      throw new UnauthorizedException('Sessão inválida ou expirada.');
    }
    return {
      ok: true,
      user: {
        ...req.user,
        permissions: permissionsFor(req.user.role, this.rolePermissions.get()),
        // O painel esconde os controles marcados com estas chaves.
        deniedPermissions: deniedPermissions(
          req.user.role,
          this.rolePermissions.get(),
        ),
      },
    };
  }

  /** Troca da própria senha (qualquer usuário logado; também a troca obrigatória do 1º acesso). */
  @Post('change-password')
  async changePassword(
    @Req() req: RequestWithUser,
    @Body() body: { currentPassword?: string; newPassword?: string },
  ) {
    if (!req.user) {
      throw new UnauthorizedException('Sessão inválida ou expirada.');
    }
    await this.auth.changePassword(
      req.user,
      body.currentPassword ?? '',
      body.newPassword ?? '',
    );
    return { ok: true };
  }

  /** Funcionalidades e o que cada perfil pode fazer (tela Usuários, só admin). */
  @RequirePerm(PERM_USERS_MANAGE)
  @Get('permissions')
  getPermissions() {
    return {
      ok: true,
      features: FEATURES.map((f) => ({
        key: f.key,
        label: f.label,
        group: f.group,
      })),
      roles: this.rolePermissions.get(),
      defaults: defaultRolePermissions(),
    };
  }

  @RequirePerm(PERM_USERS_MANAGE)
  @Put('permissions')
  setPermissions(
    @Req() req: RequestWithUser,
    @Body() body: { operator?: string[]; viewer?: string[] },
  ) {
    if (!req.user) {
      throw new UnauthorizedException('Sessão inválida ou expirada.');
    }
    const saved = this.rolePermissions.set(req.user.username, body);
    return { ok: true, roles: saved };
  }

  @RequirePerm(PERM_USERS_MANAGE)
  @Get('users')
  listUsers() {
    return { ok: true, users: this.auth.listUsers() };
  }

  @RequirePerm(PERM_USERS_MANAGE)
  @Post('users')
  async createUser(
    @Req() req: RequestWithUser,
    @Body()
    body: {
      username?: string;
      password?: string;
      role?: Role;
      mustChangePassword?: boolean;
    },
  ) {
    if (!req.user) {
      throw new UnauthorizedException('Sessão inválida ou expirada.');
    }
    const user = await this.auth.createUser(
      req.user,
      body.username ?? '',
      body.password ?? '',
      body.role as Role,
      body.mustChangePassword === true,
    );
    return { ok: true, user };
  }

  @RequirePerm(PERM_USERS_MANAGE)
  @Patch('users/:id')
  async updateUser(
    @Req() req: RequestWithUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { role?: Role; active?: boolean },
  ) {
    if (!req.user) {
      throw new UnauthorizedException('Sessão inválida ou expirada.');
    }
    const user =
      body.role !== undefined
        ? await this.auth.updateUserRole(req.user, id, body.role)
        : await this.auth.setUserActive(req.user, id, body.active !== false);
    return { ok: true, user };
  }

  @RequirePerm(PERM_USERS_MANAGE)
  @Delete('users/:id')
  async deleteUser(
    @Req() req: RequestWithUser,
    @Param('id', ParseIntPipe) id: number,
  ) {
    if (!req.user) {
      throw new UnauthorizedException('Sessão inválida ou expirada.');
    }
    await this.auth.removeUser(req.user, id);
    return { ok: true };
  }
}
