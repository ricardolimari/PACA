import type { ScStuckDecision, ScStuckInfo } from './sc.service';

/** Quanto o PACA espera a resposta do usuário antes de desistir (deploy falha e faz rollback, como antes). */
export const STUCK_DECISION_TIMEOUT_MS = 5 * 60_000;

export interface PendingStuck {
  environmentId: string;
  service: string;
  pid: number;
  /** ISO de quando o serviço foi dado como travado. */
  since: string;
}

interface Entry {
  info: PendingStuck;
  promise: Promise<ScStuckDecision>;
  resolve: (decision: ScStuckDecision) => void;
  timer: NodeJS.Timeout;
}

/**
 * Decisões pendentes de "matar à força o serviço que o Windows não conseguiu parar" durante um deploy,
 * rollback ou reinício feito por um usuário (fluxo longo em segundo plano, sem tela esperando resposta).
 * O painel enxerga a lista em GET /api/rpo/deploy/status (pendingStuck), mostra o alerta e responde por
 * POST /api/services/:name/force-kill-decision. Sem resposta no prazo, vale "deixar" (a operação falha).
 */
export class StuckDecisions {
  private readonly pending = new Map<string, Entry>();

  ask(
    environmentId: string,
    info: ScStuckInfo,
    timeoutMs = STUCK_DECISION_TIMEOUT_MS,
  ): Promise<ScStuckDecision> {
    const existing = this.pending.get(info.service);
    if (existing) return existing.promise;
    let resolve!: (decision: ScStuckDecision) => void;
    const promise = new Promise<ScStuckDecision>((r) => {
      resolve = r;
    });
    const finish = (decision: ScStuckDecision) => {
      const entry = this.pending.get(info.service);
      if (entry) {
        clearTimeout(entry.timer);
        this.pending.delete(info.service);
      }
      resolve(decision);
    };
    const timer = setTimeout(() => finish('leave'), timeoutMs);
    timer.unref();
    this.pending.set(info.service, {
      info: {
        environmentId,
        service: info.service,
        pid: info.pid,
        since: new Date().toISOString(),
      },
      promise,
      resolve: finish,
      timer,
    });
    return promise;
  }

  list(environmentId?: string): PendingStuck[] {
    return [...this.pending.values()]
      .map((e) => e.info)
      .filter((i) => !environmentId || i.environmentId === environmentId);
  }

  /** Resposta do usuário. false se não havia decisão pendente para esse serviço (já expirou ou foi respondida). */
  decide(service: string, kill: boolean): boolean {
    const entry = this.pending.get(service);
    if (!entry) return false;
    entry.resolve(kill ? 'kill' : 'leave');
    return true;
  }
}

/** Instância única do processo (deploy e controllers compartilham). */
export const stuckDecisions = new StuckDecisions();
