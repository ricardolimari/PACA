import { Injectable, Optional } from '@nestjs/common';
import { OperationLogService } from '../logging/operation-log.service';
import { DatabaseService } from './database.service';
import { currentEnvOrUndefined } from './env-context';

export interface AuditEntry {
  actor: string;
  action: string;
  target?: string;
  result: 'success' | 'failure' | 'aborted';
  detail?: unknown;
}

export interface AuditFilters {
  action?: string;
  actor?: string;
  /** Exclui UM actor exato (case-insensitive) — usado pela UI para esconder
   * registros internos do sistema (ex.: 'web-ui') sem afetar o diagnóstico. */
  excludeActor?: string;
  result?: string;
  since?: string;
  until?: string;
  q?: string;
  limit?: number;
  offset?: number;
}

export interface AuditPage {
  rows: Array<Record<string, unknown>>;
  total: number;
  limit: number;
  offset: number;
}

export const AUDIT_LIST_DEFAULT_LIMIT = 100;
export const AUDIT_LIST_MAX_LIMIT = 1000;
export const AUDIT_EXPORT_MAX_LIMIT = 5000;

/** Retenção padrão da auditoria (dias) quando nada está configurado. */
export const AUDIT_RETENTION_DEFAULT_DAYS = 90;
/** Chave em `settings` para a retenção configurada da auditoria (dias). */
export const AUDIT_RETENTION_SETTING_KEY = 'audit.retentionDays';
/** Piso de segurança: nunca apaga com menos de 1 dia (nunca apaga tudo). */
export const AUDIT_RETENTION_MIN_DAYS = 1;
/** Teto de sanidade para o purge (evita valor absurdo manter lixo eterno). */
export const AUDIT_RETENTION_MAX_DAYS = 3650;

/**
 * Sanitiza o nº de dias de retenção: inteiro, mín. 1 (nunca apaga tudo),
 * máx. 3650; inválido/vazio cai no default de 90 dias.
 */
export function sanitizeAuditRetentionDays(raw: unknown): number {
  if (raw === null || raw === undefined) return AUDIT_RETENTION_DEFAULT_DAYS;
  if (typeof raw === 'string' && raw.trim() === '')
    return AUDIT_RETENTION_DEFAULT_DAYS;
  const n = typeof raw === 'string' ? Number(raw.trim()) : Number(raw);
  if (!Number.isFinite(n)) return AUDIT_RETENTION_DEFAULT_DAYS;
  return Math.min(
    AUDIT_RETENTION_MAX_DAYS,
    Math.max(AUDIT_RETENTION_MIN_DAYS, Math.floor(n)),
  );
}

/** Escapa um campo para CSV com `;` (aspas duplas quando há `;`, `"` ou quebra). */
export function escapeAuditCsvField(value: unknown): string {
  const text =
    value === null || value === undefined
      ? ''
      : typeof value === 'object'
        ? JSON.stringify(value)
        : String(value);
  return /[";\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** Serializa linhas de auditoria em CSV (`;`, com cabeçalho). */
export function auditRowsToCsv(rows: Array<Record<string, unknown>>): string {
  const header = 'id;timestamp;ambiente;actor;action;target;result;detail';
  const lines = rows.map((r) =>
    [
      escapeAuditCsvField(r.id),
      escapeAuditCsvField(r.timestamp),
      escapeAuditCsvField(
        typeof r.detail === 'object' && r.detail !== null
          ? ((r.detail as { env?: unknown }).env ?? '')
          : '',
      ),
      escapeAuditCsvField(r.actor),
      escapeAuditCsvField(r.action),
      escapeAuditCsvField(r.target ?? ''),
      escapeAuditCsvField(r.result),
      escapeAuditCsvField(
        typeof r.detail === 'object' && r.detail !== null
          ? JSON.stringify(r.detail)
          : (r.detail ?? ''),
      ),
    ].join(';'),
  );
  return [header, ...lines].join('\r\n') + '\r\n';
}

export function clampAuditLimit(
  raw: unknown,
  fallback = AUDIT_LIST_DEFAULT_LIMIT,
  max = AUDIT_LIST_MAX_LIMIT,
): number {
  const n = typeof raw === 'string' ? Number(raw) : (raw as number);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(1, Math.floor(n)));
}

export function clampAuditOffset(raw: unknown): number {
  const n = typeof raw === 'string' ? Number(raw) : (raw as number);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.floor(n));
}

/** Expande `since`/`until` (`AAAA-MM-DD` vira início/fim do dia, ISO passa direto). */
export function expandAuditBound(value: string, isEnd: boolean): string {
  const v = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) {
    return isEnd ? `${v}T23:59:59.999` : `${v}T00:00:00.000`;
  }
  return v;
}

