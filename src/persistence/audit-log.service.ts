import { Injectable } from '@nestjs/common';
import { DatabaseService } from './database.service';

export interface AuditEntry {
  actor: string;
  action: string;
  target?: string;
  result: 'success' | 'failure' | 'aborted';
  detail?: unknown;
}

@Injectable()
export class AuditLogService {
  constructor(private readonly db: DatabaseService) {}

  record(entry: AuditEntry): void {
    this.db.instance
      .prepare(
        `INSERT INTO audit_log (timestamp, actor, action, target, result, detail)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        new Date().toISOString(),
        entry.actor,
        entry.action,
        entry.target ?? null,
        entry.result,
        entry.detail !== undefined ? JSON.stringify(entry.detail) : null,
      );
  }

  list(limit = 200): Array<Record<string, unknown>> {
    const rows = this.db.instance
      .prepare(
        `SELECT id, timestamp, actor, action, target, result, detail
         FROM audit_log
         ORDER BY id DESC
         LIMIT ?`,
      )
      .all(limit);
    return rows.map((row) => {
      const r = row as Record<string, unknown>;
      if (typeof r.detail === 'string') {
        try {
          r.detail = JSON.parse(r.detail);
        } catch {
          /* keep raw */
        }
      }
      return r;
    });
  }
}
