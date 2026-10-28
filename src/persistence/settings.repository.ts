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

  /** Obtém um array de strings salvo como JSON. Retorna array vazio se não existir. */
  getArray(key: string): string[] {
    const raw = this.get(key);
    if (!raw) return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.map((p) => String(p));
    } catch {
      return [];
    }
  }

  /** Salva um array de strings como JSON. */
  setArray(key: string, value: string[]): void {
    this.set(key, JSON.stringify(value));
  }

  /**
   * Pastas de DBAccess configuradas (master + slaves): array novo
   * `lastDbaPaths` com fallback ao `lastDbaPath` legado (string única).
   */
  dbaPaths(): string[] {
    const arr = this.getArray('lastDbaPaths')
      .map((p) => p.trim())
      .filter(Boolean);
    if (arr.length) return arr;
    const legacy = (this.get('lastDbaPath') ?? '').trim();
    return legacy ? [legacy] : [];
  }

  /**
   * Pastas de TSS configuradas (algum cliente tem mais de um TSS): array
   * novo `lastTssPaths` com fallback ao `lastTssPath` legado (string única).
   */
  tssPaths(): string[] {
    const arr = this.getArray('lastTssPaths')
      .map((p) => p.trim())
      .filter(Boolean);
    if (arr.length) return arr;
    const legacy = (this.get('lastTssPath') ?? '').trim();
    return legacy ? [legacy] : [];
  }

  all(): Record<string, string> {
    const rows = this.db.instance
      .prepare(`SELECT key, value FROM settings`)
      .all() as Array<{ key: string; value: string }>;
    return Object.fromEntries(rows.map((r) => [r.key, r.value]));
  }
}
