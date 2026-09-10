import { createHmac, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  Injectable,
  UnauthorizedException,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import { DatabaseService } from '../persistence/database.service';
import { SettingsRepository } from '../persistence/settings.repository';
import { AuditLogService } from '../persistence/audit-log.service';
import { UsersRepository, type UserRow } from './users.repository';
import { hashPassword, verifyPassword } from './password.util';
import type { Role } from './roles';

export interface AuthUser {
  id: number;
  username: string;
  role: Role;
}

export interface AuthToken {
  token: string;
  expiresAt: string;
}

const SECRET_SETTING_KEY = 'auth.secret';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const FAILED_LOGIN_DELAY_MS = 600;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function toPublicUser(row: UserRow): AuthUser {
  return { id: row.id, username: row.username, role: row.role };
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf-8').digest('hex');
}

@Injectable()
export class AuthService {
  constructor(
    private readonly users: UsersRepository,
    private readonly settings: SettingsRepository,
    private readonly db: DatabaseService,
    private readonly audit: AuditLogService,
  ) {}

  /** Segredo HMAC: gerado uma vez e persistido em settings. */
  getSecret(): string {
    const existing = this.settings.get(SECRET_SETTING_KEY);
    if (existing && existing.trim().length >= 32) return existing;
    const secret = randomBytes(32).toString('hex');
    this.settings.set(SECRET_SETTING_KEY, secret);
    return secret;
  }

  needsSetup(): boolean {
    return this.users.count() === 0;
  }

  private sign(payload: string): string {
    return createHmac('sha256', this.getSecret()).update(payload, 'utf-8').digest('hex');
  }

  private issueTokenFor(user: UserRow): AuthToken {
    const expiresAtMs = Date.now() + SESSION_TTL_MS;
    const random = randomBytes(16).toString('hex');
    const payload = `${user.id}.${expiresAtMs}.${random}`;
    const signature = this.sign(payload);
    const token = `${payload}.${signature}`;
    this.db.instance
      .prepare(
        `INSERT INTO sessions (user_id, token_hash, expires_at, created_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(
        user.id,
        sha256Hex(token),
        new Date(expiresAtMs).toISOString(),
        new Date().toISOString(),
      );
    return { token, expiresAt: new Date(expiresAtMs).toISOString() };
  }

  private validateCredentials(username: string, password: string): void {
    if (!username.trim()) {
      throw new BadRequestException('Informe o nome de usuário.');
    }
    if (!password) {
      throw new BadRequestException('Informe a senha.');
    }
  }

  async setup(
    username: string,
    password: string,
  ): Promise<{ user: AuthUser } & AuthToken> {
    const name = username.trim();
    this.validateCredentials(name, password);
    if (name.length < 3) {
      throw new BadRequestException(
        'O nome de usuário deve ter ao menos 3 caracteres.',
      );
    }
    if (password.length < 8) {
      throw new BadRequestException('A senha deve ter ao menos 8 caracteres.');
    }
    if (!this.needsSetup()) {
      throw new ForbiddenException('A configuração inicial já foi concluída.');
    }
    const row = this.users.create(name, hashPassword(password), 'admin');
    const issued = this.issueTokenFor(row);
    this.audit.record({
      actor: row.username,
      action: 'auth.setup',
      target: row.username,
      result: 'success',
      detail: {},
    });
    return { user: toPublicUser(row), ...issued };
  }

  async login(
    username: string,
    password: string,
  ): Promise<{ user: AuthUser } & AuthToken> {
    const name = username.trim();
    this.validateCredentials(name, password);
    const row = this.users.findByUsername(name);
    if (!row) {
      // Comparação falsa + atraso para não revelar se o usuário existe.
      verifyPassword(password, hashPassword(password));
      await sleep(FAILED_LOGIN_DELAY_MS);
      this.audit.record({
        actor: name || 'desconhecido',
        action: 'auth.login',
        target: name || undefined,
        result: 'failure',
        detail: { reason: 'credenciais inválidas' },
      });
      throw new UnauthorizedException('Usuário ou senha inválidos.');
    }
    const ok = verifyPassword(password, row.password_hash);
    if (!ok) {
      await sleep(FAILED_LOGIN_DELAY_MS);
      this.audit.record({
        actor: row.username,
        action: 'auth.login',
        target: row.username,
        result: 'failure',
        detail: { reason: 'credenciais inválidas' },
      });
      throw new UnauthorizedException('Usuário ou senha inválidos.');
    }
    const issued = this.issueTokenFor(row);
    this.audit.record({
      actor: row.username,
      action: 'auth.login',
      target: row.username,
      result: 'success',
      detail: {},
    });
    return { user: toPublicUser(row), ...issued };
  }

  async logout(token: string | null | undefined): Promise<void> {
    if (!token) return;
    let username = 'desconhecido';
    try {
      const owner = this.peekTokenOwner(token);
      if (owner) username = owner.username;
    } catch {
      /* mantém o padrão */
    }
    this.db.instance
      .prepare(`DELETE FROM sessions WHERE token_hash = ?`)
      .run(sha256Hex(token));
    this.audit.record({
      actor: username,
      action: 'auth.logout',
      target: username,
      result: 'success',
      detail: {},
    });
  }

  private peekTokenOwner(token: string): UserRow | null {
    try {
      const parts = token.split('.');
      if (parts.length !== 4) return null;
      const [idText] = parts;
      const id = Number(idText);
      if (!Number.isInteger(id)) return null;
      return this.users.findById(id) ?? null;
    } catch {
      return null;
    }
  }

  /** Valida o token opaco: assinatura HMAC, expiração e sessão ativa. */
  verifyToken(token: string): AuthUser | null {
    try {
      const parts = token.split('.');
      if (parts.length !== 4) return null;
      const [idText, expText, random, signature] = parts;
      const id = Number(idText);
      const exp = Number(expText);
      if (!Number.isInteger(id) || !Number.isInteger(exp)) return null;
      if (!/^[0-9a-f]{32}$/.test(random)) return null;
      if (!/^[0-9a-f]{64}$/.test(signature)) return null;
      if (exp <= Date.now()) {
        this.deleteSessionByHash(sha256Hex(token));
        return null;
      }
      const payload = `${id}.${exp}.${random}`;
      const expected = this.sign(payload);
      const a = Buffer.from(signature, 'hex');
      const b = Buffer.from(expected, 'hex');
      if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
      const session = this.db.instance
        .prepare(`SELECT user_id, expires_at FROM sessions WHERE token_hash = ?`)
        .get(sha256Hex(token)) as
        | { user_id: number; expires_at: string }
        | undefined;
      if (!session) return null;
      if (Date.parse(session.expires_at) <= Date.now()) {
        this.deleteSessionByHash(sha256Hex(token));
        return null;
      }
      const row = this.users.findById(session.user_id);
      if (!row || row.id !== id) return null;
      this.pruneExpiredSessions();
      return toPublicUser(row);
    } catch {
      return null;
    }
  }

  private deleteSessionByHash(tokenHash: string): void {
    try {
      this.db.instance
        .prepare(`DELETE FROM sessions WHERE token_hash = ?`)
        .run(tokenHash);
    } catch {
      /* limpeza é best-effort */
    }
  }

  private pruneExpiredSessions(): void {
    try {
      this.db.instance
        .prepare(`DELETE FROM sessions WHERE expires_at <= ?`)
        .run(new Date().toISOString());
    } catch {
      /* limpeza é best-effort */
    }
  }
}
