import {
  Body,
  Controller,
  Delete,
  Get,
  NotFoundException,
  Param,
  Post,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { hostname } from 'node:os';
import { actorFromRequest } from '../auth/current-user';
import { AuditLogService } from '../persistence/audit-log.service';
import { agentGet } from './agent-http';
import { isAgentMode } from './agent-mode';
import { readAppVersion } from './app-version';
import { AgentsRepository } from './agents.repository';

/** Quem está do outro lado: usado pelo principal para testar o pareamento. */
@Controller('api/agent')
export class AgentInfoController {
  @Get('info')
  info() {
    return {
      app: 'PACA',
      mode: isAgentMode() ? 'agent' : 'principal',
      version: readAppVersion(),
      hostname: hostname(),
    };
  }
}

/** Cadastro dos servidores remotos (agentes) no PACA principal. Mutações: só admin (config.manage). */
@Controller('api/agents')
export class AgentsController {
  constructor(
    private readonly agents: AgentsRepository,
    private readonly audit: AuditLogService,
  ) {}

  @Get()
  list() {
    return this.agents.list().map((a) => ({
      ...a,
      hasToken: this.agents.hasToken(a.id),
    }));
  }

  @Post()
  save(
    @Body() body: { id?: string; name?: string; url?: string; token?: string },
    @Req() req: Request,
  ) {
    const info = this.agents.upsert(body ?? {});
    this.audit.record({
      actor: actorFromRequest(req),
      action: body?.id ? 'agent.update' : 'agent.add',
      target: info.name,
      result: 'success',
      detail: { url: info.url },
    });
    return { ok: true, agent: info };
  }

  @Delete(':id')
  remove(@Param('id') id: string, @Req() req: Request) {
    const info = this.agents.get(id);
    if (!info || !this.agents.remove(id)) {
      throw new NotFoundException('Servidor não encontrado.');
    }
    this.audit.record({
      actor: actorFromRequest(req),
      action: 'agent.remove',
      target: info.name,
      result: 'success',
      detail: { url: info.url },
    });
    return { ok: true };
  }

  /** Testa endereço + token: devolve a versão e o nome da máquina do agente, ou o que deu errado. */
  @Post(':id/test')
  async test(@Param('id') id: string, @Req() req: Request) {
    const info = this.agents.get(id);
    const token = info ? this.agents.token(id) : null;
    if (!info || !token)
      throw new NotFoundException('Servidor não encontrado.');
    try {
      const r = await agentGet(
        info.url,
        '/api/agent/info',
        token,
        actorFromRequest(req),
      );
      if (r.status === 401 || r.status === 403) {
        return {
          ok: false,
          message: `O servidor ${info.url} recusou o token. Confira o conteúdo de agent-token.txt no servidor do agente — ou o endereço aponta para um PACA que não está em modo agente (PACA_MODE=agent).`,
        };
      }
      if (r.status !== 200) {
        return {
          ok: false,
          message: `O servidor ${info.url} respondeu HTTP ${r.status}. Confira se é o endereço de um PACA.`,
        };
      }
      const data = JSON.parse(r.body) as {
        mode?: string;
        version?: string;
        hostname?: string;
      };
      if (data.mode !== 'agent') {
        return {
          ok: false,
          message: `${info.url} é um PACA principal, não um agente. Instale/configure o agente no servidor remoto (PACA_MODE=agent).`,
        };
      }
      return {
        ok: true,
        version: data.version ?? '?',
        hostname: data.hostname ?? '?',
        ms: r.ms,
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        message: `Não consegui falar com ${info.url} (${msg}). Confira o endereço, a porta e o firewall do servidor remoto.`,
      };
    }
  }
}
