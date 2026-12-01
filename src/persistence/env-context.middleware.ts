import type { NextFunction, Request, Response } from 'express';
import { runWithEnv } from './env-context';
import { isEnvKey } from './env-settings';

/** Coloca a etiqueta do cabeçalho `X-PACA-Env` no contexto da requisição. */
export function envContextMiddleware(
  req: Request,
  _res: Response,
  next: NextFunction,
): void {
  const raw = req.headers['x-paca-env'];
  const h = (Array.isArray(raw) ? raw[0] : raw)?.trim().toLowerCase();
  if (isEnvKey(h)) {
    runWithEnv(h, () => next());
    return;
  }
  next();
}
