import { StuckDecisions } from './stuck-decisions';

describe('StuckDecisions', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  const info = { service: 'appserver_scdl', pid: 28716, waitedMs: 60_000 };

  it('o usuário aceita: ask resolve "kill" e a decisão sai da lista', async () => {
    const d = new StuckDecisions();
    const answer = d.ask('env1', info);
    expect(d.list('env1')).toEqual([
      expect.objectContaining({ service: 'appserver_scdl', pid: 28716 }),
    ]);
    expect(d.list('outro')).toEqual([]);
    expect(d.decide('appserver_scdl', true)).toBe(true);
    await expect(answer).resolves.toBe('kill');
    expect(d.list()).toEqual([]);
  });

  it('o usuário recusa: "leave"', async () => {
    const d = new StuckDecisions();
    const answer = d.ask('env1', info);
    d.decide('appserver_scdl', false);
    await expect(answer).resolves.toBe('leave');
  });

  it('sem resposta no prazo vale "leave" (o deploy falha como antes)', async () => {
    const d = new StuckDecisions();
    const answer = d.ask('env1', info, 5 * 60_000);
    await jest.advanceTimersByTimeAsync(5 * 60_000 + 1);
    await expect(answer).resolves.toBe('leave');
    expect(d.list()).toEqual([]);
  });

  it('resposta sem decisão pendente devolve false; duas perguntas do mesmo serviço compartilham a resposta', async () => {
    const d = new StuckDecisions();
    expect(d.decide('nada', true)).toBe(false);
    const a = d.ask('env1', info);
    const b = d.ask('env1', info);
    expect(a).toBe(b);
    d.decide('appserver_scdl', true);
    await expect(a).resolves.toBe('kill');
  });
});
