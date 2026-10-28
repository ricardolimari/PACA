// PACA Landing — Stack/Architecture Data

export interface StackItem {
  id: string;
  title: string;
  description: string;
  icon: string;
  category: 'runtime' | 'infra' | 'data' | 'auth';
}

export const stackItems: StackItem[] = [
  {
    id: 'nestjs',
    title: 'NestJS 11',
    description:
      'Framework Node.js com DI, guards, interceptors, modules. TypeScript strict. Controllers REST organizados por domínio (environments, rpo, patch, schedules, audit, dbclone, etc).',
    icon: 'nestjs',
    category: 'runtime',
  },
  {
    id: 'typescript',
    title: 'TypeScript 5.7',
    description:
      'Strict mode, tipos compartilhados entre backend e frontend (Dtos, configs). Compilação via nest build → dist/.',
    icon: 'typescript',
    category: 'runtime',
  },
  {
    id: 'sqlite',
    title: 'SQLite (better-sqlite3)',
    description:
      'Banco embarcado, WAL mode, migrações automáticas no startup. Tabelas: audit_log, schedules, settings, rpo_manifests, rpo_history, binaries_backups. Arquivo único: paca.db em %PROGRAMDATA%\\PACA.',
    icon: 'database',
    category: 'data',
  },
  {
    id: 'nssm',
    title: 'NSSM (Non-Sucking Service Manager)',
    description:
      'Gerencia o processo Node.js como serviço Windows (LocalSystem). Auto-restart em crash, logs rotacionados, dependências de serviço (Tcpip, Afd). Não substitui por executável customizado — NSSM é estável e auditável.',
    icon: 'server',
    category: 'infra',
  },
  {
    id: 'sc-exe',
    title: 'sc.exe / PowerShell',
    description:
      'Controle de serviços Windows nativo: start, stop, restart, query. Estados numéricos (1056/1062 = já rodando/parado = sucesso; 1060 = não encontrado). Timeout: start/restart 45s, stop 45s, restart 90s.',
    icon: 'terminal',
    category: 'infra',
  },
  {
    id: 'cp1252',
    title: 'CP1252 (iconv-lite)',
    description:
      'Arquivos .ini do Protheus são CP1252, não UTF-8. Leitura/escrita via iconv-lite preserva encoding. Parser case-insensitive para seção/chave. Nunca reescreve como UTF-8.',
    icon: 'file-text',
    category: 'data',
  },
  {
    id: 'jwt-auth',
    title: 'JWT Auth (Viewer/Operator/Admin)',
    description:
      'Três roles: viewer (GET /api/*), operator (POST /api/* mutações), admin (settings sensíveis). Token em cookie HttpOnly + SameSite=Lax. auth.secret em settings (não exposto na API).',
    icon: 'shield',
    category: 'auth',
  },
  {
    id: 'web-ui',
    title: 'Single-Page Vanilla JS (12k+ linhas)',
    description:
      'Painel em src/web/static/index.html: sidebar, páginas como <section class="page">, tablas densas, tema escuro/claro, toast, polling de log/status. check-web-ui.js valida sintaxe, IDs, seções fora do main, funções duplicadas no build.',
    icon: 'monitor',
    category: 'runtime',
  },
] as const;
