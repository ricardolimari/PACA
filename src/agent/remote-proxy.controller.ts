import { All, Controller, Param, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import * as http from 'node:http';
import * as https from 'node:https';
import { actorFromRequest } from '../auth/current-user';
import { AgentsRepository } from './agents.repository';

/** Cabeçalhos que não atravessam um proxy (nem o cookie do agente para o navegador). */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'set-cookie',
]);

/**
 * Repassa `/api/remote/<id>/<resto>` ao agente como `/api/<resto>`, trocando a sessão do usuário (cookie)
 * pelo token do agente. Assim a tela inteira (serviços, Patchs, .ini, navegador de pastas, agendamentos...)
 * passa a operar no servidor remoto sem duplicar nenhuma rota. A permissão é conferida no AuthGuard pelo
 * caminho já "desembrulhado" (`unwrapRemotePath`); o ActivityGuard roda no agente, que sabe o que está em curso.
 */
@Controller('api/remote')
export class RemoteProxyController {
  constructor(private readonly agents: AgentsRepository) {}

  @All(':id/*rest')
  proxy(
    @Param('id') id: string,
    @Req() req: Request,
    @Res() res: Response,
  ): void {
    const agent = this.agents.get(id);
    const token = agent ? this.agents.token(id) : null;
    if (!agent || !token) {
      res.status(404).json({
        statusCode: 404,
        message: 'Servidor remoto não cadastrado (ou sem token).',
      });
      return;
    }
    const prefix = `/api/remote/${id}`;
    if (!req.originalUrl.startsWith(prefix)) {
      res.status(400).json({ statusCode: 400, message: 'Caminho inválido.' });
      return;
    }
    const rest = req.originalUrl.slice(prefix.length);
    const url = new URL(`${agent.url}/api${rest}`);
    const lib = url.protocol === 'https:' ? https : http;
    const method = req.method.toUpperCase();

    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      'x-paca-actor': actorFromRequest(req),
      accept: String(req.headers.accept ?? '*/*'),
      // Etiqueta de ambiente ativa no painel: o agente resolve pastas/RPO por ela.
      ...(typeof req.headers['x-paca-env'] === 'string'
        ? { 'x-paca-env': req.headers['x-paca-env'] }
        : {}),
    };
    let payload: Buffer | null = null;
    let pipeBody = false;
    if (method !== 'GET' && method !== 'HEAD') {
      const ctype = req.headers['content-type'];
      if (ctype) headers['content-type'] = ctype;
      if (req.readableEnded) {
        // O Express já leu (JSON/urlencoded): reenvia o corpo interpretado.
        const body: unknown = req.body;
        if (String(ctype ?? '').includes('json')) {
          payload = Buffer.from(JSON.stringify(body ?? {}), 'utf-8');
        } else if (String(ctype ?? '').includes('urlencoded')) {
          payload = Buffer.from(
            new URLSearchParams(body as Record<string, string>).toString(),
            'utf-8',
          );
        }
        if (payload) headers['content-length'] = String(payload.length);
      } else {
        // Corpo intacto (upload multipart de patch/fonte): repassa o fluxo sem carregar na memória.
        pipeBody = true;
        const len = req.headers['content-length'];
        if (len) headers['content-length'] = len;
      }
    }

    const upstream = lib.request(url, { method, headers }, (upRes) => {
      res.status(upRes.statusCode ?? 502);
      for (const [name, value] of Object.entries(upRes.headers)) {
        if (value === undefined || HOP_BY_HOP.has(name.toLowerCase())) continue;
        res.setHeader(name, value);
      }
      upRes.pipe(res);
    });
    // Operações longas (reinício de serviço, grandes uploads) podem levar minutos.
    upstream.setTimeout(10 * 60 * 1000, () =>
      upstream.destroy(new Error('sem resposta em 10 minutos')),
    );
    upstream.on('error', (error) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      res.status(502).json({
        statusCode: 502,
        code: 'AGENT_UNREACHABLE',
        message: `Servidor "${agent.name}" (${agent.url}) não respondeu: ${error.message}. Confira se o agente está no ar e se o firewall libera a porta.`,
      });
    });
    res.on('close', () => {
      if (!res.writableFinished) upstream.destroy();
    });

    if (pipeBody) req.pipe(upstream);
    else upstream.end(payload ?? undefined);
  }
}
