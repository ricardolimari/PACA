// PACA Landing — Problems/Solutions Data

export interface Problem {
  id: string;
  problem: string;
  solution: string;
  icon: string;
}

export const problems: Problem[] = [
  {
    id: 'ini-encoding',
    problem: 'INI em CP1252 quebrado ao editar',
    solution:
      'Parser nativo CP1252 via iconv-lite — leitura e escrita preservam encoding original, case-insensitive para seção/chave.',
    icon: 'file-text',
  },
  {
    id: 'prod-patch',
    problem: 'Patch direto em produção (risco)',
    solution:
      'Valida obrigatoriamente no compila primeiro. Promove para produção só após sucesso — repoint de SourcePath, rollback versionado.',
    icon: 'alert-triangle',
  },
  {
    id: 'manual-clone',
    problem: 'Clone de banco manual e propenso a erro',
    solution:
      'SQL Server, PostgreSQL, Oracle com um clique. Staging com retenção, polling de progresso, log detalhado, last-result persistido.',
    icon: 'database',
  },
  {
    id: 'no-audit',
    problem: 'Sem rastro do que foi feito/quando/por quem',
    solution:
      'Auditoria automática em toda ação mutante: ator, ação, alvo, resultado, detalhes. Filtros, paginação, export CSV (5k linhas).',
    icon: 'shield',
  },
  {
    id: 'no-schedule',
    problem: 'Deploys manuais em horário comercial',
    solution:
      'Agendamento nativo: rpoDeploy, patch, binary, dictionaryRun, start/stop/restart. Daemon residente executa no horário — mesma validação do manual.',
    icon: 'calendar',
  },
] as const;
