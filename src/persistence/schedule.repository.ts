import { Injectable } from '@nestjs/common';
import { DatabaseService } from './database.service';

export interface Schedule {
  id?: number;
  name: string;
  environmentId: string;
  action: string;
  scheduledFor: string;
  status: 'pending' | 'running' | 'done' | 'failed';
  payload?: unknown;
  createdAt: string;
  /** Usuário que criou (para a auditoria da execução). Ausente nos antigos. */
  createdBy?: string;
}

@Injectable()
export class ScheduleRepository {
  constructor(private readonly db: DatabaseService) {}

  create(schedule: Omit<Schedule, 'id' | 'createdAt' | 'status'>): number {
    const result = this.db.instance
      .prepare(
        `INSERT INTO schedules (name, environment_id, action, scheduled_for, status, payload, created_at, created_by)
         VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`,
      )
      .run(
        schedule.name,
        schedule.environmentId,
        schedule.action,
        schedule.scheduledFor,
        schedule.payload !== undefined
          ? JSON.stringify(schedule.payload)
          : null,
        new Date().toISOString(),
        schedule.createdBy ?? null,
      );
    return Number(result.lastInsertRowid);
  }

  pendingDue(now: string): Array<Record<string, unknown>> {
    return this.db.instance
      .prepare(
        `SELECT * FROM schedules
         WHERE status = 'pending' AND scheduled_for <= ?
         ORDER BY scheduled_for ASC`,
      )
      .all(now) as Array<Record<string, unknown>>;
  }

  list(): Array<Record<string, unknown>> {
    return this.db.instance
      .prepare(
        `SELECT * FROM schedules
         ORDER BY scheduled_for ASC, id DESC`,
      )
      .all() as Array<Record<string, unknown>>;
  }

  remove(id: number): boolean {
    const result = this.db.instance
      .prepare(`DELETE FROM schedules WHERE id = ?`)
      .run(id);
    return result.changes > 0;
  }

  markRunning(id: number): void {
    this.db.instance
      .prepare(`UPDATE schedules SET status = 'running' WHERE id = ?`)
      .run(id);
  }

  postpone(id: number, newScheduledFor: string): void {
    this.db.instance
      .prepare(
        `UPDATE schedules SET status = 'pending', scheduled_for = ? WHERE id = ?`,
      )
      .run(newScheduledFor, id);
  }

  finish(id: number, status: 'done' | 'failed', result?: unknown): void {
    this.db.instance
      .prepare(
        `UPDATE schedules
         SET status = ?, executed_at = ?, result = ?
         WHERE id = ?`,
      )
      .run(
        status,
        new Date().toISOString(),
        result !== undefined ? JSON.stringify(result) : null,
        id,
      );
  }
}
