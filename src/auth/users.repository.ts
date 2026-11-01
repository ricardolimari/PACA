import { Injectable } from '@nestjs/common';
import { DatabaseService } from '../persistence/database.service';
import type { Role } from './roles';

export interface UserRow {
  id: number;
  username: string;
  password_hash: string;
  role: Role;
  active: number;
  /** 1 = precisa definir uma nova senha antes de usar o painel. */
  must_change_password: number;
  created_at: string;
}

export interface PublicUser {
  id: number;
  username: string;
  role: Role;
  active: boolean;
  /** Ainda não trocou a senha provisória (troca obrigatória no primeiro acesso). */
  mustChangePassword: boolean;
  createdAt: string;
}

function toPublic(row: {
  id: number;
  username: string;
  role: Role;
  active: number;
  must_change_password: number;
  created_at: string;
}): PublicUser {
  return {
    id: row.id,
    username: row.username,
    role: row.role,
    active: Number(row.active) !== 0,
    mustChangePassword: Number(row.must_change_password) !== 0,
    createdAt: row.created_at,
  };
}

@Injectable()
export class UsersRepository {
  constructor(private readonly db: DatabaseService) {}

  count(): number {
    const row = this.db.instance
      .prepare(`SELECT COUNT(*) AS total FROM users`)
      .get() as { total: number };
    return Number(row.total);
  }

  findByUsername(username: string): UserRow | undefined {
    const name = username.trim();
    if (!name) return undefined;
    return this.db.instance
      .prepare(`SELECT * FROM users WHERE username = ? COLLATE NOCASE`)
      .get(name) as UserRow | undefined;
  }

  findById(id: number): UserRow | undefined {
    return this.db.instance
      .prepare(`SELECT * FROM users WHERE id = ?`)
      .get(id) as UserRow | undefined;
  }

  create(
    username: string,
    passwordHash: string,
    role: Role,
    mustChangePassword = false,
  ): UserRow {
    const createdAt = new Date().toISOString();
    const result = this.db.instance
      .prepare(
        `INSERT INTO users (username, password_hash, role, active, must_change_password, created_at)
         VALUES (?, ?, ?, 1, ?, ?)`,
      )
      .run(
        username.trim(),
        passwordHash,
        role,
        mustChangePassword ? 1 : 0,
        createdAt,
      );
    const id = Number(result.lastInsertRowid);
    const row = this.findById(id);
    if (!row) {
      throw new Error('Não foi possível carregar o usuário criado.');
    }
    return row;
  }

  list(): PublicUser[] {
    const rows = this.db.instance
      .prepare(
        `SELECT id, username, role, active, must_change_password, created_at FROM users ORDER BY id ASC`,
      )
      .all() as Array<{
      id: number;
      username: string;
      role: Role;
      active: number;
      must_change_password: number;
      created_at: string;
    }>;
    return rows.map(toPublic);
  }

  /** Quantos administradores ativos restam (guarda do último admin). */
  countActiveAdmins(): number {
    const row = this.db.instance
      .prepare(
        `SELECT COUNT(*) AS total FROM users WHERE role = 'admin' AND active = 1`,
      )
      .get() as { total: number };
    return Number(row.total);
  }

  updateRole(id: number, role: Role): void {
    this.db.instance
      .prepare(`UPDATE users SET role = ? WHERE id = ?`)
      .run(role, id);
  }

  setPassword(id: number, passwordHash: string, mustChange: boolean): void {
    this.db.instance
      .prepare(
        `UPDATE users SET password_hash = ?, must_change_password = ? WHERE id = ?`,
      )
      .run(passwordHash, mustChange ? 1 : 0, id);
  }

  setActive(id: number, active: boolean): void {
    this.db.instance
      .prepare(`UPDATE users SET active = ? WHERE id = ?`)
      .run(active ? 1 : 0, id);
  }

  remove(id: number): void {
    this.db.instance.prepare(`DELETE FROM users WHERE id = ?`).run(id);
  }
}
