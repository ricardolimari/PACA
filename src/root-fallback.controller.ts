import { Controller, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';

/**
 * RootFallbackController — captura POSTs na raiz (/) que não têm handler específico
 * e retorna um erro claro em vez de 404 genérico.
 *
 * Isso previne o erro "Cannot POST /" que aparece quando o formulário de login
 * tenta submeter para a URL atual (/#exec ou similar) em vez de /api/auth/login.
 *
 * O formulário HTML agora tem action="/api/auth/login" como fallback, mas se algo
 * no JavaScript falhar e o submission nativo acontecer para a URL errada, este
 * controller captura e retorna um erro informativo (405 Method Not Allowed).
 */
@Controller()
export class RootFallbackController {
  @Post()
  async handleRootPost(
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const path = req.path;
    const userAgent = req.get('User-Agent') || 'desconhecido';

    res.status(405).json({
      message: 'Method Not Allowed. Use POST /api/auth/login para autenticar.',
      error: 'Method Not Allowed',
      statusCode: 405,
      hint: 'O formulário deve enviar para /api/auth/login, não para a URL atual.',
      requestPath: path,
      userAgent,
    });
  }
}
