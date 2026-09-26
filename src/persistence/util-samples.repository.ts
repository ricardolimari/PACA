import { Injectable } from '@nestjs/common';
import { DatabaseService } from './database.service';

export type UtilSampleKind = 'latency' | 'memory';

export interface UtilSampleInput {
  kind: UtilSampleKind;
  /** Rótulo do alvo: 'svc:<nome>' | 'dba:<host:porta>' | 'db:<host:porta>'. */
  target: string;
  /** ms (latência) ou bytes RSS (memória); -1 = medição falhou. */
  value: number;
  /** JSON livre: { cpuPct, ok, connected, error, pid, stopped }. */
  extra?: Record<string, unknown>;
  /** ISO UTC; default = agora. */
  sampledAt?: string;
}

export interface UtilSampleRow {
  id: number;
  kind: string;
  target: string;
  value: number;
  extra: string | null;
  sampled_at: string;
}

/** Retenção fixa das amostras de utilitários (dias). */
export const UTIL_SAMPLES_RETENTION_DAYS = 7;

/**
 * Histórico de amostras dos utilitários (latência TCP e memória). Escrito
 * pelo daemon a cada 60s e podado a cada 1h (retenção de 7 dias).
 */
@Injectable()
export class UtilSamplesRepository {
  constructor(private readonly dbService: DatabaseService) {}

  /** Insere uma amostra. Nunca lança por `extra` inválido (serialização defensiva). */
  insert(sample: UtilSampleInput): void {
    let extra: string | null = null;
    if (sample.extra) {
      try {
        extra = JSON.stringify(sample.extra);
      } catch {
        extra = null;
      }
    }
    this.dbService.instance
      .prepare(
        `INSERT INTO util_samples (kind, target, value, extra, sampled_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        sample.kind,
        sample.target,
        sample.value,
        extra,
        sample.sampledAt ?? new Date().toISOString(),
      );
  }

  /** Amostras de um tipo desde um instante ISO (inclusive), por alvo/hora. */
  recent(kind: UtilSampleKind, sinceIso: string): UtilSampleRow[] {
    return this.dbService.instance
      .prepare(
        `SELECT id, kind, target, value, extra, sampled_at
           FROM util_samples
          WHERE kind = ? AND sampled_at >= ?
          ORDER BY target, sampled_at`,
      )
      .all(kind, sinceIso) as UtilSampleRow[];
  }

  /**
   * Apaga amostras mais antigas que a retenção (default 7 dias). O cutoff é
   * calculado em ISO UTC no JS para casar com o formato gravado em
   * `sampled_at` (comparação lexicográfica consistente). Retorna o removido.
   */
  pruneOlderThanDays(days = UTIL_SAMPLES_RETENTION_DAYS): number {
    const cutoff = new Date(
      Date.now() - Math.max(1, days) * 24 * 60 * 60 * 1000,
    ).toISOString();
    const result = this.dbService.instance
      .prepare(`DELETE FROM util_samples WHERE sampled_at < ?`)
      .run(cutoff);
    return Number(result.changes ?? 0);
  }
}
