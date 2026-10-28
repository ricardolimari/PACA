// PACA Landing — Features Data
// Fonte única de verdade para o grid de funcionalidades

export interface Feature {
  id: string;
  title: string;
  severity: 'neutral' | 'ok' | 'warn' | 'critical';
  icon: string; // SVG path or identifier
  description: string;
  items: string[];
}

export const features: Feature[] = [
  {
    id: 'discovery',
    title: 'Descoberta & Serviços',
    severity: 'neutral',
    icon: 'search',
    description:
      'Varredura recursiva de .ini (CP1252 nativo), enumera todos os ambientes com SourcePath próprio. Controle de serviços via sc.exe com bulk start/stop/restart.',
    items: [
      'Scan recursivo de .ini (case-insensitive)',
      'Start/Stop/Restart individual e em massa',
      'DBAccess, License Server, TSS descobertos',
      'Parser CP1252 via iconv-lite (não UTF-8)',
      'Nomes alternativos SERVICE_NAME em qualquer seção',
    ],
  },
  {
    id: 'rpo',
    title: 'RPO Deploy (Compila → Produção)',
    severity: 'ok',
    icon: 'rocket',
    description:
      'Fluxo completo: valida no compila, promove para produção repointando SourcePath. Principal/Secundários, dry-run, impact analysis, clone-preview, UPDDISTR encadeado, desfragmentação, histórico versionado com rollback.',
    items: [
      'Compila → Produção com repoint de SourcePath',
      'RPO Principal (histórico versionado) + Secundários',
      'Dry-run, Impact, Clone-preview antes de aplicar',
      'UPDDISTR encadeado (dicionário na mesma execução)',
      'Defragmentação RPO, Rollback por versão (timestamp)',
    ],
  },
  {
    id: 'patch',
    title: 'Patch & Binários',
    severity: 'warn',
    icon: 'package',
    description:
      'Aplica .ptm/.upd/.pak/.prw no compila. Atualiza binários AppServer/DBAccess/LIB via ZIP com backup protegido (ini, certs nunca tocados). Restore seletivo por arquivo.',
    items: [
      'Patch fontes (.ptm, .upd, .pak, .prw)',
      'Binários AppServer/DBAccess/LIB via ZIP',
      'Backup automático antes de qualquer escrita',
      'Proteção: appserver.ini, dbaccess.ini, *.pem, *.crt',
      'Restore seletivo (arquivo a arquivo)',
    ],
  },
  {
    id: 'dbclone',
    title: 'Clone de Banco (SQL / PG / Oracle)',
    severity: 'critical',
    icon: 'database',
    description:
      'SQL Server: BACKUP + RESTORE com MOVE. PostgreSQL: pg_dump -Fc + pg_restore (DROP/CREATE). Oracle: Data Pump expdp/impdp com remap_schema. Staging com retenção configurável, polling de progresso.',
    items: [
      'SQL Server: BACKUP/RESTORE com MOVE',
      'PostgreSQL: pg_dump -Fc + pg_restore',
      'Oracle: Data Pump (expdp/impdp remap_schema)',
      'Staging dir com retenção (dias configuráveis)',
      'Polling de log/status/last-result unificado',
    ],
  },
  {
    id: 'dictionary',
    title: 'Dicionário / UPDDISTR',
    severity: 'neutral',
    icon: 'book',
    description:
      'Upload de pacote acumulado (ZIP ou arquivos soltos), prepare target (systemload do principal), job.ini auto-configurado, run assíncrono com polling. Empresas e job service selecionáveis.',
    items: [
      'Upload multipart (ZIP ou sx*.txt/*.unq soltos)',
      'Prepare target: resolve systemload do principal',
      'Job.ini auto-configurado (Config exclusiva)',
      'Run assíncrono: empresas + job service + timeout',
      'Polling: status, log, last-result',
    ],
  },
  {
    id: 'ini-editor',
    title: 'Editor de INI (CP1252)',
    severity: 'ok',
    icon: 'file-text',
    description:
      'Leitura/escrita nativa CP1252. Backup versionado automático a cada escrita. Diff visual, guided keys (seções conhecidas), temas de cor por seção, restauração a quente (sem reiniciar serviço).',
    items: [
      'Leitura/escrita CP1252 (iconv-lite)',
      'Backup versionado automático (.bak.timestamp)',
      'Diff visual entre versões',
      'Guided keys: seções conhecidas do Protheus',
      'Restauração a quente (sem restart)',
    ],
  },
  {
    id: 'schedules',
    title: 'Agendamento Operacional',
    severity: 'neutral',
    icon: 'calendar',
    description:
      'Agende start/stop/restart/patch/rpoDeploy/binary/dictionaryRun com payloads ricos (patchPaths, dictPaths, restartScope, upddistr encadeado). Daemon residente executa a cada 30s. Auditoria automática.',
    items: [
      'Ações: start, stop, restart, patch, rpoDeploy, binary, dictionaryRun',
      'Payloads tipados por ação (patchPaths, dictPaths, restartScope, upddistr)',
      'Daemon residente: poll a cada 30s',
      'Auditoria automática de cada execução',
      'Lista, cria, remove via API REST',
    ],
  },
  {
    id: 'audit-diag',
    title: 'Auditoria & Diagnóstico',
    severity: 'warn',
    icon: 'shield',
    description:
      'Log filtrado (ação, ator, resultado, datas, busca), export CSV (5k linhas). Checkup performance (10 verificações TOTVS), system/tsk cleanup, power plan Alto Desempenho, disable indexing, DB stats/reindex/vacuum/analyze, INI perf findings + fix.',
    items: [
      'Auditoria: filtros, paginação, export CSV',
      'Checkup performance: 10 verificações (artigo TOTVS)',
      'System cleanup (temp) + TSK cleanup (mpupd.tsk)',
      'Power plan Alto Desempenho, Disable indexing',
      'DB: sp_updatestats, REBUILD, dbms_stats, VACUUM ANALYZE',
      'INI perf findings + fix guiado',
    ],
  },
  {
    id: 'compare',
    title: 'Comparador de Fontes (SHA-256)',
    severity: 'neutral',
    icon: 'git-compare',
    description:
      'Compara upload de fontes (.prw/.tlpp/.prx/.ch) contra appliedSources do último manifest do ambiente. Classifica: novos, modificados, inalterados. Sem introspecção do .rpo (formato proprietário).',
    items: [
      'Hash SHA-256 de cada arquivo fonte',
      'Baseline: último manifest aplicado no ambiente',
      'Classificação: New / Modified / Unchanged',
      'Upload multipart até 50 arquivos',
      'Sem leitura de binário .rpo proprietário',
    ],
  },
] as const;
