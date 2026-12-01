import {
  createHmac,
  createHash,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import {
  Injectable,
  UnauthorizedException,
  ForbiddenException,
  BadRequestException,
  NotFoundException,
  ConflictException,
} from '@nestjs/common';
import { DatabaseService } from '../persistence/database.service';
import { SettingsRepository } from '../persistence/settings.repository';
import { AuditLogService } from '../persistence/audit-log.service';
import {
  UsersRepository,
  type PublicUser,
  type UserRow,
} from './users.repository';
import { hashPassword, verifyPassword } from './password.util';
import { isRole, type Role } from './roles';

export interface AuthUser {
  id: number;
  username: string;
  role: Role;
  /** Senha provisória: o painel só libera o resto depois da troca. */
  mustChangePassword: boolean;
}

export interface AuthToken {
  token: string;
  expiresAt: string;
}

const SECRET_SETTING_KEY = 'auth.secret';
/** Teto absoluto da sessão. A sessão NÃO cai por tempo de uso: só por inatividade (abaixo) ou ao passar deste teto. */
export const SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24 horas
export const INACTIVITY_TTL_MS = 2 * 60 * 60 * 1000; // 2 horas sem nenhuma requisição
/** Janela em que o fechamento da aba pode ser desfeito pela volta da página
 * (F5/reabrir) — depois dela a sessão marcada é apagada pelo prune. */
const PAGE_CLOSE_GRACE_MS = 30 * 1000; // 30 segundos
const FAILED_LOGIN_DELAY_MS = 600;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function toPublicUser(row: UserRow): AuthUser {
  return {
    id: row.id,
    username: row.username,
    role: row.role,
    mustChangePassword: Number(row.must_change_password) !== 0,
  };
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
    return createHmac('sha256', this.getSecret())
      .update(payload, 'utf-8')
      .digest('hex');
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

  /** Nome de usuário novo: 3 a 64 caracteres, sem espaços nem caracteres de controle. */
  private validateNewUsername(name: string): void {
    if (name.length < 3) {
      throw new BadRequestException(
        'O nome de usuário deve ter ao menos 3 caracteres.',
      );
    }
    if (name.length > 64) {
      throw new BadRequestException(
        'O nome de usuário deve ter no máximo 64 caracteres.',
      );
    }
    if (/[\s\u0000-\u001f]/.test(name)) {
      throw new BadRequestException(
        'O nome de usuário não pode ter espaços (use ponto ou underline).',
      );
    }
  }

  async setup(
    username: string,
    password: string,
  ): Promise<{ user: AuthUser } & AuthToken> {
    const name = username.trim();
    this.validateCredentials(name, password);
    this.validateNewUsername(name);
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
      action: 'Configuração inicial',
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
      throw new UnauthorizedException('Usuário ou senha inválidos.');
    }
    const ok = verifyPassword(password, row.password_hash);
    if (!ok) {
      await sleep(FAILED_LOGIN_DELAY_MS);
      throw new UnauthorizedException('Usuário ou senha inválidos.');
    }
    // Conta desativada: senha confere, mas o acesso foi revogado (403, não 401).
    if (Number(row.active) === 0) {
      throw new ForbiddenException(
        'Usuário desativado. Fale com um administrador.',
      );
    }
    const issued = this.issueTokenFor(row);
    return { user: toPublicUser(row), ...issued };
  }

  async logout(token: string | null | undefined): Promise<void> {
    if (!token) return;
    this.db.instance
      .prepare(`DELETE FROM sessions WHERE token_hash = ?`)
      .run(sha256Hex(token));
  }

  /** Gestão de usuários (FASE B): só admin chega aqui (AuthGuard). */
  listUsers(): PublicUser[] {
    return this.users.list();
  }

  async createUser(
    actor: AuthUser,
    username: string,
    password: string,
    role: Role,
    mustChangePassword = false,
  ): Promise<PublicUser> {
    const name = username.trim();
    this.validateCredentials(name, password);
    this.validateNewUsername(name);
    if (password.length < 8) {
      throw new BadRequestException('A senha deve ter ao menos 8 caracteres.');
    }
    if (!isRole(role)) {
      throw new BadRequestException(
        'Papel inválido (admin, operator ou viewer).',
      );
    }
    if (this.users.findByUsername(name)) {
      throw new ConflictException('Nome de usuário já existe.');
    }
    const row = this.users.create(
      name,
      hashPassword(password),
      role,
      mustChangePassword,
    );
    this.audit.record({
      actor: actor.username,
      action: 'Criação de usuário',
      target: row.username,
      result: 'success',
      detail: { role, mustChangePassword },
    });
    return {
      id: row.id,
      username: row.username,
      role: row.role,
      active: true,
      mustChangePassword: Number(row.must_change_password) !== 0,
      createdAt: row.created_at,
    };
  }

  /**
   * Troca da própria senha (qualquer usuário logado). Exige a senha atual e,
   * dando certo, tira a marca de "troca obrigatória".
   */
  async changePassword(
    user: AuthUser,
    currentPassword: string,
    newPassword: string,
  ): Promise<void> {
    if (!String(currentPassword ?? '') || !String(newPassword ?? '')) {
      throw new BadRequestException('Informe a senha atual e a nova senha.');
    }
    const row = this.users.findById(user.id);
    if (!row || !verifyPassword(currentPassword ?? '', row.password_hash)) {
      await sleep(FAILED_LOGIN_DELAY_MS);
      throw new UnauthorizedException('Senha atual incorreta.');
    }
    const next = String(newPassword ?? '');
    if (next.length < 8) {
      throw new BadRequestException(
        'A nova senha deve ter ao menos 8 caracteres.',
      );
    }
    if (next === currentPassword) {
      throw new BadRequestException(
        'A nova senha deve ser diferente da atual.',
      );
    }
    this.users.setPassword(row.id, hashPassword(next), false);
    this.audit.record({
      actor: row.username,
      action: 'Troca de senha',
      target: row.username,
      result: 'success',
      detail: { forced: Number(row.must_change_password) !== 0 },
    });
  }

  async updateUserRole(
    actor: AuthUser,
    id: number,
    role: Role,
  ): Promise<PublicUser> {
    if (!isRole(role)) {
      throw new BadRequestException(
        'Papel inválido (admin, operator ou viewer).',
      );
    }
    const target = this.requireUser(id);
    if (target.id === actor.id && target.role !== role) {
      throw new ForbiddenException('Você não pode trocar o próprio papel.');
    }
    if (target.role === 'admin' && role !== 'admin') {
      this.assertNotLastActiveAdmin(target.id);
    }
    this.users.updateRole(target.id, role);
    this.audit.record({
      actor: actor.username,
      action: 'Alteração de papel',
      target: target.username,
      result: 'success',
      detail: { from: target.role, to: role },
    });
    const updated = this.requireUser(target.id);
    return this.toPublicListed(updated);
  }

  async setUserActive(
    actor: AuthUser,
    id: number,
    active: boolean,
  ): Promise<PublicUser> {
    const target = this.requireUser(id);
    if (target.id === actor.id && !active) {
      throw new ForbiddenException('Você não pode desativar o próprio acesso.');
    }
    if (!active) {
      this.assertNotLastActiveAdmin(target.id);
    }
    this.users.setActive(target.id, active);
    if (!active) this.deleteSessionsOfUser(target.id);
    this.audit.record({
      actor: actor.username,
      action: active ? 'Ativação de usuário' : 'Desativação de usuário',
      target: target.username,
      result: 'success',
      detail: {},
    });
    const updated = this.requireUser(target.id);
    return this.toPublicListed(updated);
  }

  async removeUser(actor: AuthUser, id: number): Promise<void> {
    const target = this.requireUser(id);
    if (target.id === actor.id) {
      throw new ForbiddenException('Você não pode excluir o próprio usuário.');
    }
    this.assertNotLastActiveAdmin(target.id);
    this.deleteSessionsOfUser(target.id);
    this.users.remove(target.id);
    this.audit.record({
      actor: actor.username,
      action: 'Exclusão de usuário',
      target: target.username,
      result: 'success',
      detail: {},
    });
  }

  private requireUser(id: number): UserRow {
    const row = this.users.findById(id);
    if (!row) {
      throw new NotFoundException('Usuário não encontrado.');
    }
    return row;
  }

  private toPublicListed(row: UserRow): PublicUser {
    return {
      id: row.id,
      username: row.username,
      role: row.role,
      active: Number(row.active) !== 0,
      mustChangePassword: Number(row.must_change_password) !== 0,
      createdAt: row.created_at,
    };
  }

  /** Nunca deixar o sistema sem ao menos um admin ativo. */
  private assertNotLastActiveAdmin(targetId: number): void {
    const target = this.requireUser(targetId);
    if (target.role !== 'admin' || Number(target.active) === 0) return;
    if (this.users.countActiveAdmins() <= 1) {
      throw new ForbiddenException(
        'Não é possível remover o último administrador ativo.',
      );
    }
  }

  private deleteSessionsOfUser(userId: number): void {
    try {
      this.db.instance
        .prepare(`DELETE FROM sessions WHERE user_id = ?`)
        .run(userId);
    } catch {
      /* limpeza é best-effort */
    }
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
        .prepare(
          `SELECT user_id, expires_at, last_activity, created_at FROM sessions WHERE token_hash = ?`,
        )
        .get(sha256Hex(token)) as
        | {
            user_id: number;
            expires_at: string;
            last_activity: string | null;
            created_at: string | null;
          }
        | undefined;
      if (!session) return null;
      if (Date.parse(session.expires_at) <= Date.now()) {
        this.deleteSessionByHash(sha256Hex(token));
        return null;
      }
      // Ociosa de verdade: sem requisição há mais de INACTIVITY_TTL_MS (checado aqui, não só na limpeza periódica).
      const lastSeen = Date.parse(
        session.last_activity ?? session.created_at ?? '',
      );
      if (
        Number.isFinite(lastSeen) &&
        Date.now() - lastSeen > INACTIVITY_TTL_MS
      ) {
        this.deleteSessionByHash(sha256Hex(token));
        return null;
      }
      const row = this.users.findById(session.user_id);
      if (!row || row.id !== id) return null;
      // Desativado depois do login: a sessão deixa de valer.
      if (Number(row.active) === 0) {
        this.deleteSessionsOfUser(row.id);
        return null;
      }
      // Atualizar last_activity e desfazer qualquer marca de fechamento —
      // qualquer request autenticado prova que a página continua viva
      // (é o que mantém o login ao atualizar a página / reabrir a aba).
      this.db.instance
        .prepare(
          `UPDATE sessions SET last_activity = ?, pending_close_at = NULL WHERE token_hash = ?`,
        )
        .run(new Date().toISOString(), sha256Hex(token));
      this.pruneExpiredSessions();
      return toPublicUser(row);
    } catch {
      return null;
    }
  }

  /**
   * Marca a sessão como "fechando" (beacon de fechar a aba). NÃO apaga:
   * se a página voltar em PAGE_CLOSE_GRACE_MS, verifyToken limpa a marca;
   * se não voltar, pruneExpiredSessions apaga a sessão.
   */
  markClosing(token: string | null | undefined): void {
    if (!token) return;
    try {
      this.db.instance
        .prepare(
          `UPDATE sessions SET pending_close_at = ? WHERE token_hash = ?`,
        )
        .run(new Date().toISOString(), sha256Hex(token));
    } catch {
      /* best-effort */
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
      // Also prune sessions inactive for more than 2 horas
      const cutoff = new Date(Date.now() - INACTIVITY_TTL_MS).toISOString();
      this.db.instance
        .prepare(
          `DELETE FROM sessions WHERE last_activity IS NOT NULL AND last_activity <= ?`,
        )
        .run(cutoff);
      // Sessões marcadas como "fechando" (beacon de fechar a aba) sem
      // confirmação de volta da página em PAGE_CLOSE_GRACE_MS: logoff
      // adiado — quem fechou de verdade não volta, quem atualizou a página
      // teve a marca limpa pelo próprio verifyToken antes daqui.
      const closeCutoff = new Date(
        Date.now() - PAGE_CLOSE_GRACE_MS,
      ).toISOString();
      this.db.instance
        .prepare(
          `DELETE FROM sessions WHERE pending_close_at IS NOT NULL AND pending_close_at <= ?`,
        )
        .run(closeCutoff);
    } catch {
      /* limpeza é best-effort */
    }
  }
}