/** Escapa %, _ e \ para o LIKE ... ESCAPE '\': a busca por "%" deixa de casar com tudo. */
export function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`);
}

function buildAuditWhere(filters: AuditFilters): {
  clause: string;
  params: unknown[];
} {
  const conds: string[] = [];
  const params: unknown[] = [];
  const action = filters.action?.trim();
  if (action) {
    conds.push(`LOWER(action) LIKE ? ESCAPE '\\'`);
    params.push(`%${escapeLike(action.toLowerCase())}%`);
  }
  const actor = filters.actor?.trim();
  if (actor) {
    conds.push(`LOWER(actor) LIKE ? ESCAPE '\\'`);
    params.push(`%${escapeLike(actor.toLowerCase())}%`);
  }
  const excludeActor = filters.excludeActor?.trim();
  if (excludeActor) {
    // Exclusão exata (não LIKE): só o actor interno indicado some da lista.
    conds.push(`LOWER(actor) <> ?`);
    params.push(excludeActor.toLowerCase());
  }
  const result = filters.result?.trim();
  if (result) {
    conds.push(`result = ?`);
    params.push(result);
  }
  const since = filters.since?.trim();
  if (since) {
    conds.push(`timestamp >= ?`);
    params.push(expandAuditBound(since, false));
  }
  const until = filters.until?.trim();
  if (until) {
    conds.push(`timestamp <= ?`);
    params.push(expandAuditBound(until, true));
  }
  const q = filters.q?.trim();
  if (q) {
    conds.push(
      `(LOWER(COALESCE(target, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(detail, '')) LIKE ? ESCAPE '\\')`,
    );
    const like = `%${escapeLike(q.toLowerCase())}%`;
    params.push(like, like);
  }
  return {
    clause: conds.length ? ` WHERE ${conds.join(' AND ')}` : '',
    params,
  };
}

function parseAuditRows(rows: unknown): Array<Record<string, unknown>> {
  return (rows as Array<Record<string, unknown>>).map((row) => {
    const r = row;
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

@Injectable()
export class AuditLogService {
  constructor(
    private readonly db: DatabaseService,
    @Optional() private readonly oplog?: OperationLogService,
  ) {}

  record(entry: AuditEntry): void {
    // Ambiente (etiqueta) em que a ação rodou, quando o painel/agendamento a
    // informou: entra no detalhe para a auditoria dizer "em Homologação".
    const env = currentEnvOrUndefined();
    if (
      env &&
      (entry.detail === undefined ||
        (entry.detail !== null &&
          typeof entry.detail === 'object' &&
          !Array.isArray(entry.detail) &&
          !('env' in entry.detail)))
    ) {
      entry = {
        ...entry,
        detail: { ...(entry.detail ?? {}), env },
      };
    }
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
    // Espelho dev-only no log operacional em arquivo (origem `audit`,
    // com `detail` redigido). A SQLite continua sendo a auditoria oficial;
    // aqui é só a fonte paralela legível em disco. Nunca quebra o record.
    try {
      this.oplog?.auditLine(entry);
    } catch {
      /* log em arquivo é best-effort */
    }
  }

  list(limit = 200): Array<Record<string, unknown>> {
    return this.listFiltered({ limit }).rows;
  }

  /**
   * Apaga registros mais antigos que `days` dias (comparação sobre
   * `timestamp` ISO). O nº de dias é sanitizado (mín. 1 — nunca apaga
   * tudo). Retorna quantas linhas foram removidas.
   */
  purgeOlderThanDays(days: unknown): number {
    const safeDays = sanitizeAuditRetentionDays(days);
    const cutoff = new Date(
      Date.now() - safeDays * 24 * 60 * 60 * 1000,
    ).toISOString();
    const result = this.db.instance
      .prepare(`DELETE FROM audit_log WHERE timestamp < ?`)
      .run(cutoff);
    return Number(result.changes ?? 0);
  }

  /**
   * Lista com filtros combinados (WHERE dinâmico + COUNT total).
   * - action/actor: contém (LIKE, case-insensitive no ASCII via LOWER).
   * - result: igualdade exata.
   * - since/until: comparados sobre `timestamp` (ISO); data `AAAA-MM-DD`
   *   pura vira início/fim do dia.
   * - q: contém em `target` ou `detail` (texto bruto).
   */
  listFiltered(filters: AuditFilters = {}): AuditPage {
    const limit = clampAuditLimit(filters.limit, AUDIT_LIST_DEFAULT_LIMIT);
    const offset = clampAuditOffset(filters.offset);
    const { clause, params } = buildAuditWhere(filters);
    const totalRow = this.db.instance
      .prepare(`SELECT COUNT(*) AS total FROM audit_log${clause}`)
      .get(...params) as { total: number };
    const rows = this.db.instance
      .prepare(
        `SELECT id, timestamp, actor, action, target, result, detail
         FROM audit_log${clause}
         ORDER BY id DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset);
    return { rows: parseAuditRows(rows), total: totalRow.total, limit, offset };
  }
}
