import { LoginThrottle } from './login-throttle';

describe('LoginThrottle', () => {
  let now = 1_000_000;
  const make = () => new LoginThrottle(() => now);

  beforeEach(() => {
    now = 1_000_000;
  });

  it('bloqueia depois de 5 senhas erradas e informa quanto falta', () => {
    const t = make();
    for (let i = 0; i < 4; i++) t.recordFailure('Lima', '1.1.1.1');
    expect(t.retryAfterSeconds('lima', '1.1.1.1')).toBe(0);
    t.recordFailure('lima', '1.1.1.1');
    expect(t.retryAfterSeconds('LIMA', '1.1.1.1')).toBe(300);
    now += 120_000;
    expect(t.retryAfterSeconds('lima', '1.1.1.1')).toBe(180);
    now += 181_000;
    expect(t.retryAfterSeconds('lima', '1.1.1.1')).toBe(0);
  });

  it('não bloqueia outro usuário nem erros espaçados fora da janela', () => {
    const t = make();
    for (let i = 0; i < 5; i++) t.recordFailure('a', '1.1.1.1');
    expect(t.retryAfterSeconds('b', '1.1.1.1')).toBe(0);
    const u = make();
    for (let i = 0; i < 4; i++) {
      u.recordFailure('c', '2.2.2.2');
      now += 11 * 60_000;
    }
    u.recordFailure('c', '2.2.2.2');
    expect(u.retryAfterSeconds('c', '2.2.2.2')).toBe(0);
  });

  it('acerto zera o contador', () => {
    const t = make();
    for (let i = 0; i < 4; i++) t.recordFailure('x', '3.3.3.3');
    t.recordSuccess('x', '3.3.3.3');
    t.recordFailure('x', '3.3.3.3');
    expect(t.retryAfterSeconds('x', '3.3.3.3')).toBe(0);
  });

  it('teto por origem: 20 erros com usuários diferentes bloqueiam a origem', () => {
    const t = make();
    for (let i = 0; i < 20; i++) t.recordFailure(`u${i}`, '4.4.4.4');
    expect(t.retryAfterSeconds('qualquer', '4.4.4.4')).toBe(300);
    expect(t.retryAfterSeconds('qualquer', '5.5.5.5')).toBe(0);
  });
});
