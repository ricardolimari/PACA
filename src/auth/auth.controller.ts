import {
  Body,
  Controller,
  Get,
  Post,
  Req,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { AuthService } from './auth.service';
import { extractToken, AUTH_COOKIE_NAME } from './auth.guard';
import { Public } from './require-perm.decorator';
import type { RequestWithUser } from './current-user';

const COOKIE_MAX_AGE_MS = 12 * 60 * 60 * 1000;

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
  constructor(private readonly auth: AuthService) {}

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
  async logout(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    await this.auth.logout(extractToken(req));
    clearAuthCookie(res);
    return { ok: true };
  }

  @Get('me')
  me(@Req() req: RequestWithUser) {
    if (!req.user) {
      throw new UnauthorizedException('Sessão inválida ou expirada.');
    }
    return { ok: true, user: req.user };
  }
}
