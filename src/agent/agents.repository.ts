import { BadRequestException, Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { SettingsRepository } from '../persistence/settings.repository';

export interface AgentInfo {
  id: string;
  name: string;
  /** Origem do agente (`http://ip:porta`), sem caminho. */
  url: string;
}

const LIST_KEY = 'agents.list';
const TOKEN_KEY_PREFIX = 'agents.token.';

/** Aceita só http(s)://host[:porta]; devolve a origem normalizada. */
export function normalizeAgentUrl(raw: unknown): string {
  const text = (typeof raw === 'string' ? raw : '').trim();
  if (!text) throw new BadRequestException('Informe o endereço do agente.');
  let url: URL;
  try {
    url = new URL(/^[a-z]+:\/\//i.test(text) ? text : `http://${text}`);
  } catch {
    throw new BadRequestException(
      `Endereço inválido: "${text}". Use o formato http://ip-do-servidor:1010.`,
    );
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new BadRequestException(
      'O endereço do agente deve ser http ou https.',
    );
  }
  if (url.username || url.password) {
    throw new BadRequestException(
      'Não coloque usuário/senha no endereço; o token vai no campo próprio.',
    );
  }
  if (!url.hostname) {
    throw new BadRequestException('Endereço do agente sem servidor.');
  }
  return url.origin;
}

/**
 * Servidores remotos (agentes) cadastrados no PACA principal. A lista fica em `agents.list` (sem segredos);
 * o token de cada um fica em `agents.token.<id>` — a chave contém "token", então o GET /api/settings sempre
 * a devolve mascarada.
 */
@Injectable()
export class AgentsRepository {
  constructor(private readonly settings: SettingsRepository) {}

  list(): AgentInfo[] {
    const raw = this.settings.get(LIST_KEY);
    if (!raw) return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed
        .map((p) => p as Partial<AgentInfo>)
        .filter(
          (p) => p && typeof p.id === 'string' && typeof p.url === 'string',
        )
        .map((p) => ({
          id: String(p.id),
          name: String(p.name ?? p.id),
          url: String(p.url),
        }));
    } catch {
      return [];
    }
  }

  get(id: string): AgentInfo | null {
    return this.list().find((a) => a.id === id) ?? null;
  }

  token(id: string): string | null {
    const t = this.settings.get(TOKEN_KEY_PREFIX + id);
    return t && t.trim() ? t.trim() : null;
  }

  hasToken(id: string): boolean {
    return this.token(id) !== null;
  }

  /** Cria (sem id) ou atualiza. Token vazio na atualização mantém o salvo. */
  upsert(input: {
    id?: string;
    name?: unknown;
    url?: unknown;
    token?: unknown;
  }): AgentInfo {
    const name = (typeof input.name === 'string' ? input.name : '').trim();
    if (!name) throw new BadRequestException('Informe o nome do servidor.');
    if (name.length > 60) {
      throw new BadRequestException(
        'Nome do servidor: no máximo 60 caracteres.',
      );
    }
    const url = normalizeAgentUrl(input.url);
    const token = (typeof input.token === 'string' ? input.token : '').trim();
    const list = this.list();
    const existing = input.id ? list.find((a) => a.id === input.id) : undefined;
    if (input.id && !existing) {
      throw new BadRequestException('Servidor não encontrado.');
    }
    if (!existing && !token) {
      throw new BadRequestException(
        'Informe o token do agente (arquivo agent-token.txt no servidor dele).',
      );
    }
    const dup = list.find(
      (a) =>
        a.id !== existing?.id && a.name.toLowerCase() === name.toLowerCase(),
    );
    if (dup) {
      throw new BadRequestException(`Já existe um servidor chamado "${name}".`);
    }
    const info: AgentInfo = {
      id: existing?.id ?? randomBytes(4).toString('hex'),
      name,
      url,
    };
    const next = existing
      ? list.map((a) => (a.id === info.id ? info : a))
      : [...list, info];
    this.settings.set(LIST_KEY, JSON.stringify(next));
    if (token) this.settings.set(TOKEN_KEY_PREFIX + info.id, token);
    return info;
  }

  remove(id: string): boolean {
    const list = this.list();
    if (!list.some((a) => a.id === id)) return false;
    this.settings.set(
      LIST_KEY,
      JSON.stringify(list.filter((a) => a.id !== id)),
    );
    // Sem DELETE no repositório: esvazia o token (valor vazio = sem token).
    this.settings.set(TOKEN_KEY_PREFIX + id, '');
    return true;
  }
}
