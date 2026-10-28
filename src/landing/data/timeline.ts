// PACA Landing — Timeline Steps Data

export interface TimelineStep {
  id: string;
  number: number;
  title: string;
  description: string;
  severity: 'neutral' | 'ok' | 'warn' | 'critical';
  tags: string[];
}

export const timelineSteps: TimelineStep[] = [
  {
    id: 'scan',
    number: 1,
    title: 'Scan da pasta bin',
    description:
      'Aponta para a pasta bin do Protheus. O PACA varre recursivamente todos os .ini (CP1252), enumerando cada seção com SourcePath próprio — cada uma é um ambiente candidato a compila ou produção.',
    severity: 'neutral',
    tags: ['GET /api/services/scan', 'CP1252', 'Case-insensitive'],
  },
  {
    id: 'choose-compila',
    number: 2,
    title: 'Escolhe ambiente de compila',
    description:
      'Da lista de todos os ambientes descobertos (de todos os .ini), você escolhe qual será o compila. Não há adivinhação automática — o operador decide baseado no SourcePath e no papel real.',
    severity: 'ok',
    tags: ['Todos ambientes listados', 'Sem filtro por nome de arquivo'],
  },
  {
    id: 'config-rpo',
    number: 3,
    title: 'Configura RPO (Principal/Secundários)',
    description:
      'Define o serviço de compila, seu .ini e seção. Adiciona appservers de produção (mesmo ou outro .ini) como Principal (histórico versionado) ou Secundários (sobrescritos na promoção, sem histórico próprio).',
    severity: 'ok',
    tags: ['Principal versionado', 'Secundários = espelho ou sobrescrita'],
  },
  {
    id: 'deploy-compila',
    number: 4,
    title: 'Deploy patch no compila',
    description:
      'Upload do .ptm/.upd/.pak/.prw (ou ZIP). Dry-run opcional. Aplica no compila: valida (compile), compila fontes, gera RPO versionado com timestamp. Log detalhado, check de impacto, clone-preview se compila divergente.',
    severity: 'warn',
    tags: ['Dry-run', 'Impact check', 'Clone-preview', 'UPDDISTR opcional'],
  },
  {
    id: 'promote',
    number: 5,
    title: 'Promove para produção',
    description:
      'Reaponta SourcePath dos appservers de produção (Principal + Secundários) para a nova pasta RPO versionada. Secundários com SourcePath igual ao Principal não copiam nada — já estão atualizados.',
    severity: 'ok',
    tags: [
      'Repoint SourcePath',
      'Sem cópia se já igual',
      'Atômico por appserver',
    ],
  },
  {
    id: 'restart',
    number: 6,
    title: 'Reinicia appservers (BuildKillUsers)',
    description:
      'Restart controlado: BuildKillUsers opcional (derruba conexões ativas). Reinício em sequência: License → DBAccess → AppServers. Aguarda estado RUNNING (45s) ou STOPPED (stop). Bulk restart disponível.',
    severity: 'critical',
    tags: [
      'BuildKillUsers opcional',
      'Sequência: License→DBAccess→Apps',
      'Polling de estado RUNNING',
    ],
  },
  {
    id: 'upddistr',
    number: 7,
    title: 'UPDDISTR encadeado (se dicionário)',
    description:
      'Se o deploy incluiu dicionário (sx*.txt/*.unq), o UPDDISTR roda automaticamente após o restart: prepara systemload do principal, configura job.ini, executa com empresas e job service definidos. Tudo na mesma transação.',
    severity: 'warn',
    tags: [
      'Encadeado ao deploy',
      'Systemload do principal',
      'Empresas + Job Service',
    ],
  },
  {
    id: 'audit',
    number: 8,
    title: 'Auditoria automática completa',
    description:
      'Cada passo gera registro: ator, ação, alvo, resultado (success/failure), detalhes (estado do serviço, stamp, log, hashes). Exportável em CSV. Histórico de RPO versionado por ambiente com rollback 1-clique.',
    severity: 'neutral',
    tags: ['CSV export 5k linhas', 'Rollback 1-clique', 'Histórico versionado'],
  },
] as const;
