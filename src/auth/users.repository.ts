import { Injectable } from '@nestjs/common';
import { DatabaseService } from '../persistence/database.service';
import type { Role } from './roles';

export interface UserRow {
  id: number;
  username: string;
  password_hash: string;
  role: Role;
  created_at: string;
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

  create(username: string, passwordHash: string, role: Role): UserRow {
    const createdAt = new Date().toISOString();
    const result = this.db.instance
      .prepare(
        `INSERT INTO users (username, password_hash, role, created_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(username.trim(), passwordHash, role, createdAt);
    const id = Number(result.lastInsertRowid);
    const row = this.findById(id);
    if (!row) {
      throw new Error('Não foi possível carregar o usuário criado.');
    }
    return row;
  }

  list(): Array<{ id: number; username: string; role: Role; createdAt: string }> {
    const rows = this.db.instance
      .prepare(
        `SELECT id, username, role, created_at FROM users ORDER BY id ASC`,
      )
      .all() as Array<{
      id: number;
      username: string;
      role: Role;
      created_at: string;
    }>;
    return rows.map((r) => ({
      id: r.id,
      username: r.username,
      role: r.role,
      createdAt: r.created_at,
    }));
  }
}
