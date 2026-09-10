import { scryptSync, timingSafeEqual, randomBytes } from 'node:crypto';

const SALT_BYTES = 16;
const KEY_LEN = 64;

/**
 * Gera o hash da senha no formato `salHex:hashHex` usando scrypt
 * (node:crypto) com sal aleatório por usuário.
 */
export function hashPassword(password: string): string {
  const salt = randomBytes(SALT_BYTES);
  const hash = scryptSync(password, salt, KEY_LEN);
  return `${salt.toString('hex')}:${hash.toString('hex')}`;
}

/**
 * Verifica a senha com comparação em tempo constante (timing-safe).
 * Retorna falso para qualquer formato inválido, sem revelar o motivo.
 */
export function verifyPassword(password: string, stored: string): boolean {
  try {
    const parts = stored.split(':');
    if (parts.length !== 2) return false;
    const [saltHex, hashHex] = parts;
    if (!saltHex || !hashHex) return false;
    const salt = Buffer.from(saltHex, 'hex');
    const expected = Buffer.from(hashHex, 'hex');
    if (salt.length !== SALT_BYTES || expected.length !== KEY_LEN) return false;
    const actual = scryptSync(password, salt, KEY_LEN);
    if (actual.length !== expected.length) return false;
    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}
