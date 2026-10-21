import { Injectable } from '@nestjs/common';
import { DatabaseService } from './database.service';

/**
 * Histórico do último LIB (patch estrutural) aplicado por ambiente.
 * O "Inspecionar" da página Binários compara o SHA-256 do ZIP enviado
 * com o gravado aqui para decidir "já atualizado / desatualizado".
 */
export interface LibUpdateRow {
  environmentId: string;
  zipName: string;
  zipHash: string;
  appliedAt: string;
  actor: string | null;
}

@Injectable()
export class LibUpdateRepository {
  constructor(private readonly db: DatabaseService) {}

  get(environmentId: string): LibUpdateRow | null {
    const row = this.db.instance
      .prepare(
        `SELECT environment_id, zip_name, zip_hash, applied_at, actor
         FROM lib_updates WHERE environment_id = ?`,
      )
      .get(environmentId) as LibUpdateRow | undefined;
    return row ?? null;
  }

  list(): LibUpdateRow[] {
    return this.db.instance
      .prepare(
        `SELECT environment_id, zip_name, zip_hash, applied_at, actor
         FROM lib_updates`,
      )
      .all() as LibUpdateRow[];
  }

  record(entry: LibUpdateRow): void {
    this.db.instance
      .prepare(
        `INSERT INTO lib_updates (environment_id, zip_name, zip_hash, applied_at, actor)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(environment_id) DO UPDATE SET
           zip_name = excluded.zip_name,
           zip_hash = excluded.zip_hash,
           applied_at = excluded.applied_at,
           actor = excluded.actor`,
      )
      .run(
        entry.environmentId,
        entry.zipName,
        entry.zipHash,
        entry.appliedAt,
        entry.actor,
      );
  }
}
