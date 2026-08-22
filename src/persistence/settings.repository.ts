import { Injectable } from '@nestjs/common';
import { DatabaseService } from './database.service';

@Injectable()
export class SettingsRepository {
  constructor(private readonly db: DatabaseService) {}

  get(key: string): string | null {
    const row = this.db.instance
      .prepare(`SELECT value FROM settings WHERE key = ?`)
      .get(key) as { value: string } | undefined;
    return row ? row.value : null;
  }

  set(key: string, value: string): void {
    this.db.instance
      .prepare(
        `INSERT INTO settings (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(key, value);
  }

  all(): Record<string, string> {
    const rows = this.db.instance
      .prepare(`SELECT key, value FROM settings`)
      .all() as Array<{ key: string; value: string }>;
    return Object.fromEntries(rows.map((r) => [r.key, r.value]));
  }
}
