import { Injectable } from '@nestjs/common';
import { DictionaryService } from './dictionary.service';
import { RpoDeployService } from './rpo-deploy.service';

export interface ActivityTask {
  kind: string;
  /** Nome da tarefa na linguagem do operador. */
  label: string;
  environmentId?: string;
  /** ISO de quando começou (quando conhecido). */
  since?: string;
}

const RPO_LABELS: Record<string, string> = {
  deploy: 'Aplicação de patch/fonte',
  compile: 'Compilação no compila',
  rollback: 'Rollback de RPO',
  restart: 'Reinício dos appservers de produção',
  defrag: 'Desfragmentação do RPO',
};

/** "Não é possível agora: a tarefa X está em execução…" (texto único para o painel, a API e o log). */
export function describeBusy(tasks: ActivityTask[]): string {
  const t = tasks[0];
  if (!t) return '';
  const when = t.since
    ? ` desde ${new Date(t.since).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}`
    : '';
  const where = t.environmentId ? ` em ${t.environmentId}` : '';
  const more =
    tasks.length > 1 ? ` (e mais ${tasks.length - 1} em andamento)` : '';
  return `Não é possível agora: a tarefa "${t.label}" está em execução${where}${when}${more}. Aguarde terminar e tente de novo.`;
}

/**
 * O que está rodando AGORA e mexe nos serviços: deploy/rollback/reinício/desfragmentação (locks do
 * RpoDeployService), atualização de dicionário, e o que não tem lock próprio mas reinicia serviço
 * (ação individual ou em massa, modo exclusivo, limpeza de logs com reinício, agendamento em execução),
 * registrado por `track`. O guarda global usa isto para barrar ações que dependem dos serviços no ar.
 */
@Injectable()
export class ActivityService {
  private readonly tracked = new Map<number, ActivityTask>();
  private seq = 0;

  constructor(
    private readonly rpo: RpoDeployService,
    private readonly dictionary: DictionaryService,
  ) {}

  /** Marca o início de uma tarefa e devolve a função que a encerra (para quem não cabe num callback). */
  begin(kind: string, label: string, environmentId?: string): () => void {
    const id = ++this.seq;
    this.tracked.set(id, {
      kind,
      label,
      environmentId,
      since: new Date().toISOString(),
    });
    return () => {
      this.tracked.delete(id);
    };
  }

  /** Registra `fn` como tarefa em andamento enquanto ela roda (sempre libera, mesmo se falhar). */
  async track<T>(
    kind: string,
    label: string,
    fn: () => Promise<T>,
    environmentId?: string,
  ): Promise<T> {
    const end = this.begin(kind, label, environmentId);
    try {
      return await fn();
    } finally {
      end();
    }
  }

  current(): ActivityTask[] {
    const tasks: ActivityTask[] = [];
    const kinds = this.rpo.getBusyKinds();
    const since = this.rpo.getBusySince();
    for (const env of this.rpo.getBusyEnvironments()) {
      const kind = kinds[env] ?? 'deploy';
      tasks.push({
        kind,
        label: RPO_LABELS[kind] ?? 'Operação de RPO',
        environmentId: env,
        since: since[env],
      });
    }
    for (const env of this.dictionary.getBusyEnvironments()) {
      tasks.push({
        kind: 'dictionary',
        label: 'Atualização de dicionário (UPDDISTR)',
        environmentId: env,
      });
    }
    tasks.push(...this.tracked.values());
    return tasks;
  }
}
