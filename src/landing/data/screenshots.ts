// PACA Landing — Screenshots Data
// Placeholders: substituir por prints reais do painel (script Playwright em src/landing/scripts/capture-screenshots.ts)

export interface Screenshot {
  id: string;
  title: string;
  description: string;
  image: string; // path or placeholder identifier
  alt: string;
}

export const screenshots: Screenshot[] = [
  {
    id: 'environments',
    title: 'Ambientes Descobertos',
    description:
      'Lista de todos os ambientes de todos os .ini — cada card mostra serviço, SourcePath, RPO, status do serviço Windows.',
    image: 'placeholder-environments',
    alt: 'Tabela de ambientes descobertos com trilho de severidade',
  },
  {
    id: 'rpo-deploy',
    title: 'Deploy RPO com Timeline',
    description:
      'Configuração de compila/produção, upload de patch, dry-run, impact, clone-preview. Timeline visual do deploy: validação → compilação → promoção → restart → UPDDISTR.',
    image: 'placeholder-rpo-deploy',
    alt: 'Formulário de deploy RPO com steps laterais',
  },
  {
    id: 'audit',
    title: 'Auditoria & Logs',
    description:
      'Log filtrado por ação, ator, resultado, data. Export CSV. Detalhe expande com payload completo. Auditoria de cada deploy, patch, clone, schedule.',
    image: 'placeholder-audit',
    alt: 'Tabela de auditoria com filtros e botão export CSV',
  },
  {
    id: 'schedules',
    title: 'Agendamento Operacional',
    description:
      'Cria agendamentos one-off ou recorrentes para rpoDeploy, patch, binary, dictionaryRun, start/stop/restart. Payload rico tipado por ação. Daemon executa a cada 30s.',
    image: 'placeholder-schedules',
    alt: 'Formulário de agendamento com seletor de ação e payload dinâmico',
  },
] as const;
