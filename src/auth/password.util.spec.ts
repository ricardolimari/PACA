import { hashPassword, verifyPassword } from './password.util';

describe('password.util (scrypt)', () => {
  it('gera hash e verifica a senha correta', () => {
    const hash = hashPassword('senha-secreta-123');
    expect(hash).toContain(':');
    expect(verifyPassword('senha-secreta-123', hash)).toBe(true);
  });

  it('rejeita senha incorreta com a mesma resposta genérica', () => {
    const hash = hashPassword('senha-correta-123');
    expect(verifyPassword('senha-errada-456', hash)).toBe(false);
  });

  it('usa sal por usuário (hashes diferentes para a mesma senha)', () => {
    const a = hashPassword('mesma-senha-123');
    const b = hashPassword('mesma-senha-123');
    expect(a).not.toBe(b);
    expect(verifyPassword('mesma-senha-123', a)).toBe(true);
    expect(verifyPassword('mesma-senha-123', b)).toBe(true);
  });

  it('rejeita formato inválido sem lançar erro (timing-safe)', () => {
    expect(verifyPassword('qualquer-123', '')).toBe(false);
    expect(verifyPassword('qualquer-123', 'sem-separador')).toBe(false);
    expect(verifyPassword('qualquer-123', 'abc:def')).toBe(false);
    expect(verifyPassword('qualquer-123', 'zzzz:yyyy')).toBe(false);
  });
});
