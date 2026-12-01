import { BadRequestException } from '@nestjs/common';
import type { SettingsRepository } from '../persistence/settings.repository';
import { AgentsRepository, normalizeAgentUrl } from './agents.repository';

function fakeSettings() {
  const store = new Map<string, string>();
  return {
    store,
    repo: {
      get: (k: string) => store.get(k) ?? null,
      set: (k: string, v: string) => void store.set(k, v),
    } as unknown as SettingsRepository,
  };
}

describe('normalizeAgentUrl', () => {
  it('aceita ip:porta sem protocolo e normaliza para a origem', () => {
    expect(normalizeAgentUrl('192.168.0.20:1010')).toBe(
      'http://192.168.0.20:1010',
    );
    expect(normalizeAgentUrl('https://srv-hml:1010/qualquer/coisa')).toBe(
      'https://srv-hml:1010',
    );
  });

  it('recusa vazio, outros protocolos e credenciais no endereço', () => {
    expect(() => normalizeAgentUrl('')).toThrow(BadRequestException);
    expect(() => normalizeAgentUrl('ftp://srv:21')).toThrow(
      BadRequestException,
    );
    expect(() => normalizeAgentUrl('http://u:p@srv:1010')).toThrow(
      BadRequestException,
    );
  });
});

describe('AgentsRepository', () => {
  it('cadastra, guarda o token à parte e lista sem segredo', () => {
    const { repo, store } = fakeSettings();
    const agents = new AgentsRepository(repo);
    const a = agents.upsert({
      name: 'Homologação',
      url: 'srv-hml:1010',
      token: 'abc123',
    });
    expect(agents.list()).toEqual([
      { id: a.id, name: 'Homologação', url: 'http://srv-hml:1010' },
    ]);
    expect(agents.token(a.id)).toBe('abc123');
    expect(store.get('agents.list')).not.toContain('abc123');
  });

  it('exige token no cadastro novo e mantém o salvo quando a edição vem sem token', () => {
    const { repo } = fakeSettings();
    const agents = new AgentsRepository(repo);
    expect(() => agents.upsert({ name: 'X', url: 'srv:1010' })).toThrow(
      BadRequestException,
    );
    const a = agents.upsert({ name: 'X', url: 'srv:1010', token: 't1' });
    agents.upsert({ id: a.id, name: 'X2', url: 'srv2:1010' });
    expect(agents.get(a.id)?.name).toBe('X2');
    expect(agents.token(a.id)).toBe('t1');
  });

  it('recusa nome repetido e remove apagando o token', () => {
    const { repo } = fakeSettings();
    const agents = new AgentsRepository(repo);
    const a = agents.upsert({ name: 'Dev', url: 'a:1', token: 't' });
    expect(() =>
      agents.upsert({ name: 'dev', url: 'b:1', token: 't' }),
    ).toThrow(BadRequestException);
    expect(agents.remove(a.id)).toBe(true);
    expect(agents.list()).toEqual([]);
    expect(agents.token(a.id)).toBeNull();
    expect(agents.remove(a.id)).toBe(false);
  });
});
