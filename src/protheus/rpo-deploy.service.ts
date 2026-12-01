import { Injectable, Logger } from '@nestjs/common';
import { execFile, spawn } from 'node:child_process';
import { createConnection } from 'node:net';
import {
  appendFile,
  copyFile,
  cp,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  existsSync,
  readdirSync,
  statfsSync,
  statSync,
  type Dirent,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import * as iconv from 'iconv-lite';
import { IniFile, type IniDocument } from './ini-file';
import {
  backupIniFile,
  dominantEol,
  withIniLock,
  assertIniWritable,
  writeIniAtomic,
  type IniExpectedKey,
} from './ini-io';
import {
  failureDetails,
  INCLUDES_NOT_CONFIGURED_MSG,
  failureReasonPrefix,
  type MissingInclude,
} from './advpls-output';
import {
  saveIncludeFiles,
  type IncludeUploadFile,
  type IncludeUploadResult,
} from './include-upload';
import { ScService, StuckServiceError, stuckContext } from './sc.service';
import { stuckDecisions } from './stuck-decisions';
import { AuditLogService, SettingsRepository } from '../persistence';
import { type EnvKey } from '../persistence/env-settings';
import { NotifyService } from './notify.service';
import { pacaConfig } from '../config/paca.config';

export interface RpoConfig {
  compilaService: string;
  compilaIni: string;
  compilaServer: string;
  /** Nome do ambiente (seção com SourcePath) dentro do ini do compila. Vazio = legacy (App_Environment / primeira seção). */
  compilaEnvironment?: string;
  prodServices: string[];
  prodInis: string[];
  iniServices: Record<string, string>;
  advplsPath: string;
  advplsArgs: string;
  validateAction: string;
  applyAction: string;
  tdsUser: string;
  tdsPsw: string;
  includesDir: string;
  /** Aplica patch mesmo com fontes/recursos mais antigos que o RPO (applyOldProgram=True). */
  applyOldProgram?: boolean;
  /** Appserver principal entre os de produção (SourcePath com histórico versionado). Seleção única tipo rádio. */
  primaryProdIni?: string;
  /**
   * Múltiplos principais entre os appservers de produção: cada um ganha a
   * própria pasta versionada com histórico/rollback independentes (mesmo
   * SourcePath entre dois principais = mesma pasta nova, sem cópia extra).
   * O primeiro da lista é a referência de conteúdo (hash) das comparações.
   * Vazio = usa `primaryProdIni` (seleção única legada).
   */
  primaryProdInis?: string[];
  /**
   * Pasta base das versões: onde as pastas versionadas (`PREFIXO_AAAA-MM-DD_HHMM`)
   * do Principal nascem. Definida pelo operador, vale no lugar da heurística por
   * nome de pasta quando o SourcePath atual está dentro dela. Vazio = heurística.
   */
  versionsBaseFolder?: string;
}

const ENV_LABEL: Record<EnvKey, string> = {
  prod: 'Produção',
  hml: 'Homologação',
  dev: 'Desenvolvimento',
};

/** Resumo do RPO em uso (visão consolidada). */
export interface RpoSummary {
  rpoEnv: string;
  folder: string;
  files: Array<{ name: string; size: number; mtime: string }>;
  latestMtime: string | null;
  lastDeploy: {
    stamp: string;
    createdAt: string;
    actor: string;
    description: string;
  } | null;
}

/** Plano de uma promoção de RPO entre etiquetas (não altera nada). */
/** O que a promoção copia: só o RPO padrão, só o custom, ou ambos. */
export type RpoPromoteKind = 'standard' | 'custom' | 'both';

/** Arquivo de RPO custom: o nome traz "custom" (ex.: custom.rpo); o resto é o RPO padrão. */
export function isCustomRpoName(name: string): boolean {
  return /custom/i.test(name);
}

/** Um ambiente (seção com SourcePath) de um appserver, candidato a origem/destino da promoção. */
export interface RpoPromoteEnvironment {
  /** `<ini>::<seção>` — identifica o ambiente na API. */
  id: string;
  ini: string;
  name: string;
  folder: string;
  /** Serviço(s) do appserver que serve este ambiente. */
  services: string[];
  /** Outros ambientes do MESMO .ini (mesmo processo): reiniciar um reinicia estes juntos. */
  sharedWith: string[];
}

/** Escolha opcional de ambiente na origem e nos destinos (ids de `RpoPromoteEnvironment`). */
export interface RpoPromoteChoice {
  fromEnv?: string;
  toEnvs?: string[];
}

export interface RpoPromotePlan {
  from: EnvKey;
  to: EnvKey;
  kind: RpoPromoteKind;
  fromRpoEnv: string;
  toRpoEnv: string;
  /** Pasta do RPO de origem (ambiente escolhido, ou o Principal quando nada foi escolhido). */
  sourceFolder: string;
  /** Nome do ambiente de origem escolhido. */
  sourceEnvName?: string;
  /** Ambientes de destino escolhidos (nomes). */
  targetEnvNames?: string[];
  /** Ambientes que dividem processo com os destinos e reiniciam junto (não recebem RPO novo se não escolhidos). */
  alsoRestarted?: string[];
  rpoFiles: Array<{ name: string; size: number; mtime: string }>;
  /** Pastas de RPO do destino (com os serviços que as usam). */
  targets: Array<{ folder: string; services: string[]; inis: string[] }>;
}

export interface RpoPromoteResult {
  ok: boolean;
  error?: string;
  plan?: RpoPromotePlan;
  restarted?: string[];
  log?: string[];
}

export interface RpoCheckItem {
  level: 'ok' | 'warn' | 'block';
  message: string;
}

export interface RpoCheck {
  ok: boolean;
  configured: boolean;
  items: RpoCheckItem[];
}

export interface RpoImpactIni {
  ini: string;
  port?: number;
  connections: number | null;
  environments: string[];
}

export interface RpoImpact {
  buildKillUsers: boolean;
  totalConnections: number | null;
  inis: RpoImpactIni[];
}

export interface RpoSectionRef {
  name: string;
  folder: string;
  /** Basenames dos arquivos de RPO efetivos (RpoCustom + SourcePath-arquivo). Vazio = fallback para pasta inteira. */
  rpoFiles: string[];
}

export interface RpoIniRewrite {
  ini: string;
  serviceName: string;
  sections: Array<{ name: string; oldFolder: string; newFolder: string }>;
}

/**
 * Fonte aplicada num deploy, identificada por hash SHA-256 do conteúdo
 * (sem introspecção do binário .rpo, formato proprietário). Para patch
 * pronto (.ptm/.upd/.pak) há uma única entrada com o nome do próprio patch.
 */
export interface RpoAppliedSource {
  name: string;
  sha256: string;
  size: number;
}

export interface RpoManifest {
  environmentId: string;
  stamp: string;
  createdAt: string;
  actor: string;
  patchPath: string;
  compilaService: string;
  compilaServer: string;
  validateExit: number;
  applyExit: number;
  productionHash: string;
  compilaHashAfter: string;
  rpoFolder: string;
  distinctPaths: Array<{ folder: string; hash: string }>;
  newFolders: Array<{ oldFolder: string; newFolder: string }>;
  inis: RpoIniRewrite[];
  buildKillUsers: boolean;
  connectionsKilled: number | null;
  restartPending: boolean;
  restartedAt?: string;
  /**
   * Espelho de `RpoDeployOptions.restartRequested` (ver acima). Opcional
   * para compatibilidade com manifests antigos/agendados.
   */
  restartRequested?: boolean;
  /**
   * Escopo efetivo do reinício deste deploy (`hot` = sem reinício).
   * Ausente nos manifests antigos.
   */
  restartScope?: 'all' | 'separates' | 'hot';
  /**
   * Descrição livre informada pelo operador ao aplicar (obrigatória na UI).
   * Opcional para compatibilidade: manifests antigos não têm o campo e o
   * histórico os exibe sem descrição.
   */
  description?: string;
  /** Principal no momento do deploy (para rollback diferenciar cenários). */
  primaryProdIni?: string;
  /** Múltiplos principais no momento do deploy (fallback: [primaryProdIni]). */
  primaryProdInis?: string[];
  /** Secundários com SourcePath diferente do principal que foram sobrescritos diretamente (sem pasta versionada). */
  secondaryOverwrites?: Array<{ ini: string; folder: string }>;
  /**
   * Fontes aplicados neste deploy ({name, sha256, size}). Opcional para
   * compatibilidade: manifests antigos não têm o campo e o comparador os
   * trata como "sem base anterior". Rollback/history ignoram o campo.
   */
  appliedSources?: RpoAppliedSource[];
}

export interface RpoDeployOptions {
  restart?: boolean;
  tdsUser?: string;
  tdsPsw?: string;
  saveCredentials?: boolean;
  /**
   * true = atualizar o compila mesmo com o RPO divergente (agendado/confirmado).
   * false/undefined = se o RPO do compila estiver diferente do principal, o
   * deploy NÃO toca em nada e devolve requireConfirmation para a UI perguntar.
   */
  confirmCloneCompila?: boolean;
  /**
   * true = sobrepor RPOs de produção divergentes entre os caminhos
   * (confirmado na UI). Sem isso, divergência real entre os caminhos de
   * produção aborta o deploy (agendado ou chamada direta sem confirmação).
   */
  confirmDivergentOverwrite?: boolean;
  /**
   * Opção POR DEPLOY "aplicar fontes/recursos mais antigos que o RPO"
   * (`applyOldProgram=True` no patchApply). Quando informada, vale no lugar da
   * configuração salva — assim o operador, que não grava configuração, também
   * consegue usá-la. Ausente = usa a configuração salva (API antiga/agendados
   * criados antes desta opção).
   */
  applyOldProgram?: boolean;
  /**
   * Arquivos de dicionário de dados (sx*.txt/*.unq) detectados no upload do
   * pacote acumulado: copiados para o systemload do appserver principal de
   * produção logo após o patch aplicado no compila, antes da promoção. Falha
   * na cópia NÃO aborta o deploy do patch (fica no dictCopyError do result).
   */
  dictPaths?: string[];
  /**
   * Remoção de fontes do RPO (VS Code: "Excluir arquivo/recurso do RPO"): em
   * vez de aplicar patch/fonte, o compila executa `deleteProg` com estes
   * nomes e o resultado segue o fluxo normal (clone do compila, pasta nova
   * versionada, reapontamento, histórico e rollback). Só o admin chega aqui
   * (rota `/api/rpo/remove`).
   */
  removeSources?: string[];
  /**
   * Desfragmentar o RPO (ação `defragRPO` do TDS-CLI) no fluxo versionado:
   * o compila desfragmenta o RPO dele e o resultado é promovido como num
   * deploy (pasta nova, histórico, rollback, reinício).
   */
  defragRpo?: boolean;
  /**
   * Descrição livre do deploy (obrigatória via UI/API). Gravada no manifest
   * e exibida no histórico de deploys.
   */
  description?: string;
  /**
   * Valor da caixinha "Reiniciar todos os appservers" no deploy imediato.
   * Quando `restart` é true mas `restartRequested` é false, o reinício foi
   * forçado pela confirmação de RPOs separados (cenário 2). Ausente nos
   * fluxos antigos/agendados — nesses, o histórico usa o `restart` puro.
   */
  restartRequested?: boolean;
  /**
   * Escopo do reinício pós-promoção. `'all'` (padrão) reinicia principal +
   * separados; `'separates'` reinicia SÓ os RPOs separados — o principal
   * (serviço dos usuários) segue a quente e fica com `restartPending: true`.
   * Enviado pela UI quando a caixinha de restart está desmarcada e o SIM dos
   * separados é confirmado (imediato e agendado).
   */
  restartScope?: 'all' | 'separates';
}

export interface RpoDeployResult {
  ok: boolean;
  error?: string;
  rolledBack?: boolean;
  log?: string;
  folder?: string;
  stamp?: string;
  check?: RpoCheck;
  restartPending?: boolean;
  /** Motivo pelo qual o dicionário (systemload) NÃO foi copiado, quando o patch foi aplicado mesmo assim. */
  dictCopyError?: string;
  /** Includes que o compilador não achou (falha por include ausente); a UI mostra o arquivo e a pasta de Includes do servidor. */
  missingIncludes?: MissingInclude[];
  /** Pasta de Includes configurada (vazia = não configurada) — acompanha `missingIncludes`. */
  includesDir?: string;
  /** UI deve perguntar ao usuário antes de reprocessar (ex.: atualizar compila). */
  requireConfirmation?:
    | {
        type: 'cloneCompila';
        productionHash: string;
        compilaHash: string;
      }
    | {
        type: 'divergentRpo';
        /** Pastas (SourcePath) que serão sobrescritas para ficarem iguais. */
        folders: string[];
        /** Detalhe por arquivo da divergência (texto técnico, para "Detalhes técnicos"). */
        detail: string;
        /** Principal(is) = referência; não são sobrescritos. */
        principals?: RpoDivergenceFolder[];
        /** Só o que será sobrescrito, com os arquivos que diferem. */
        targets?: RpoDivergenceTarget[];
      };
}

/** Destino dos arquivos de dicionário: systemload do appserver principal. */
export interface RpoDictTarget {
  systemLoadPath: string;
  primaryIniPath: string;
  divergent: Array<{ iniPath: string; rootPath: string }>;
}

/** Resultado da cópia de dicionário para o systemload do principal. */
export interface RpoDictCopyResult {
  ok: boolean;
  copied: string[];
  backedUp: string[];
  systemLoadPath: string;
  error?: string;
}

/** Resultado por fonte de uma compilação (ação `compile` do TDS-CLI). */
export interface CompileFileResult {
  /** Nome do arquivo (basename) informado. */
  name: string;
  /** Caminho completo informado. */
  path: string;
  ok: boolean;
  /** Até 3 linhas do log que mencionam o arquivo (melhor esforço). */
  excerpt: string;
}

export interface CompileResult {
  ok: boolean;
  error?: string;
  environmentId?: string;
  stamp?: string;
  /** Ação TDS-CLI efetiva (`compile` ou `recompile`, via configuração). */
  action?: string;
  files?: CompileFileResult[];
  log?: string;
}

export interface RpoRestartResult {
  ok: boolean;
  error?: string;
  log?: string;
  stamp?: string;
}

export interface RpoRollbackResult {
  ok: boolean;
  error?: string;
  manifest?: RpoManifest;
  log?: string;
}

export interface DefragResult {
  ok: boolean;
  error?: string;
  environmentId?: string;
  stamp?: string;
  /** Ação TDS-CLI efetiva (sempre `defragRPO`). */
  action?: string;
  log?: string;
}

/** Operação que ocupa o lock global do RPO (exposta em deploy/status). */
export type RpoOperationKind =
  'deploy' | 'compile' | 'rollback' | 'restart' | 'defrag';

export interface RpoDiscoveredFolder {
  folder: string;
  hash: string;
  inis: string[];
  /** Arquivos efetivos usados no hash (vazio = fallback pasta inteira). */
  files: string[];
  /** true quando o hash cobriu a pasta inteira (sem RpoCustom legível ou arquivos ausentes). */
  fallback: boolean;
}

/**
 * Ambiente com RPO SEPARADO (cenário 2): seção cujo SourcePath (normalizado)
 * é distinto de todas as pastas do Principal. Usado pela confirmação
 * bloqueante de atualização de RPO (aplicar-agora, agendar, rollback).
 */
export interface RpoSeparateEnvironment {
  /** Nome da seção de ambiente no .ini (ex.: P12_PROD_EXCLUSIVO). */
  environment: string;
  /** Caminho do .ini que declara o ambiente. */
  ini: string;
  /** Pasta SourcePath (RPO separado) do ambiente. */
  folder: string;
  /** Serviço Windows mapeado para o .ini (pode ser vazio). */
  service: string;
}

/** Appserver(s) de uma pasta de RPO, em nome de serviço (o que o operador reconhece). */
export interface RpoDivergenceFolder {
  folder: string;
  services: string[];
}

/** Destino que será sobrescrito com o RPO do principal, com o que difere. */
export interface RpoDivergenceTarget extends RpoDivergenceFolder {
  differing: Array<{ file: string; state: 'diferente' | 'ausente' }>;
}

/**
 * Divergência de RPOs de produção para o modal de confirmação: quem é a
 * referência (principal) e SÓ os destinos que realmente mudam.
 */
export interface RpoDivergence {
  principals: RpoDivergenceFolder[];
  targets: RpoDivergenceTarget[];
}

export interface RpoDiscovery {
  ok: boolean;
  configured: boolean;
  distinct: RpoDiscoveredFolder[];
  divergent: boolean;
  items: RpoCheckItem[];
  /** Presente quando `divergent`: dado estruturado para a confirmação de sobrescrita. */
  divergence?: RpoDivergence;
}

export type AdvplsRunner = (
  command: string,
  args: string[],
  onOutput?: (chunk: string) => void,
) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

const DEFAULT_ADVPLS_ARGS = 'cli {script}';
const SCRIPT_EXT = '.ini';
const MANIFEST_DIR = 'rpo';
/** Caminho comparável (barras iguais, sem barra final, minúsculas) — Windows não diferencia caixa. */
function normalizeForCompare(p: string): string {
  return p.replace(/\/+/g, '\\').replace(/\\+$/, '').toLowerCase();
}

const DEPLOY_LOG_DIR = 'rpo-logs';
const COMPILE_LOG_DIR = 'compile-logs';
const DEFRAG_LOG_DIR = 'defrag-logs';
const ADVPLS_TIMEOUT_MS = 10 * 60 * 1000;

/** Converte código de saída possivelmente lido como DWORD sem sinal para valor com sinal. */
function toSignedExitCode(code: number): number {
  return code > 0x7fffffff ? code - 0x100000000 : code;
}

function formatExitCode(code: number): string {
  return String(toSignedExitCode(code));
}

function isTimeoutOutput(output: string): boolean {
  return /tempo limite/i.test(output);
}

const FRIENDLY_CONNECTION_MSG =
  'Não foi possível conectar ao AppServer de compilação — verifique se o serviço está em execução.';

function isConnectionFailureOutput(output: string): boolean {
  const lower = output.toLowerCase();
  return (
    lower.includes('could not connect') ||
    lower.includes('unable to connect') ||
    lower.includes('server returned a non numeric') ||
    lower.includes('non numeric value')
  );
}

function isInvalidCredentialsOutput(output: string): boolean {
  return /invalid user and\/or password|could not authenticate|password.{0,20}expired|expired.{0,20}password/i.test(
    output,
  );
}

function isAllConnectionAttemptsFailed(output: string): boolean {
  return (
    output.includes('Trying to connect to server using the build') &&
    (output.includes('Unable to connect') ||
      output.includes('Could not connect to the server'))
  );
}

function parseDetectedBuild(
  output: string,
): { build: string; secure: string } | null {
  const m =
    /Appserver detected with build version:\s*([0-9A-Za-z._-]+)\s+(with|without)\s+secure connection/i.exec(
      output,
    );
  if (!m) return null;
  const build = m[1].trim();
  const secure = m[2].toLowerCase() === 'with' ? '1' : '0';
  return { build, secure };
}

/** Remove aspas externas ("..." ou '...') de um valor de INI. */
function stripOuterQuotes(value: string): string {
  const v = value.trim();
  if (
    (v.startsWith('"') && v.endsWith('"') && v.length >= 2) ||
    (v.startsWith("'") && v.endsWith("'") && v.length >= 2)
  ) {
    return v.slice(1, -1).trim();
  }
  return v;
}

/** Basename tolerante a separador Windows/posix (o .ini pode misturar). */
function basenameOfRpoPath(value: string): string {
  const parts = value.split(/[\\/]/);
  return parts[parts.length - 1]?.trim() ?? value.trim();
}

/** Dirname tolerante a separador Windows/posix. */
function dirnameOfRpoPath(value: string): string {
  const idx = Math.max(value.lastIndexOf('\\'), value.lastIndexOf('/'));
  if (idx <= 0) return value;
  const dir = value.slice(0, idx).trim();
  return dir || value;
}

/**
 * Divide SourcePath + RpoCustom nos arquivos de RPO efetivos.
 * - SourcePath apontando para arquivo (.rpo) vira pasta + arquivo.
 * - RpoCustom (caminho ou nome) contribui com seu basename.
 * Comparação case-insensitive na dedup; preserva o nome original.
 */
function splitSourceAndRpoFiles(
  sourceValue: string,
  customValue: string,
): { folder: string; rpoFiles: string[] } {
  const files: string[] = [];
  const seen = new Set<string>();
  const push = (name: string) => {
    const base = basenameOfRpoPath(name).trim();
    if (!base) return;
    const lower = base.toLowerCase();
    if (seen.has(lower)) return;
    seen.add(lower);
    files.push(base);
  };
  const sourceBase = basenameOfRpoPath(sourceValue);
  if (sourceBase.toLowerCase().endsWith('.rpo')) {
    const folder = dirnameOfRpoPath(sourceValue);
    push(sourceBase);
    if (customValue) push(customValue);
    return { folder, rpoFiles: files };
  }
  if (customValue) push(customValue);
  return { folder: sourceValue, rpoFiles: files };
}

/** Nome de fonte/recurso removível do RPO: sem caminho, vírgula ou espaço (vai em `program=a,b`). */
export const REMOVABLE_SOURCE_NAME_RE = /^[A-Za-z0-9_.-]{1,128}$/;

@Injectable()
export class RpoDeployService {
  private readonly logger = new Logger(RpoDeployService.name);
  runner: AdvplsRunner = defaultAdvplsRunner;
  // Ambientes com deploy/rollback em andamento neste processo — evita que um
  // segundo deploy (ex.: agendamento do resident-service coincidindo com um
  // clique manual) reaproveite o mesmo stamp (granularidade de minuto) e
  // mescle/sobrescreva a pasta e o manifest de um deploy já em curso.
  private readonly busyEnvironments = new Set<string>();
  // Último resultado de deploy por ambiente (sucesso ou falha) — usado para
  // expor via /api/rpo/deploy/last-result mesmo quando o deploy roda em
  // background (fire-and-forget). Garante que nenhum motivo de falha fique
  // invisível para quem só usa o navegador (sem console).
  private readonly lastDeployResult = new Map<
    string,
    {
      result: RpoDeployResult;
      at: string;
      stamp: string | null;
      actor: string | null;
    }
  >();
  // Último resultado de compilação de fontes por ambiente — mesmo padrão
  // fire-and-forget do deploy (GET /api/compile/last-result).
  private readonly lastCompileResult = new Map<
    string,
    { result: CompileResult; at: string; stamp: string | null }
  >();
  // Último resultado de desfragmentação de RPO por ambiente — mesmo padrão
  // fire-and-forget (GET /api/compile/defrag-last-result).
  private readonly lastDefragResult = new Map<
    string,
    { result: DefragResult; at: string; stamp: string | null }
  >();
  // Tipo da operação que ocupa o lock (o busy é global, mas o rótulo permite
  // a UI dizer "Rollback…" em vez de "Deploy…" na retomada).
  // Último resultado de rollback / restart por ambiente — alimenta
  // GET /api/rpo/rollback/last-result e /restart/last-result para retomada.
  private readonly busyKind = new Map<string, RpoOperationKind>();
  private readonly busySince = new Map<string, string>();
  // Quem iniciou a operação que ocupa o lock (usuário logado; 'agendador' etc.).
  // O painel só reanexa/mostra avisos da operação para o próprio dono.
  private readonly busyActor = new Map<string, string>();
  private readonly lastRollbackResult = new Map<
    string,
    {
      result: RpoRollbackResult;
      at: string;
      stamp: string | null;
      actor: string | null;
    }
  >();
  private readonly lastRestartResult = new Map<
    string,
    {
      result: RpoRestartResult;
      at: string;
      stamp: string | null;
      actor: string | null;
    }
  >();

  // Diretório base para uploads temporários
  private get uploadsBaseDir(): string {
    return join(pacaConfig.workDir, 'uploads');
  }

  // Limpeza de arquivos temporários de upload
  private cleanupUploadDirs(patchPaths: string[]): void {
    const uploadsBase = this.uploadsBaseDir;
    const dirs = new Set<string>();
    for (const p of patchPaths) {
      const dir = dirname(p);
      if (dir.startsWith(uploadsBase)) {
        dirs.add(dir);
      }
    }
    for (const d of dirs) {
      try {
        rm(d, { recursive: true, force: true }).catch(() => undefined);
        this.logger.log(`Diretório temporário de upload removido: ${d}`);
      } catch {
        // Ignora erros de limpeza
      }
    }
  }

  // Defesa de path de upload: só aceita arquivos dentro de <dataDir>\uploads
  // (mesma proteção de diretório usada pela limpeza de upload).
  private isUnderUploadsBase(path: string): boolean {
    const base = this.uploadsBaseDir.replace(/\\+$/, '').toLowerCase() + '\\';
    const normalized = path
      .replace(/\/+/g, '\\')
      .replace(/\\+$/, '')
      .toLowerCase();
    return normalized.startsWith(base);
  }

  // advpls (TDS-CLI) embarcado na instalação (app\bin\advpls\advpls.exe).
  private get embeddedAdvplsPath(): string {
    return join(__dirname, '..', '..', 'bin', 'advpls', 'advpls.exe');
  }

  // Caminho efetivo do advpls: SEMPRE o embarcado na instalação (o painel
  // não oferece mais caminho customizado). Mantém o salvo como fallback só
  // quando o embarcado não existir (ex.: ambiente de desenvolvimento).
  resolveAdvplsPath(cfg: RpoConfig): string {
    const embedded = this.embeddedAdvplsPath;
    if (existsSync(embedded)) {
      return embedded;
    }
    return cfg.advplsPath;
  }

  constructor(
    private readonly sc: ScService,
    private readonly audit: AuditLogService,
    private readonly settings: SettingsRepository,
    private readonly notify: NotifyService,
  ) {}

  private acquireLock(
    environmentId: string,
    kind: RpoOperationKind = 'deploy',
    actor?: string,
  ): boolean {
    if (this.busyEnvironments.size > 0) {
      return false;
    }
    this.busyEnvironments.add(environmentId);
    this.busyKind.set(environmentId, kind);
    if (actor) this.busyActor.set(environmentId, actor);
    this.busySince.set(environmentId, new Date().toISOString());
    return true;
  }

  private releaseLock(environmentId: string): void {
    this.busyEnvironments.delete(environmentId);
    this.busyKind.delete(environmentId);
    this.busySince.delete(environmentId);
    this.busyActor.delete(environmentId);
  }

  /** ISO de quando cada operação em andamento começou (por ambiente). */
  getBusySince(): Record<string, string> {
    return Object.fromEntries(this.busySince);
  }

  /**
   * Serviço que o Windows não consegue parar (fica em "Parando…") durante deploy/rollback/reinício/desfragmentação:
   * agendamento já traz o contexto de auto-kill (resident.service); quando é um usuário quem iniciou, a decisão de
   * matar o processo é dele — fica pendente em stuckDecisions e o painel mostra o alerta (pendingStuck no status).
   */
  private withStuckPolicy<T>(
    environmentId: string,
    actor: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    if (stuckContext.getStore()) return fn();
    return stuckContext.run(
      {
        onStuck: (info) => stuckDecisions.ask(environmentId, info),
        onForcedKill: (info) => {
          this.audit.record({
            actor,
            action: 'Encerramento forçado de serviço',
            target: info.service,
            result: 'success',
            detail: {
              pid: info.pid,
              waitedMs: info.waitedMs,
              origin: 'usuário',
              environmentId,
              reason: 'O Windows não conseguiu parar o serviço em 60 s.',
            },
          });
        },
      },
      fn,
    );
  }

  isBusy(environmentId?: string): boolean {
    if (environmentId) {
      return (
        this.busyEnvironments.has(environmentId) ||
        this.busyEnvironments.size > 0
      );
    }
    return this.busyEnvironments.size > 0;
  }

  isAnyBusy(): boolean {
    return this.busyEnvironments.size > 0;
  }

  getBusyEnvironments(): string[] {
    return [...this.busyEnvironments];
  }

  getDeployStatus(environmentId: string): {
    busy: boolean;
    anyBusy: boolean;
    busyEnvironments: string[];
    busyKinds: Record<string, RpoOperationKind>;
    busyActors: Record<string, string>;
  } {
    return {
      busy: this.busyEnvironments.has(environmentId),
      anyBusy: this.busyEnvironments.size > 0,
      busyEnvironments: [...this.busyEnvironments],
      busyKinds: this.getBusyKinds(),
      busyActors: this.getBusyActors(),
    };
  }

  /** Dono (quem iniciou) de cada operação em andamento, por ambiente. */
  getBusyActors(): Record<string, string> {
    return Object.fromEntries(this.busyActor);
  }

  getBusyKinds(): Record<string, RpoOperationKind> {
    return Object.fromEntries(this.busyKind);
  }

  getLastDeployResult(environmentId: string): {
    result: RpoDeployResult;
    at: string;
    stamp: string | null;
    actor: string | null;
  } | null {
    return this.lastDeployResult.get(environmentId) ?? null;
  }

  getLastRollbackResult(environmentId: string): {
    result: RpoRollbackResult;
    at: string;
    stamp: string | null;
    actor: string | null;
  } | null {
    return this.lastRollbackResult.get(environmentId) ?? null;
  }

  getLastRestartResult(environmentId: string): {
    result: RpoRestartResult;
    at: string;
    stamp: string | null;
    actor: string | null;
  } | null {
    return this.lastRestartResult.get(environmentId) ?? null;
  }

  // Grava as linhas de rollback/restart no diretório de logs do ambiente
  // (GET /log lê o mais recente — a retomada enxerga a operação em curso).
  // Usa stamp operacional próprio, nunca o stamp do histórico revertido,
  // para não anexar ao .log da versão antiga.
  private async appendOpLogLines(
    environmentId: string,
    opStamp: string,
    text: string,
  ): Promise<void> {
    const content = String(text ?? '');
    if (!content.trim()) {
      return;
    }
    for (const line of content.split('\n')) {
      await this.appendDeployLog(environmentId, opStamp, line);
    }
  }

  private async recordRollbackResult(
    environmentId: string,
    opStamp: string,
    result: RpoRollbackResult,
  ): Promise<void> {
    await this.appendOpLogLines(
      environmentId,
      opStamp,
      result.log ?? result.error ?? '',
    );
    this.lastRollbackResult.set(environmentId, {
      result,
      at: new Date().toISOString(),
      stamp: opStamp,
      actor: this.busyActor.get(environmentId) ?? null,
    });
  }

  private async recordRestartResult(
    environmentId: string,
    opStamp: string,
    result: RpoRestartResult,
  ): Promise<void> {
    await this.appendOpLogLines(
      environmentId,
      opStamp,
      result.log ?? result.error ?? '',
    );
    this.lastRestartResult.set(environmentId, {
      result,
      at: new Date().toISOString(),
      stamp: opStamp,
      actor: this.busyActor.get(environmentId) ?? null,
    });
  }

  async getClonePreview(environmentId: string): Promise<
    | {
        needsConfirmation: boolean;
        productionHash: string;
        compilaHash: string;
        compilaFolder: string;
        prodFolder: string;
      }
    | { needsConfirmation: false }
  > {
    const cfg = this.getConfig(environmentId);
    if (!cfg) {
      return { needsConfirmation: false };
    }
    try {
      const compila = await this.resolveCompila(cfg);
      const prod = await this.resolveProd(cfg);
      const prodPrimary = prod[0]?.sections[0];
      if (!prodPrimary) return { needsConfirmation: false };
      const productionHash = (
        await this.hashEffectiveRpo(
          prodPrimary.folder,
          prodPrimary.rpoFiles,
          'clone-preview/producao',
        )
      ).hash;
      const compilaHash = (
        await this.hashEffectiveRpo(
          compila.folder,
          compila.rpoFiles,
          'clone-preview/compila',
        )
      ).hash;
      const needsConfirmation = compilaHash !== productionHash;
      if (needsConfirmation) {
        return {
          needsConfirmation: true,
          productionHash,
          compilaHash,
          compilaFolder: compila.folder,
          prodFolder: prodPrimary.folder,
        };
      }
      return { needsConfirmation: false };
    } catch {
      return { needsConfirmation: false };
    }
  }

  // ------------------------------------------------------------------ config

  /** Último ambiente de RPO escolhido no painel (Configurações), se houver. */
  getLastRpoEnvironmentId(): string | undefined {
    return this.settings.rpoEnvId()?.trim() || undefined;
  }

  getConfig(environmentId: string): RpoConfig | null {
    const raw = this.settings.get(`rpo.${environmentId}`);
    if (!raw) {
      return null;
    }
    try {
      const parsed = JSON.parse(raw) as Partial<RpoConfig>;
      return {
        compilaService: String(parsed.compilaService ?? ''),
        compilaIni: String(parsed.compilaIni ?? ''),
        compilaServer: String(parsed.compilaServer ?? 'localhost'),
        compilaEnvironment: parsed.compilaEnvironment
          ? String(parsed.compilaEnvironment).trim() || undefined
          : undefined,
        prodServices: Array.isArray(parsed.prodServices)
          ? parsed.prodServices.map(String)
          : [],
        prodInis: Array.isArray(parsed.prodInis)
          ? parsed.prodInis.map(String)
          : [],
        iniServices:
          parsed.iniServices && typeof parsed.iniServices === 'object'
            ? parsed.iniServices
            : {},
        advplsPath: String(parsed.advplsPath ?? ''),
        advplsArgs: String(parsed.advplsArgs ?? DEFAULT_ADVPLS_ARGS),
        validateAction: String(parsed.validateAction ?? 'compile'),
        applyAction: String(parsed.applyAction ?? 'compile'),
        tdsUser: String(parsed.tdsUser ?? ''),
        tdsPsw: String(parsed.tdsPsw ?? ''),
        includesDir: String(parsed.includesDir ?? ''),
        applyOldProgram: parsed.applyOldProgram === true,
        primaryProdIni: parsed.primaryProdIni
          ? String(parsed.primaryProdIni).trim() || undefined
          : undefined,
        primaryProdInis: Array.isArray(parsed.primaryProdInis)
          ? parsed.primaryProdInis
              .map((p) => String(p ?? '').trim())
              .filter(Boolean)
          : undefined,
        versionsBaseFolder: normalizeVersionsBase(parsed.versionsBaseFolder),
      };
    } catch {
      return null;
    }
  }

  saveConfig(environmentId: string, config: RpoConfig, actor?: string): void {
    // Normaliza compilaEnvironment vazio -> undefined para compatibilidade
    const normalized: RpoConfig = {
      ...config,
      compilaEnvironment: config.compilaEnvironment?.trim() || undefined,
      advplsArgs: config.advplsArgs?.trim() || DEFAULT_ADVPLS_ARGS,
      primaryProdIni: config.primaryProdIni?.trim() || undefined,
      versionsBaseFolder: normalizeVersionsBase(config.versionsBaseFolder),
    };
    if (!normalized.versionsBaseFolder)
      delete (normalized as unknown as Record<string, unknown>)
        .versionsBaseFolder;
    if (!normalized.compilaEnvironment)
      delete (normalized as unknown as Record<string, unknown>)
        .compilaEnvironment;
    if (!normalized.primaryProdIni)
      delete (normalized as unknown as Record<string, unknown>).primaryProdIni;
    // Normaliza primaryProdIni só se constar na lista; senão ignora
    if (
      normalized.primaryProdIni &&
      normalized.prodInis.length > 0 &&
      !normalized.prodInis.includes(normalized.primaryProdIni)
    ) {
      delete (normalized as unknown as Record<string, unknown>).primaryProdIni;
    }
    // Múltiplos principais: trim, dedupe e só os que constam na lista de
    // produção. O legado `primaryProdIni` continua valendo como o primeiro.
    {
      const rawList = Array.isArray(normalized.primaryProdInis)
        ? normalized.primaryProdInis
        : [];
      const list = [
        ...new Set(rawList.map((p) => (p ?? '').trim()).filter(Boolean)),
      ].filter((p) =>
        normalized.prodInis.length > 0 ? normalized.prodInis.includes(p) : true,
      );
      if (list.length > 0) {
        normalized.primaryProdInis = list;
        if (!normalized.primaryProdIni) {
          normalized.primaryProdIni = list[0];
        }
      } else {
        delete (normalized as unknown as Record<string, unknown>)
          .primaryProdInis;
      }
    }
    this.settings.set(`rpo.${environmentId}`, JSON.stringify(normalized));
    this.audit.record({
      // Usuário real quando a ação veio do painel; 'web-ui' só para
      // chamadas internas (ex.: salvar credencial durante deploy) — a
      // auditoria da UI esconde 'web-ui', então a atribuição correta aqui
      // é o que mantém a ação visível com o nome de quem fez.
      actor: actor?.trim() || 'web-ui',
      action: 'Configuração RPO',
      target: environmentId,
      result: 'success',
      detail: {
        compilaService: config.compilaService,
        compilaIni: config.compilaIni,
        compilaEnvironment: normalized.compilaEnvironment,
        prodServices: config.prodServices,
        prodInis: config.prodInis,
        primaryProdIni: normalized.primaryProdIni,
        primaryProdInis: normalized.primaryProdInis,
        versionsBaseFolder: normalized.versionsBaseFolder,
      },
    });
  }

  /**
   * Múltiplos principais validados contra a lista de produção, na ordem
   * escolhida pelo operador. Fallback compat: usa o singular legado
   * (`primaryProdIni`) e por fim o primeiro da lista.
   */
  getPrimaryProdInis(cfg: RpoConfig): string[] {
    const fromList = (cfg.primaryProdInis ?? [])
      .map((p) => (p ?? '').trim())
      .filter(Boolean)
      .filter((p) => cfg.prodInis.includes(p));
    if (fromList.length > 0) return fromList;
    const single = this.getPrimaryProdIni(cfg);
    return single ? [single] : [];
  }

  /** Retorna o prodIni principal (seleção rádio) ou o primeiro da lista como fallback. */
  getPrimaryProdIni(cfg: RpoConfig): string | undefined {
    if (cfg.primaryProdIni && cfg.prodInis.includes(cfg.primaryProdIni)) {
      return cfg.primaryProdIni;
    }
    return cfg.prodInis[0];
  }

  private normalizeRpoPath(p: string): string {
    return p.replace(/\/+/g, '\\').replace(/\\+$/, '').toLowerCase();
  }

  /**
   * Pastas atualmente ativas dos Principais (SourcePath lido dos .ini de
   * produção marcados como principal — união da lista múltipla). Normalizadas
   * para comparação case-insensitive. Usado para marcar qual versão do
   * histórico está ativa agora.
   */
  async getPrincipalActiveFolders(environmentId: string): Promise<Set<string>> {
    const out = new Set<string>();
    const cfg = this.getConfig(environmentId);
    if (!cfg || !cfg.prodInis.length) return out;
    const primaries = this.getPrimaryProdInis(cfg);
    if (!primaries.length) return out;
    for (const primaryRaw of primaries) {
      const { ini: iniPath, env } = parseProdIniEntry(primaryRaw);
      try {
        const doc = (await IniFile.read(iniPath)).document;
        let sections = this.sectionsWithFolder(doc);
        if (env) {
          const exact = sections.filter(
            (s) => s.name.toLowerCase() === env.toLowerCase(),
          );
          if (exact.length) sections = exact;
        } else {
          // Não filtra por environmentId (serviço não é ambiente)
        }
        for (const s of sections) {
          if (s.folder) out.add(this.normalizeRpoPath(s.folder));
        }
      } catch {
        /* ini ilegível */
      }
    }
    // Fallback: se não conseguiu resolver seções mas há histórico, o caller
    // decide fallback para history[0].distinctPaths; aqui retorna vazio.
    return out;
  }

  /**
   * Resumo do RPO em uso (visão consolidada): pasta do Principal, arquivos
   * .rpo (nome/tamanho/data) e, na Produção, o último deploy registrado.
   * Só leitura; devolve null quando não há Principal resolvível.
   */
  async getRpoSummary(
    environmentId: string,
    withLastDeploy = false,
  ): Promise<RpoSummary | null> {
    const cfg = this.getConfig(environmentId);
    if (!cfg || !cfg.prodInis.length) return null;
    const folder = (await this.principalSourceFolders(cfg))[0];
    if (!folder || !existsSync(folder)) return null;
    const files = this.listSiblingRpoFiles(folder).map((name) => {
      const st = statSync(join(folder, name));
      return { name, size: st.size, mtime: st.mtime.toISOString() };
    });
    const latest = files.reduce((m, f) => (f.mtime > m ? f.mtime : m), '');
    let lastDeploy: RpoSummary['lastDeploy'] = null;
    if (withLastDeploy) {
      const m = (await this.listManifests(environmentId))[0];
      if (m) {
        lastDeploy = {
          stamp: m.stamp,
          createdAt: m.manifest.createdAt,
          actor: m.manifest.actor,
          description: m.manifest.description ?? '',
        };
      }
    }
    return {
      rpoEnv: environmentId,
      folder,
      files,
      latestMtime: latest || null,
      lastDeploy,
    };
  }

  /** SourcePath(s) atuais dos Principais, com a caixa original do .ini. */
  private async principalSourceFolders(cfg: RpoConfig): Promise<string[]> {
    const out: string[] = [];
    for (const primaryRaw of this.getPrimaryProdInis(cfg)) {
      const { ini: iniPath, env } = parseProdIniEntry(primaryRaw);
      try {
        const doc = (await IniFile.read(iniPath)).document;
        let sections = this.sectionsWithFolder(doc);
        if (env) {
          const exact = sections.filter(
            (s) => s.name.toLowerCase() === env.toLowerCase(),
          );
          if (exact.length) sections = exact;
        }
        for (const s of sections) {
          if (!s.folder) continue;
          const norm = this.normalizeRpoPath(s.folder);
          if (!out.some((f) => this.normalizeRpoPath(f) === norm)) {
            out.push(s.folder);
          }
        }
      } catch {
        /* ini ilegível */
      }
    }
    return out;
  }

  /**
   * Sugestão para o campo "Pasta base das versões": a âncora que a heurística
   * calcularia para o SourcePath atual do Principal (ignora a base salva).
   */
  async suggestVersionsBase(environmentId: string): Promise<{
    configured?: string;
    principalFolder?: string;
    suggested?: string;
  }> {
    const cfg = this.getConfig(environmentId);
    if (!cfg) return {};
    const folders = await this.principalSourceFolders(cfg);
    const principalFolder = folders[0];
    return {
      configured: cfg.versionsBaseFolder,
      principalFolder,
      suggested: principalFolder ? rpoAnchorFolder(principalFolder) : undefined,
    };
  }

  /**
   * Grava na pasta de Includes configurada os arquivos que o compilador pediu
   * (include ausente). Só aceita o nome exato do include faltante; auditado.
   */
  uploadIncludes(
    environmentId: string,
    expected: string[],
    files: IncludeUploadFile[],
    actor = 'web-ui',
  ): IncludeUploadResult & { includesDir: string } {
    const cfg = this.getConfig(environmentId);
    if (!cfg) {
      throw new Error(
        'Configure o ambiente de compilação (Configurações) antes de enviar includes.',
      );
    }
    const includesDir = cfg.includesDir?.trim() ?? '';
    let result: IncludeUploadResult;
    try {
      result = saveIncludeFiles({ includesDir, expected, files });
    } catch (error) {
      this.audit.record({
        actor,
        action: 'Envio de include',
        target: includesDir || environmentId,
        result: 'failure',
        detail: {
          reason: error instanceof Error ? error.message : String(error),
          expected,
        },
      });
      throw error;
    }
    this.audit.record({
      actor,
      action: 'Envio de include',
      target: includesDir,
      result: result.saved.length > 0 ? 'success' : 'failure',
      detail: {
        environmentId,
        saved: result.saved.map((f) => ({ file: f.file, bytes: f.bytes })),
        rejected: result.rejected,
      },
    });
    return { ...result, includesDir };
  }

  async detectAdvpls(): Promise<string[]> {
    const candidates = new Set<string>();
    const addIfExists = (p: string) => {
      if (p && existsSync(p)) {
        candidates.add(p);
      }
    };
    addIfExists(this.embeddedAdvplsPath);
    const roots = [
      process.env.LOCALAPPDATA,
      process.env.USERPROFILE,
      process.env.PROGRAMFILES,
      process.env['PROGRAMFILES(X86)'],
    ].filter(Boolean) as string[];

    for (const root of roots) {
      for (const candidate of [
        join(root, '.vscode', 'extensions'),
        join(root, '.vscode-insiders', 'extensions'),
        join(root, 'TOTVS'),
      ]) {
        try {
          const entries = await readdir(candidate, { withFileTypes: true });
          for (const entry of entries) {
            if (entry.name.startsWith('.')) {
              continue;
            }
            const deep = join(candidate, entry.name);
            if (entry.isDirectory()) {
              addIfExists(join(deep, 'advpls.exe'));
              addIfExists(join(deep, 'bin', 'advpls.exe'));
              addIfExists(join(deep, 'lib', 'advpls.exe'));
            }
          }
        } catch {
          /* pasta não existe */
        }
      }
    }
    return [...candidates];
  }

  // -------------------------------------------------------------- parsing

  private sectionsWithFolder(doc: IniDocument): RpoSectionRef[] {
    const result: RpoSectionRef[] = [];
    for (const [name, section] of Object.entries(doc)) {
      if (!section || typeof section !== 'object') {
        continue;
      }
      const sectionRec = section as Record<string, unknown>;
      const keyName = Object.keys(sectionRec).find(
        (k) => k.toLowerCase() === 'sourcepath',
      );
      if (keyName && typeof sectionRec[keyName] === 'string') {
        const rawValue = String(sectionRec[keyName]);
        if (rawValue.trim()) {
          const sourceValue = stripOuterQuotes(rawValue.trim());
          if (!sourceValue) continue;
          const customKey = Object.keys(sectionRec).find(
            (k) => k.toLowerCase() === 'rpocustom',
          );
          const customRaw =
            customKey && typeof sectionRec[customKey] === 'string'
              ? String(sectionRec[customKey])
              : '';
          const customValue = customRaw.trim()
            ? stripOuterQuotes(customRaw.trim())
            : '';
          const { folder, rpoFiles } = splitSourceAndRpoFiles(
            sourceValue,
            customValue,
          );
          result.push({ name, folder, rpoFiles });
        }
      }
    }
    return result;
  }

  private envSectionNames(doc: IniDocument): string[] {
    return this.sectionsWithFolder(doc).map((s) => s.name);
  }

  private portOf(doc: IniDocument, section: string): number | undefined {
    const sec = doc[section] as Record<string, unknown> | undefined;
    if (!sec || typeof sec !== 'object') {
      return undefined;
    }
    const key = Object.keys(sec).find((k) => k.toLowerCase() === 'port');
    const value = key ? sec[key] : undefined;
    const numeric = Number(value);
    return Number.isFinite(numeric) && numeric > 0 ? numeric : undefined;
  }

  private async getCompilaPort(cfg: RpoConfig): Promise<number | undefined> {
    if (!cfg.compilaIni) return undefined;
    try {
      const file = await IniFile.read(cfg.compilaIni);
      const tcpPort = file.get('TCP', 'Port');
      if (tcpPort) {
        const n = Number(String(tcpPort).trim());
        if (Number.isFinite(n) && n > 0) return n;
      }
      const compila = await this.resolveCompila(cfg);
      const candidates = [compila.sectionName, 'General'];
      for (const sec of candidates) {
        const p = this.portOf(file.document, sec);
        if (p) return p;
      }
      for (const secName of Object.keys(file.document)) {
        const p = this.portOf(file.document, secName);
        if (p) return p;
      }
    } catch {
      /* falha ao ler ini: fallback para localhost sem porta */
    }
    return undefined;
  }

  /** Dados de conexão ao AppServer do compila (servidor, ambiente e credenciais TDS salvas). */
  async getCompilaConnection(environmentId: string): Promise<{
    server: string;
    environment: string;
    user: string;
    psw: string;
  }> {
    const cfg = this.getConfig(environmentId);
    if (!cfg) {
      throw new Error(
        `Ambiente "${environmentId}" sem configuração de RPO/compila. Configure em Configurações.`,
      );
    }
    if (!cfg.tdsUser) {
      throw new Error(
        'Usuário TDS não configurado. Peça a um administrador para salvar as credenciais do compila.',
      );
    }
    const compila = await this.resolveCompila(cfg);
    const server = await this.resolveCompilaServer(cfg);
    return {
      server,
      environment: compila.sectionName,
      user: cfg.tdsUser,
      psw: cfg.tdsPsw,
    };
  }

  private async resolveCompilaServer(cfg: RpoConfig): Promise<string> {
    const port = await this.getCompilaPort(cfg);
    if (port) {
      this.logger.log(
        `Servidor do compila resolvido como localhost:${port} (porta lida do .ini do compila).`,
      );
      return `localhost:${port}`;
    }
    this.logger.log(
      `Servidor do compila resolvido como localhost (porta não encontrada no .ini, usando fallback).`,
    );
    return 'localhost';
  }

  private async waitForPort(
    host: string,
    port: number,
    timeoutMs = 60000,
    intervalMs = 2000,
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const ok = await new Promise<boolean>((resolve) => {
        const socket = createConnection({ host, port }, () => {
          socket.end();
          resolve(true);
        });
        socket.on('error', () => resolve(false));
        socket.setTimeout(1500, () => {
          socket.destroy();
          resolve(false);
        });
      });
      if (ok) return true;
      await new Promise((r) => setTimeout(r, intervalMs));
    }
    return false;
  }

  private async waitForCompilaReady(
    cfg: RpoConfig,
    progress?: (msg: string) => Promise<void>,
  ): Promise<void> {
    if (process.env.NODE_ENV === 'test') {
      await new Promise((r) => setTimeout(r, 100));
      return;
    }
    const port = await this.getCompilaPort(cfg);
    if (!port) {
      this.logger.warn(
        'Porta do compila não encontrada, aguardando 3s antes de validar...',
      );
      if (progress)
        await progress('Aguardando 3s para AppServer inicializar...');
      await new Promise((r) => setTimeout(r, 3000));
      return;
    }
    const host = 'localhost';
    this.logger.log(
      `Aguardando TDS do compila em ${host}:${port} ficar pronto (até 60s)...`,
    );
    if (progress)
      await progress(
        `Aguardando AppServer do compila em ${host}:${port} ficar pronto...`,
      );
    const ready = await this.waitForPort(host, port, 60000, 2000);
    if (ready) {
      this.logger.log(
        `TDS do compila pronto em ${host}:${port}, aguardando 2s extras...`,
      );
      if (progress)
        await progress('AppServer do compila pronto, aguardando 2s extras...');
      await new Promise((r) => setTimeout(r, 2000));
    } else {
      this.logger.warn(
        `Timeout aguardando TDS do compila em ${host}:${port} após 60s, prosseguindo mesmo assim...`,
      );
      if (progress)
        await progress(
          'Timeout aguardando AppServer do compila, tentando validar mesmo assim...',
        );
    }
  }

  // ----------------------------------------------------------- utilities

  private manifestPath(environmentId: string, stamp: string): string {
    return join(
      pacaConfig.dataDir,
      MANIFEST_DIR,
      environmentId,
      `rpo_${stamp}.json`,
    );
  }

  private deployLogDir(environmentId: string): string {
    return join(pacaConfig.dataDir, DEPLOY_LOG_DIR, environmentId);
  }

  private deployLogPath(environmentId: string, stamp: string): string {
    return join(this.deployLogDir(environmentId), `${stamp}.log`);
  }

  private logChain: Promise<void> = Promise.resolve();

  // Escritas serializadas no arquivo de log do deploy: evita que chunks de
  // stdout do advpls (fire-and-forget) intercalem no meio de um milestone.
  private enqueueDeployLog(path: string, content: string): Promise<void> {
    const run = async () => {
      await mkdir(dirname(path), { recursive: true });
      await appendFile(path, content, 'utf8');
    };
    const next = this.logChain.then(run, run);
    this.logChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next.catch(() => undefined);
  }

  /**
   * O carimbo (`AAAA-MM-DD_HHMM`) só distingue minutos: uma tentativa que falha (ex.: include
   * ausente) e a reaplicação logo depois caem no MESMO arquivo, e o painel — que decide
   * "deu certo?" lendo o log — via o ERRO da tentativa anterior e mostrava falha num deploy
   * que funcionou. Cada deploy começa um log limpo.
   */
  private async startFreshDeployLog(
    environmentId: string,
    stamp: string,
  ): Promise<void> {
    try {
      const path = this.deployLogPath(environmentId, stamp);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, '', 'utf8');
    } catch (error) {
      this.logger.warn(`Falha ao iniciar o log de deploy: ${String(error)}`);
    }
  }

  private async appendDeployLog(
    environmentId: string,
    stamp: string,
    line: string,
  ): Promise<void> {
    try {
      const path = this.deployLogPath(environmentId, stamp);
      const ts = new Date().toLocaleTimeString('pt-BR');
      await this.enqueueDeployLog(path, `[${ts}] ${line}\r\n`);
    } catch (error) {
      this.logger.warn(`Falha ao anexar log de deploy: ${String(error)}`);
    }
  }

  // Saída crua do advpls em tempo real (sem prefixo de hora: são chunks que
  // podem chegar no meio de uma linha).
  private appendDeployLogRaw(
    environmentId: string,
    stamp: string,
    chunk: string,
  ): void {
    if (!chunk) {
      return;
    }
    void this.enqueueDeployLog(
      this.deployLogPath(environmentId, stamp),
      chunk,
    ).catch(() => undefined);
  }

  async deployLog(
    environmentId: string,
  ): Promise<{ ok: boolean; stamp: string | null; lines: string }> {
    const dir = this.deployLogDir(environmentId);
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return { ok: true, stamp: null, lines: '' };
    }
    const logs = names
      .filter((n) => n.endsWith('.log'))
      .sort((a, b) => b.localeCompare(a));
    if (logs.length === 0) {
      return { ok: true, stamp: null, lines: '' };
    }
    // Só o log do deploy mais recente: a UI incrementa por offsets de bytes e
    // concatenação de stamps históricos embaralharia o display.
    const stamp = logs[0].slice(0, -'.log'.length);
    let lines = '';
    try {
      lines = await readFile(join(dir, logs[0]), 'utf8');
    } catch {
      /* arquivo sumiu */
    }
    return { ok: true, stamp, lines };
  }

  // ---------------------------------------------------------- compilação

  getCompileStatus(environmentId: string): {
    busy: boolean;
    anyBusy: boolean;
    busyEnvironments: string[];
  } {
    return {
      busy: this.busyEnvironments.has(environmentId),
      anyBusy: this.busyEnvironments.size > 0,
      busyEnvironments: [...this.busyEnvironments],
    };
  }

  getLastCompileResult(environmentId: string): {
    result: CompileResult;
    at: string;
    stamp: string | null;
  } | null {
    return this.lastCompileResult.get(environmentId) ?? null;
  }

  private compileLogDir(environmentId: string): string {
    return join(pacaConfig.dataDir, COMPILE_LOG_DIR, environmentId);
  }

  private compileLogPath(environmentId: string, stamp: string): string {
    return join(this.compileLogDir(environmentId), `${stamp}.log`);
  }

  private async appendCompileLog(
    environmentId: string,
    stamp: string,
    line: string,
  ): Promise<void> {
    try {
      const path = this.compileLogPath(environmentId, stamp);
      await mkdir(dirname(path), { recursive: true });
      const ts = new Date().toLocaleTimeString('pt-BR');
      await appendFile(path, `[${ts}] ${line}\r\n`, 'utf8');
    } catch (error) {
      this.logger.warn(`Falha ao anexar log de compilação: ${String(error)}`);
    }
  }

  async compileLog(
    environmentId: string,
  ): Promise<{ ok: boolean; stamp: string | null; lines: string }> {
    const dir = this.compileLogDir(environmentId);
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return { ok: true, stamp: null, lines: '' };
    }
    const logs = names
      .filter((n) => n.endsWith('.log'))
      .sort((a, b) => b.localeCompare(a));
    if (logs.length === 0) {
      return { ok: true, stamp: null, lines: '' };
    }
    const stamp = logs[0].slice(0, -'.log'.length);
    let lines = '';
    try {
      lines = await readFile(join(dir, logs[0]), 'utf8');
    } catch {
      /* arquivo sumiu */
    }
    return { ok: true, stamp, lines };
  }

  /**
   * Compila fontes (.prw/.tlpp/.prx/.ch/.apo) no ambiente de compila via a
   * ação oficial `compile` do TDS-CLI (ou `recompile`, conforme
   * `resolvePatchActions` a partir da configuração existente). Usa o mesmo
   * runner com cache de conexão do deploy, trava global anti-concorrência,
   * log em arquivo com streaming e auditoria — sem tocar em produção.
   */
  async compile(
    environmentId: string,
    sourcePaths: string | string[],
    actor = 'web-ui',
  ): Promise<CompileResult> {
    const envId = (environmentId ?? '').trim();
    const paths: string[] = (
      Array.isArray(sourcePaths) ? sourcePaths : [sourcePaths]
    )
      .map((p) => String(p ?? '').trim())
      .filter(Boolean);
    if (!envId) {
      return { ok: false, error: 'Informe "environmentId".' };
    }
    if (paths.length === 0) {
      return {
        ok: false,
        error: 'Informe ao menos um fonte (.prw/.tlpp/.prx/.ch) para compilar.',
        environmentId: envId,
      };
    }
    if (!this.acquireLock(envId, 'compile')) {
      return {
        ok: false,
        error: `Já existe uma operação em andamento para "${envId}". Aguarde a conclusão antes de tentar novamente.`,
        environmentId: envId,
      };
    }
    const stamp = stampNow();
    let result: CompileResult;
    try {
      result = await this.compileLocked(envId, paths, actor, stamp);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      this.logger.error(
        `Compilação de "${paths.join(', ')}" falhou: ${message}`,
      );
      result = { ok: false, error: message, environmentId: envId, stamp };
      try {
        await this.appendCompileLog(envId, stamp, `ERRO: ${message}`);
      } catch {
        /* ignore */
      }
    } finally {
      this.releaseLock(envId);
    }
    // Falha mantém o upload para nova tentativa (mesmo motivo do deploy)
    if (result.ok !== false) this.cleanupUploadDirs(paths);
    this.lastCompileResult.set(envId, {
      result,
      at: new Date().toISOString(),
      stamp,
    });
    return result;
  }

  getLastDefragResult(environmentId: string): {
    result: DefragResult;
    at: string;
    stamp: string | null;
  } | null {
    return this.lastDefragResult.get(environmentId) ?? null;
  }

  private defragLogDir(environmentId: string): string {
    return join(pacaConfig.dataDir, DEFRAG_LOG_DIR, environmentId);
  }

  private defragLogPath(environmentId: string, stamp: string): string {
    return join(this.defragLogDir(environmentId), `${stamp}.log`);
  }

  private async appendDefragLog(
    environmentId: string,
    stamp: string,
    line: string,
  ): Promise<void> {
    try {
      const path = this.defragLogPath(environmentId, stamp);
      await mkdir(dirname(path), { recursive: true });
      const ts = new Date().toLocaleTimeString('pt-BR');
      await appendFile(path, `[${ts}] ${line}\r\n`, 'utf8');
    } catch (error) {
      this.logger.warn(`Falha ao anexar log de defrag: ${String(error)}`);
    }
  }

  async defragLog(
    environmentId: string,
  ): Promise<{ ok: boolean; stamp: string | null; lines: string }> {
    const dir = this.defragLogDir(environmentId);
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return { ok: true, stamp: null, lines: '' };
    }
    const logs = names
      .filter((n) => n.endsWith('.log'))
      .sort((a, b) => b.localeCompare(a));
    if (logs.length === 0) {
      return { ok: true, stamp: null, lines: '' };
    }
    const stamp = logs[0].slice(0, -'.log'.length);
    let lines = '';
    try {
      lines = await readFile(join(dir, logs[0]), 'utf8');
    } catch {
      /* arquivo sumiu */
    }
    return { ok: true, stamp, lines };
  }

  defragRpo(environmentId: string, actor = 'web-ui'): Promise<DefragResult> {
    return this.withStuckPolicy(String(environmentId ?? '').trim(), actor, () =>
      this.defragRpoInner(environmentId, actor),
    );
  }

  private async defragRpoInner(
    environmentId: string,
    actor: string,
  ): Promise<DefragResult> {
    const envId = String(environmentId ?? '').trim();
    if (!envId) {
      return {
        ok: false,
        error: 'Informe "environmentId".',
        environmentId: envId,
        stamp: '',
      };
    }
    if (!this.acquireLock(envId, 'defrag')) {
      return {
        ok: false,
        error: `Já existe uma operação em andamento para "${envId}". Aguarde a conclusão antes de tentar novamente.`,
        environmentId: envId,
        stamp: '',
      };
    }
    const stamp = stampNow();
    let result: DefragResult;
    try {
      result = await this.defragLocked(envId, actor, stamp);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      this.logger.error(
        `Desfragmentação do RPO de "${envId}" falhou: ${message}`,
      );
      result = { ok: false, error: message, environmentId: envId, stamp };
      try {
        await this.appendDefragLog(envId, stamp, `ERRO: ${message}`);
      } catch {
        /* ignore */
      }
    } finally {
      this.releaseLock(envId);
    }
    this.lastDefragResult.set(envId, {
      result,
      at: new Date().toISOString(),
      stamp,
    });
    return result;
  }

  private async defragLocked(
    environmentId: string,
    actor: string,
    stamp: string,
  ): Promise<DefragResult> {
    const cfg = this.getConfig(environmentId);
    if (!cfg) {
      return {
        ok: false,
        error: `Ambiente "${environmentId}" sem configuração de RPO/compila. Configure antes de desfragmentar.`,
        environmentId,
        stamp,
      };
    }
    let compila: { folder: string; sectionName: string };
    let server: string;
    try {
      compila = await this.resolveCompila(cfg);
      server = await this.resolveCompilaServer(cfg);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      await this.appendDefragLog(environmentId, stamp, `ERRO: ${message}`);
      return { ok: false, error: message, environmentId, stamp };
    }
    await this.appendDefragLog(
      environmentId,
      stamp,
      `Desfragmentando RPO do compila (ação defragRPO)...`,
    );
    const onOutput = (chunk: string): void => {
      if (!chunk) return;
      void this.enqueueDeployLog(
        this.defragLogPath(environmentId, stamp),
        chunk,
      ).catch(() => undefined);
    };
    const ran = await this.runAdvplsWithCache(
      cfg,
      server,
      compila.sectionName,
      'defragRPO',
      [],
      onOutput,
    );
    const output = `${ran.stdout}\n${ran.stderr}`;
    const ok = ran.exitCode === 0;
    await this.appendDefragLog(
      environmentId,
      stamp,
      ok
        ? `Desfragmentação concluída (exit 0).`
        : `Desfragmentação falhou (exit ${formatExitCode(ran.exitCode)}).`,
    );
    const result: DefragResult = {
      ok,
      environmentId,
      stamp,
      action: 'defragRPO',
      log: output.trim().slice(-8000),
      error: ok
        ? undefined
        : `Desfragmentação falhou (exit ${formatExitCode(ran.exitCode)}): ${this.firstErrorLine(output) ?? 'verifique o log.'}`,
    };
    this.audit.record({
      actor,
      action: 'Desfragmentação de RPO',
      target: environmentId,
      result: ok ? 'success' : 'failure',
      detail: { stamp, exitCode: ran.exitCode },
    });
    await this.notify.notify(
      environmentId,
      'Desfragmentação de RPO',
      ok,
      ok
        ? `Desfragmentação do RPO concluída (${environmentId}, ${stamp}).`
        : `Desfragmentação do RPO falhou: ${result.error ?? 'verifique o log.'}`,
    );
    return result;
  }

  private async compileLocked(
    environmentId: string,
    paths: string[],
    actor: string,
    stamp: string,
  ): Promise<CompileResult> {
    const cfg = this.getConfig(environmentId);
    if (!cfg) {
      return {
        ok: false,
        error: `Ambiente "${environmentId}" sem configuração de RPO/compila. Configure antes de compilar.`,
        environmentId,
        stamp,
      };
    }
    let action: string;
    try {
      // Fontes usam validate/apply da config (padrão `compile`); patch pronto
      // (.ptm/.upd/.pak) é rejeitado aqui — compilação é só para fontes.
      action = this.resolvePatchActions(cfg, paths).apply;
      if (action.startsWith('patch')) {
        throw new Error(
          'Compilação aceita só fontes (.prw/.tlpp/.prx/.ch/.apo) — patch pronto (.ptm/.upd/.pak) usa o fluxo de Patch.',
        );
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      await this.appendCompileLog(environmentId, stamp, `ERRO: ${message}`);
      return { ok: false, error: message, environmentId, stamp };
    }
    let compila: { folder: string; sectionName: string };
    let server: string;
    try {
      compila = await this.resolveCompila(cfg);
      server = await this.resolveCompilaServer(cfg);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      await this.appendCompileLog(environmentId, stamp, `ERRO: ${message}`);
      return { ok: false, error: message, environmentId, stamp };
    }
    const names = paths.map((p) => basename(p)).join(', ');
    await this.appendCompileLog(
      environmentId,
      stamp,
      `Compilando ${paths.length} fonte(s) no compila (ação ${action}): ${names}.`,
    );
    const onOutput = (chunk: string): void => {
      if (!chunk) return;
      void this.enqueueDeployLog(
        this.compileLogPath(environmentId, stamp),
        chunk,
      ).catch(() => undefined);
    };
    const ran = await this.runAdvplsWithCache(
      cfg,
      server,
      compila.sectionName,
      action,
      paths,
      onOutput,
    );
    const output = `${ran.stdout}\n${ran.stderr}`;
    await this.appendCompileLog(
      environmentId,
      stamp,
      ran.exitCode === 0
        ? `Compilação concluída (exit 0).`
        : `Compilação falhou (exit ${formatExitCode(ran.exitCode)}).`,
    );
    const files = this.parseCompileFiles(paths, output, ran.exitCode === 0);
    const ok = ran.exitCode === 0;
    const result: CompileResult = {
      ok,
      environmentId,
      stamp,
      action,
      files,
      log: output.trim().slice(-8000),
      error: ok
        ? undefined
        : `Compilação falhou (exit ${formatExitCode(ran.exitCode)}): ${this.firstErrorLine(output) ?? 'verifique o log.'}`,
    };
    this.audit.record({
      actor,
      action: 'Compilação',
      target: environmentId,
      result: ok ? 'success' : 'failure',
      detail: { stamp, action, files: paths.length, exitCode: ran.exitCode },
    });
    await this.notify.notify(
      environmentId,
      'Compilação',
      ok,
      ok
        ? `Compilação concluída (${paths.length} fonte(s), ${stamp}).`
        : `Compilação falhou: ${result.error ?? 'verifique o log.'}`,
    );
    return result;
  }

  /**
   * Classifica cada fonte a partir da saída do advpls (melhor esforço: o
   * TDS-CLI compila a lista inteira numa chamada só, sem JSON por arquivo).
   * Limitação documentada: um arquivo só é marcado como falha quando há
   * linha de erro mencionando seu nome; sem menção, herda o exit global.
   */
  private parseCompileFiles(
    paths: string[],
    output: string,
    globalOk: boolean,
  ): CompileFileResult[] {
    const lines = output.split(/\r?\n/);
    return paths.map((p) => {
      const name = basename(p);
      const lower = name.toLowerCase();
      const hits = lines.filter((l) => l.toLowerCase().includes(lower));
      const errHits = hits.filter((l) =>
        /error|erro|fail|falha|invalid|undefined/i.test(l),
      );
      const excerpt = (errHits.length > 0 ? errHits : hits)
        .slice(0, 3)
        .map((l) => l.trim().slice(0, 300))
        .filter(Boolean)
        .join('\n');
      return {
        name,
        path: p,
        ok: globalOk && errHits.length === 0,
        excerpt: excerpt || '(sem menção no log)',
      };
    });
  }

  private firstErrorLine(output: string): string | undefined {
    const line = output
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => /error|erro|fail|falha/i.test(l));
    return line?.slice(0, 500);
  }

  async loadManifest(
    environmentId: string,
    stamp: string,
  ): Promise<RpoManifest | null> {
    const path = this.manifestPath(environmentId, stamp);
    try {
      return JSON.parse(await readFile(path, 'utf8')) as RpoManifest;
    } catch {
      return null;
    }
  }

  async listManifests(
    environmentId: string,
  ): Promise<Array<{ stamp: string; manifest: RpoManifest }>> {
    const dir = join(pacaConfig.dataDir, MANIFEST_DIR, environmentId);
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return [];
    }
    const entries: Array<{ stamp: string; manifest: RpoManifest }> = [];
    for (const name of names) {
      if (!name.endsWith('.json')) {
        continue;
      }
      // nome no disco: rpo_2026-08-27_0956.json — stamp é sem prefixo rpo_
      let stamp = name.slice(0, -'.json'.length);
      if (stamp.startsWith('rpo_')) stamp = stamp.slice(4);
      const manifest = await this.loadManifest(environmentId, stamp);
      if (manifest) {
        entries.push({ stamp, manifest });
      }
    }
    entries.sort((a, b) => b.stamp.localeCompare(a.stamp));
    return entries;
  }

  /**
   * Versões físicas em disco: escaneia os anchors dos RPOs de produção e
   * coleta pastas com nome no padrão rpo_/apo_ AAAA-MM-DD_HHMM.
   * Usado para robustez — nenhuma versão real fica invisível só porque o
   * manifest falhou ou foi perdido.
   */
  private async collectPhysicalVersions(
    environmentId: string,
  ): Promise<Map<string, { createdAt: string; folders: string[] }>> {
    const map = new Map<string, { createdAt: string; folders: string[] }>();
    const cfg = this.getConfig(environmentId);
    if (!cfg || !cfg.prodInis.length) return map;
    const anchors = new Set<string>();
    for (const rawIni of cfg.prodInis) {
      try {
        const { ini: iniPath, env } = parseProdIniEntry(rawIni);
        const doc = (await IniFile.read(iniPath)).document;
        const sections = this.sectionsWithFolder(doc);
        // Se entrada tem ::ENV (irmão no mesmo .ini), filtra para esse ambiente; senão usa todas as seções
        let selected: RpoSectionRef[];
        if (env) {
          const exact = sections.filter(
            (s) => s.name.toLowerCase() === env.toLowerCase(),
          );
          selected = exact.length ? exact : sections;
        } else {
          selected = sections;
        }
        const use = selected.length ? selected : sections;
        for (const s of use) {
          anchors.add(rpoAnchorFolder(s.folder, cfg.versionsBaseFolder));
        }
      } catch {
        /* ini ilegível — ignora */
      }
    }
    // Fallback: se anchors vazio, tenta usar rpoPath genérico das settings
    if (anchors.size === 0) {
      const rawRpoPath = this.settings.get('rpoPath');
      if (rawRpoPath)
        anchors.add(rpoAnchorFolder(rawRpoPath.trim(), cfg.versionsBaseFolder));
    }
    for (const anchor of anchors) {
      let entries: Dirent[];
      try {
        entries = await readdir(anchor, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const m = entry.name.match(/(\d{4}-\d{2}-\d{2}_\d{4})$/);
        if (!m) continue;
        const stamp = m[1];
        const fullPath = join(anchor, entry.name);
        let createdAt = new Date().toISOString();
        try {
          const st = await stat(fullPath);
          createdAt = st.mtime.toISOString();
        } catch {}
        const existing = map.get(stamp);
        if (!existing) {
          map.set(stamp, { createdAt, folders: [fullPath] });
        } else {
          existing.folders.push(fullPath);
          if (createdAt < existing.createdAt) existing.createdAt = createdAt;
        }
      }
    }
    return map;
  }

  /**
   * Histórico mesclado: manifests + pastas físicas. Garante que toda versão
   * real em disco apareça para rollback, mesmo sem manifest.
   */
  async listHistory(
    environmentId: string,
  ): Promise<Array<{ stamp: string; manifest: RpoManifest }>> {
    const manifests = await this.listManifests(environmentId);
    const byStamp = new Map<string, { stamp: string; manifest: RpoManifest }>();
    for (const e of manifests) byStamp.set(e.stamp, e);
    const physical = await this.collectPhysicalVersions(environmentId);
    const versionsBase = this.getConfig(environmentId)?.versionsBaseFolder;
    for (const [stamp, info] of physical) {
      if (byStamp.has(stamp)) continue;
      // Sintético — sem manifest, só dados físicos. Usa primeiro folder como rpoFolder.
      const synthetic: RpoManifest = {
        environmentId,
        stamp,
        createdAt: info.createdAt,
        actor: 'desconhecido',
        patchPath: '(sem registro — pasta física em disco)',
        compilaService: '',
        compilaServer: '',
        validateExit: 0,
        applyExit: 0,
        productionHash: '',
        compilaHashAfter: '',
        rpoFolder: info.folders[0] || '',
        distinctPaths: info.folders.map((f) => ({ folder: f, hash: '' })),
        newFolders: info.folders.map((f) => ({
          oldFolder: rpoAnchorFolder(f, versionsBase),
          newFolder: f,
        })),
        inis: [],
        buildKillUsers: false,
        connectionsKilled: 0,
        restartPending: false,
      };
      byStamp.set(stamp, { stamp, manifest: synthetic });
    }
    const merged = [...byStamp.values()];
    merged.sort((a, b) => b.stamp.localeCompare(a.stamp));
    return merged;
  }

  /**
   * Coleta os hashes SHA-256 dos arquivos aplicados ({name, sha256, size}).
   * Para fontes, uma entrada por arquivo; para patch pronto (.ptm/.upd/.pak),
   * uma única entrada com o hash do próprio patch. Best-effort: nunca lança,
   * devolve [] quando nada legível for encontrado (deploy segue normal).
   */
  private async collectAppliedSources(
    patchPaths: string[],
  ): Promise<RpoAppliedSource[]> {
    let normalized: {
      type: 'patch' | 'source' | 'mixed';
      files: string[];
      patchFiles: string[];
      sourceFiles: string[];
    };
    try {
      normalized = this.normalizePatchFiles(patchPaths);
    } catch {
      return [];
    }
    const out: RpoAppliedSource[] = [];
    for (const file of [...normalized.patchFiles, ...normalized.sourceFiles]) {
      try {
        const st = await stat(file);
        if (!st.isFile()) continue;
        const data = await readFile(file);
        out.push({
          name: basename(file),
          sha256: createHash('sha256').update(data).digest('hex'),
          size: data.length,
        });
      } catch {
        /* arquivo sumiu no meio do deploy — ignora */
      }
    }
    out.sort((a, b) =>
      a.name.toLowerCase().localeCompare(b.name.toLowerCase()),
    );
    return out;
  }

  private async hashFolder(folder: string): Promise<string> {
    const hash = createHash('sha256');
    const pending = [folder];
    const parts: string[] = [];
    while (pending.length > 0) {
      const current = pending.pop()!;
      let entries: Dirent[];
      try {
        entries = await readdir(current, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        const full = join(current, entry.name);
        if (entry.isDirectory()) {
          pending.push(full);
        } else {
          let data = Buffer.alloc(0);
          try {
            data = await readFile(full);
          } catch {
            continue;
          }
          // FS Windows é case-insensitive: o nome do arquivo não pode
          // participar do hash com o case original, senão o mesmo conteúdo
          // gera hashes distintos só pela grafia (falso-positivo).
          const normalized = entry.name.toLowerCase();
          hash.update(normalized);
          hash.update(data);
          parts.push(`${normalized}:${data.length}`);
        }
      }
    }
    parts.sort();
    return `${hash.digest('hex')}:${parts.join('|')}`;
  }

  /**
   * Hasheia SÓ os arquivos de RPO efetivos (mesmo esquema nome+conteúdo do
   * hashFolder). Arquivos ausentes são ignorados (com warn do chamador).
   * Nomes normalizados para minúsculas: o FS Windows é case-insensitive, um
   * .ini com RpoCustom=custom.rpo e outro com CUSTOM.RPO apontam para o
   * mesmo arquivo — hashear o case original gerava divergência à toa.
   */
  private async hashRpoFiles(folder: string, files: string[]): Promise<string> {
    const hash = createHash('sha256');
    const parts: string[] = [];
    const ordered = [...files].sort((a, b) =>
      a.toLowerCase().localeCompare(b.toLowerCase()),
    );
    for (const name of ordered) {
      let data: Buffer;
      try {
        data = await readFile(join(folder, name));
      } catch {
        continue;
      }
      const normalized = name.toLowerCase();
      hash.update(normalized);
      hash.update(data);
      parts.push(`${normalized}:${data.length}`);
    }
    parts.sort();
    return `${hash.digest('hex')}:${parts.join('|')}`;
  }

  /**
   * Hash efetivo do RPO: só os arquivos referenciados (RpoCustom /
   * SourcePath-arquivo). Fallback seguro para a pasta inteira quando não há
   * nomes legíveis ou nenhum dos arquivos existe em disco.
   */
  private async hashEffectiveRpo(
    folder: string,
    files: string[],
    context: string,
  ): Promise<{ hash: string; fallback: boolean }> {
    const listed = (files ?? []).map((f) => f.trim()).filter(Boolean);
    if (listed.length > 0) {
      const existing = listed.filter((f) =>
        existsSync(join(folder, basenameOfRpoPath(f))),
      );
      if (existing.length > 0) {
        const normalized = existing.map((f) => basenameOfRpoPath(f));
        if (existing.length < listed.length) {
          const missing = listed.filter(
            (f) =>
              !existing.some(
                (e) =>
                  basenameOfRpoPath(e).toLowerCase() ===
                  basenameOfRpoPath(f).toLowerCase(),
              ),
          );
          this.logger.warn(
            `Arquivos de RPO ausentes em "${folder}" (${context}): ${missing.join(', ')} — hash só com os existentes.`,
          );
        }
        return {
          hash: await this.hashRpoFiles(folder, normalized),
          fallback: false,
        };
      }
      this.logger.warn(
        `Nenhum arquivo de RPO efetivo encontrado em "${folder}" (${context}: ${listed.join(', ')}) — usando hash da pasta inteira como fallback.`,
      );
      return { hash: await this.hashFolder(folder), fallback: true };
    }
    this.logger.warn(
      `Seção sem RpoCustom legível para "${folder}" (${context}) — usando hash da pasta inteira como fallback.`,
    );
    return { hash: await this.hashFolder(folder), fallback: true };
  }

  /**
   * Hashes por arquivo para a mensagem de divergência (só efetivos, ou pasta
   * inteira no fallback). Chave = nome relativo em minúsculas para comparar
   * pastas distintas.
   */
  private async rpoFileHashes(
    folder: string,
    files: string[],
  ): Promise<Map<string, { name: string; hash: string; size: number }>> {
    const out = new Map<string, { name: string; hash: string; size: number }>();
    const listed = (files ?? []).map((f) => f.trim()).filter(Boolean);
    const effective = listed
      .map((f) => basenameOfRpoPath(f))
      .filter((f) => existsSync(join(folder, f)));
    if (effective.length > 0) {
      for (const name of effective) {
        try {
          const data = await readFile(join(folder, name));
          const h = createHash('sha256').update(data).digest('hex');
          out.set(name.toLowerCase(), { name, hash: h, size: data.length });
        } catch {
          continue;
        }
      }
      return out;
    }
    // Fallback: todos os arquivos da pasta (recursivo, relativo à pasta).
    const pending: Array<{ dir: string; rel: string }> = [
      { dir: folder, rel: '' },
    ];
    while (pending.length > 0) {
      const { dir, rel } = pending.pop()!;
      let entries: Dirent[];
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        const full = join(dir, entry.name);
        const relName = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          pending.push({ dir: full, rel: relName });
        } else {
          try {
            const data = await readFile(full);
            const h = createHash('sha256').update(data).digest('hex');
            out.set(relName.toLowerCase(), {
              name: relName,
              hash: h,
              size: data.length,
            });
          } catch {
            continue;
          }
        }
      }
    }
    return out;
  }

  /**
   * Hashes por arquivo de cada pasta e os arquivos cujo conteúdo realmente
   * difere entre elas (arquivos iguais em todas as pastas não entram). Uma
   * única passada de hashes serve ao texto técnico e à visão estruturada.
   */
  private async computeRpoDivergence(distinct: RpoDiscoveredFolder[]): Promise<{
    perFolder: Array<{
      folder: string;
      fallback: boolean;
      hashes: Map<string, { name: string; hash: string; size: number }>;
    }>;
    allKeysCount: number;
    differing: Array<{
      key: string;
      cells: Array<{ folder: string; hash: string | null }>;
    }>;
  }> {
    const perFolder: Array<{
      folder: string;
      fallback: boolean;
      hashes: Map<string, { name: string; hash: string; size: number }>;
    }> = [];
    for (const d of distinct) {
      perFolder.push({
        folder: d.folder,
        fallback: d.fallback,
        hashes: await this.rpoFileHashes(d.folder, d.files),
      });
    }
    const allKeys = new Set<string>();
    for (const pf of perFolder) {
      for (const key of pf.hashes.keys()) {
        allKeys.add(key);
      }
    }
    const differing: Array<{
      key: string;
      cells: Array<{ folder: string; hash: string | null }>;
    }> = [];
    for (const key of [...allKeys].sort()) {
      const unique = new Set(
        perFolder.map(
          (pf) =>
            `${pf.hashes.get(key)?.hash ?? 'AUSENTE'}:${pf.hashes.get(key)?.size ?? -1}`,
        ),
      );
      if (unique.size <= 1) continue; // igual em todas: não é divergência
      differing.push({
        key,
        cells: perFolder.map((pf) => ({
          folder: pf.folder,
          hash: pf.hashes.get(key)?.hash ?? null,
        })),
      });
    }
    return { perFolder, allKeysCount: allKeys.size, differing };
  }

  /**
   * Detalhe por arquivo da divergência em texto, ENXUTO: lista apenas os
   * arquivos cujo conteúdo realmente difere entre as pastas, com hash curto
   * de 8 chars. É o texto técnico (log, pré-checagem, "Detalhes técnicos");
   * o modal de confirmação usa a visão estruturada (`buildRpoDivergence`).
   */
  private formatRpoDivergence(
    distinct: RpoDiscoveredFolder[],
    computed: Awaited<ReturnType<RpoDeployService['computeRpoDivergence']>>,
  ): string {
    const folders = `Pastas: ${distinct
      .map((d) => `"${d.folder}"=${d.hash.slice(0, 8)}`)
      .join(' vs ')}.`;
    if (computed.allKeysCount === 0 || computed.differing.length === 0) {
      return folders;
    }
    return computed.differing
      .map((d) => {
        const cells = d.cells.map(
          (c) => `${c.hash ? c.hash.slice(0, 8) : 'AUSENTE'} "${c.folder}"`,
        );
        return `${d.key}: ${cells.join(' ≠ ')}`;
      })
      .join('; ');
  }

  private async describeRpoDivergence(
    distinct: RpoDiscoveredFolder[],
  ): Promise<string> {
    try {
      return this.formatRpoDivergence(
        distinct,
        await this.computeRpoDivergence(distinct),
      );
    } catch {
      return `Hashes: ${distinct.map((d) => `"${d.folder}"=${d.hash.slice(0, 8)}…`).join(' vs ')}.`;
    }
  }

  /** Nome(s) de serviço dos .ini de uma pasta (fallback: nome da pasta do .ini). */
  private servicesOfInis(cfg: RpoConfig, inis: string[]): string[] {
    const names = new Set<string>();
    for (const raw of inis) {
      const { ini } = parseProdIniEntry(raw);
      const svc = cfg.iniServices?.[ini]?.trim();
      names.add(svc || basename(dirname(ini)));
    }
    return [...names];
  }

  /**
   * Visão estruturada da divergência para o modal de confirmação: o(s)
   * principal(is) (referência, não sobrescrito) e SÓ as pastas que mudam
   * (hash diferente do principal de referência), com os arquivos que diferem.
   */
  private buildRpoDivergence(
    cfg: RpoConfig,
    distinct: RpoDiscoveredFolder[],
    computed: Awaited<ReturnType<RpoDeployService['computeRpoDivergence']>>,
  ): RpoDivergence {
    const norm = (v: string): string => v.trim().toLowerCase();
    const primaryEntries = this.getPrimaryProdInis(cfg).map(norm);
    const isPrincipal = (d: RpoDiscoveredFolder): boolean =>
      d.inis.some((i) => primaryEntries.includes(norm(i)));
    let principals = distinct.filter(isPrincipal);
    if (principals.length === 0 && distinct.length > 0) {
      principals = [distinct[0]];
    }
    // Referência = o primeiro principal na ordem escolhida pelo operador (é o
    // RPO que o deploy copia por cima dos secundários).
    const reference =
      primaryEntries
        .map((e) => principals.find((d) => d.inis.some((i) => norm(i) === e)))
        .find(Boolean) ?? principals[0];
    const hashesOf = (folder: string) =>
      computed.perFolder.find((pf) => pf.folder === folder)?.hashes ??
      new Map<string, { name: string; hash: string; size: number }>();
    const refHashes = reference
      ? hashesOf(reference.folder)
      : new Map<string, { name: string; hash: string; size: number }>();

    const targets: RpoDivergenceTarget[] = [];
    for (const d of distinct) {
      if (principals.includes(d) || !reference) continue;
      if (d.hash === reference.hash) continue; // igual ao principal: nada muda
      const own = hashesOf(d.folder);
      const keys = new Set<string>([...refHashes.keys(), ...own.keys()]);
      const differing: RpoDivergenceTarget['differing'] = [];
      for (const key of [...keys].sort()) {
        const ref = refHashes.get(key);
        const cur = own.get(key);
        if (!ref && !cur) continue;
        const name = (cur ?? ref)?.name ?? key;
        if (!cur) {
          differing.push({ file: name, state: 'ausente' });
        } else if (!ref || ref.hash !== cur.hash || ref.size !== cur.size) {
          differing.push({ file: name, state: 'diferente' });
        }
      }
      if (differing.length === 0) {
        // Pasta comparada inteira (sem arquivo de RPO declarado): sem nome de arquivo.
        differing.push({ file: '(pasta inteira)', state: 'diferente' });
      }
      targets.push({
        folder: d.folder,
        services: this.servicesOfInis(cfg, d.inis),
        differing,
      });
    }
    return {
      principals: principals.map((d) => ({
        folder: d.folder,
        services: this.servicesOfInis(cfg, d.inis),
      })),
      targets,
    };
  }

  private async cloneFolder(source: string, dest: string): Promise<void> {
    await mkdir(dest, { recursive: true });
    await cp(source, dest, { recursive: true, force: true });
  }

  /**
   * Cópia de promoção/atualização: copia os arquivos de RPO efetivos
   * resolvidos por splitSourceAndRpoFiles() (RPO principal + RpoCustom)
   * MAIS todos os demais `*.rpo` irmãos presentes na origem
   * (case-insensitive). Repositórios legítimos referenciados só pelo uso
   * (ex.: `tttm120.rpo`, necessário ao AppServer mas ausente das chaves
   * RpoCustom/SourcePath) precisam viajar junto — copiar só os resolvidos
   * após um `rm -rf` da pasta já apagou repositórios irmãos em produção.
   * Arquivos não-`.rpo` (restos, mortos) continuam ignorados; arquivos
   * pré-existentes no destino permanecem intocados (sem limpeza extra).
   *
   * DISTINÇÃO IMPORTANTE — backups atômicos de segurança (secondaryBackups /
   * restoreSecondaryBackups / backupBase) continuam usando cloneFolder()
   * (pasta INTEGRAL) de propósito: o rollback precisa da cópia fiel completa
   * da pasta para restauração garantida, incluindo qualquer arquivo que o
   * AppServer possa ter criado. Nunca troque os backups por copyRpoFiles().
   *
   * Fallback seguro: quando nenhum nome resolvido existe na origem (lista
   * vazia ou arquivos ausentes — ex.: seção sem RpoCustom legível), usa
   * cloneFolder() integral para nunca entregar um destino vazio/incompleto.
   * Retorna a quantidade de arquivos de RPO copiados (0 no fallback).
   *
   * Verificação pós-cópia obrigatória (assertRpoCopyComplete): o destino
   * precisa conter todo `*.rpo` da origem (nome + tamanho). Divergência é
   * falha alta e ruidosa (throw) — nunca silêncio — e cada fluxo chamador a
   * converte no seu erro bloqueante (failAtomic no deploy, rollback parcial
   * no rollback/realinhamento).
   */
  /**
   * Cópia pública (reaproveitada por Criar Ambiente): copia os arquivos de
   * RPO efetivos mais todos os `*.rpo` irmãos, com fallback integral.
   * Ver `copyRpoFiles`.
   */
  async copyEffectiveRpoFiles(
    source: string,
    dest: string,
    files: string[],
  ): Promise<number> {
    return this.copyRpoFiles(source, dest, files);
  }

  /**
   * Lista os basenames `*.rpo` (case-insensitive) presentes numa pasta.
   * Retorna [] quando a pasta não pode ser listada.
   */
  private listSiblingRpoFiles(folder: string): string[] {
    try {
      return readdirSync(folder).filter((n) =>
        n.toLowerCase().endsWith('.rpo'),
      );
    } catch {
      return [];
    }
  }

  /**
   * Verificação pós-cópia obrigatória: o destino precisa conter todo `*.rpo`
   * da origem (mesmo nome + mesmo tamanho). Divergência lança Error com a
   * mensagem `pasta "<dest>" ficou sem os arquivos A,B` — falha alta e
   * ruidosa, nunca silêncio. Chamadores convertem no seu erro bloqueante
   * (failAtomic no deploy, rollback parcial no rollback/realinhamento).
   */
  private assertRpoCopyComplete(source: string, dest: string): void {
    const expected = this.listSiblingRpoFiles(source);
    const missing: string[] = [];
    for (const name of expected) {
      let srcSize = -1;
      let dstSize = -2;
      try {
        srcSize = statSync(join(source, name)).size;
      } catch {
        continue;
      }
      try {
        dstSize = statSync(join(dest, name)).size;
      } catch {
        dstSize = -2;
      }
      if (dstSize !== srcSize) missing.push(`${name} (${srcSize} bytes)`);
    }
    if (missing.length > 0) {
      throw new Error(
        `cópia de RPO incompleta: pasta "${dest}" ficou sem os arquivos ${missing.join(', ')} (origem "${source}").`,
      );
    }
  }

  private async copyRpoFiles(
    source: string,
    dest: string,
    files: string[],
  ): Promise<number> {
    const seen = new Set<string>();
    const normalized: string[] = [];
    for (const f of files ?? []) {
      const base = basenameOfRpoPath(f).trim();
      if (!base) continue;
      const lower = base.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      normalized.push(base);
    }
    const existing = normalized.filter((f) => existsSync(join(source, f)));
    if (existing.length === 0) {
      if (normalized.length > 0) {
        this.logger.warn(
          `Nenhum arquivo de RPO efetivo encontrado em "${source}" (${normalized.join(', ')}) — fallback para cópia integral da pasta em "${dest}".`,
        );
      } else {
        this.logger.warn(
          `Sem arquivos de RPO resolvidos para "${source}" — fallback para cópia integral da pasta em "${dest}".`,
        );
      }
      await this.cloneFolder(source, dest);
      this.assertRpoCopyComplete(source, dest);
      return 0;
    }
    if (existing.length < normalized.length) {
      const missing = normalized.filter(
        (f) => !existing.some((e) => e.toLowerCase() === f.toLowerCase()),
      );
      this.logger.warn(
        `Arquivos de RPO ausentes em "${source}": ${missing.join(', ')} — copiando só os existentes.`,
      );
    }
    // Irmãos: todo `*.rpo` presente na origem viaja junto, mesmo sem estar
    // nas chaves resolvidas (ex.: tttm120.rpo — repositório legítimo exigido
    // pelo AppServer). Dedup case-insensitive contra os já resolvidos.
    for (const sibling of this.listSiblingRpoFiles(source)) {
      if (!seen.has(sibling.toLowerCase())) {
        seen.add(sibling.toLowerCase());
        existing.push(sibling);
      }
    }
    await mkdir(dest, { recursive: true });
    let copied = 0;
    for (const name of existing) {
      await copyFile(join(source, name), join(dest, name));
      copied++;
    }
    this.logger.log(
      `copiados ${copied} arquivo(s) de RPO de "${source}" para "${dest}" (${existing.join(', ')}).`,
    );
    this.assertRpoCopyComplete(source, dest);
    return copied;
  }

  /**
   * Bytes livres no volume da pasta (sobe até achar uma pasta existente). Usa statfs: a versão anterior
   * comparava "C:\" com o "C:" que o systeminformation devolve e nunca achava o disco (pré-cheque morto).
   */
  private freeBytesOn(folder: string): Promise<number | null> {
    try {
      let current = (folder ?? '').trim();
      while (current && !existsSync(current)) {
        const parent = dirname(current);
        if (parent === current) break;
        current = parent;
      }
      if (!current || !existsSync(current)) return Promise.resolve(null);
      const info = statfsSync(current);
      return Promise.resolve(info.bavail * info.bsize);
    } catch {
      return Promise.resolve(null);
    }
  }

  private driveOf(folder: string): string {
    const m = /^[a-z]:/i.exec(folder.trim());
    return m ? m[0].toUpperCase() : folder.split('\\')[0];
  }

  private async folderSize(folder: string): Promise<number> {
    let total = 0;
    const pending = [folder];
    while (pending.length > 0) {
      const current = pending.pop()!;
      let entries: Dirent[];
      try {
        entries = await readdir(current, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        const full = join(current, entry.name);
        if (entry.isDirectory()) {
          pending.push(full);
        } else {
          try {
            total += (await stat(full)).size;
          } catch {
            /* ignora */
          }
        }
      }
    }
    return total;
  }

  private async connectionsOn(port?: number): Promise<number | null> {
    if (!port) {
      return null;
    }
    try {
      const stdout = await new Promise<string>((resolve, reject) => {
        execFile(
          'netstat.exe',
          ['-ano'],
          { timeout: 20_000, windowsHide: true },
          (error: Error | null, out) =>
            error ? reject(error) : resolve(String(out ?? '')),
        );
      });
      const needle = `:${port} `;
      return stdout
        .split(/\r?\n/)
        .filter((line) => line.includes(needle) && line.includes('ESTABLISHED'))
        .length;
    } catch {
      return null;
    }
  }

  // ------------------------------------------------------------ pre-checks

  /**
   * Leitura estática barata (só INI, sem netstat): BuildKillUsers + ambientes
   * por ini. Usada pelos fluxos de aplicar/agendar, onde a contagem de
   * conexões ativas (netstat, ~20s de timeout por ini) foi removida por custo.
   * Para contagem de conexões em tempo real, use impact() (tela Ambientes).
   */
  private async buildKillUsersInfo(environmentId: string): Promise<{
    buildKillUsers: boolean;
    inis: Array<{ ini: string; environments: string[] }>;
  }> {
    const cfg = this.getConfig(environmentId);
    if (!cfg) {
      return { buildKillUsers: false, inis: [] };
    }
    const inis: Array<{ ini: string; environments: string[] }> = [];
    for (const rawIni of cfg.prodInis) {
      const { ini: iniPath } = parseProdIniEntry(rawIni);
      try {
        const doc = (await IniFile.read(iniPath)).document;
        inis.push({ ini: iniPath, environments: this.envSectionNames(doc) });
      } catch {
        continue;
      }
    }
    let buildKillUsers = false;
    if (cfg.prodInis.length > 0) {
      try {
        const { ini: firstIni } = parseProdIniEntry(cfg.prodInis[0]);
        const doc = (await IniFile.read(firstIni)).document;
        const general = doc['General'] as Record<string, unknown> | undefined;
        if (general && typeof general === 'object') {
          const key = Object.keys(general).find(
            (k) => k.toLowerCase() === 'buildkillusers',
          );
          const value = key ? String(general[key]).trim().toLowerCase() : '';
          buildKillUsers = value === '1' || value === 'true' || value === 'yes';
        }
      } catch {
        /* sem ini legível */
      }
    }
    return { buildKillUsers, inis };
  }

  async impact(environmentId: string): Promise<RpoImpact> {
    const cfg = this.getConfig(environmentId);
    if (!cfg) {
      return { buildKillUsers: false, totalConnections: null, inis: [] };
    }
    const inis: RpoImpactIni[] = [];
    let total: number | null = 0;
    let anyUnavailable = false;
    for (const rawIni of cfg.prodInis) {
      const { ini: iniPath } = parseProdIniEntry(rawIni);
      let doc: IniDocument | null = null;
      try {
        doc = (await IniFile.read(iniPath)).document;
      } catch {
        continue;
      }
      const environments = this.envSectionNames(doc);
      let port: number | undefined;
      for (const name of environments) {
        const p = this.portOf(doc, name);
        if (p) {
          port = p;
          break;
        }
      }
      const connections = await this.connectionsOn(port);
      if (connections === null) {
        anyUnavailable = true;
      } else if (total !== null) {
        total += connections;
      }
      inis.push({ ini: iniPath, port, connections, environments });
    }
    // Se algum ini não pôde ser verificado, total fica null para sinalizar incerteza
    // (mostrar "não foi possível verificar" em vez de 0 falso)
    if (anyUnavailable) total = null;
    // Nota Ponto 1 — investigação License Server / advpls:
    // - License Server descoberto via ProtheusDiscoveryService.discoverSpecial('license', …)
    //   não expõe contagem de licenças em uso via HTTP/API consumível pelo PACA;
    //   seria necessário protocolo proprietário Totvs (não documentado).
    // - TDS-CLI (advpls): ações suportadas são validate/compile e patchValidate/patchApply
    //   — não há ação oficial de consulta de conexões/sessões ativas.
    //   Por isso mantém-se netstat como fonte principal; quando indisponível,
    //   retorna null para exibir "não foi possível verificar" em vez de 0 falso.
    let buildKillUsers = false;
    if (cfg.prodInis.length > 0) {
      try {
        const { ini: firstIni } = parseProdIniEntry(cfg.prodInis[0]);
        const doc = (await IniFile.read(firstIni)).document;
        const general = doc['General'] as Record<string, unknown> | undefined;
        if (general && typeof general === 'object') {
          const key = Object.keys(general).find(
            (k) => k.toLowerCase() === 'buildkillusers',
          );
          const value = key ? String(general[key]).trim().toLowerCase() : '';
          buildKillUsers = value === '1' || value === 'true' || value === 'yes';
        }
      } catch {
        /* sem ini legível */
      }
    }
    return { buildKillUsers, totalConnections: total, inis };
  }

  /**
   * `needsPatchApply=false` (só fontes .prw/.tlpp, compilação): o AppServer NÃO
   * exige `[TDS] AllowApplyPatch` — só patchApply (.ptm/.upd/.pak) exige. Nesse
   * caso a ausência da chave vira aviso, não bloqueio.
   */
  async check(
    environmentId: string,
    needsPatchApply = true,
  ): Promise<RpoCheck> {
    const items: RpoCheckItem[] = [];
    const cfg = this.getConfig(environmentId);
    if (!cfg) {
      return {
        ok: false,
        configured: false,
        items: [
          {
            level: 'block',
            message:
              'Configure o ambiente de compilação (compila, produção, RPO alvo) primeiro.',
          },
        ],
      };
    }
    if (!cfg.advplsPath) {
      const embedded = this.embeddedAdvplsPath;
      if (existsSync(embedded)) {
        items.push({
          level: 'ok',
          message: `Usando o compilador embarcado na instalação (${embedded}).`,
        });
      } else {
        items.push({
          level: 'block',
          message: 'Caminho do compilador não definido.',
        });
      }
    } else if (!existsSync(cfg.advplsPath)) {
      items.push({
        level: 'block',
        message: `Compilador não encontrado em "${cfg.advplsPath}".`,
      });
    }
    if (cfg.prodInis.length === 0) {
      items.push({
        level: 'block',
        message:
          'Nenhum appserver de produção configurado (pelo menos um .ini).',
      });
    }
    if (!cfg.compilaIni) {
      items.push({
        level: 'block',
        message: 'Ini do compila não definido na configuração.',
      });
    } else if (!existsSync(cfg.compilaIni)) {
      items.push({
        level: 'block',
        message: `Ini do compila não encontrado: "${cfg.compilaIni}".`,
      });
    }
    if (cfg.compilaService) {
      const query = await this.sc.query(cfg.compilaService);
      if (!query.found) {
        items.push({
          level: 'block',
          message: `Serviço do compila "${cfg.compilaService}" não encontrado no Windows.`,
        });
      } else if (query.state !== 'RUNNING') {
        // O advpls/TDS conecta num appserver em execução: serviço parado
        // impossibilita a aplicação e precisa ser apontado ANTES de qualquer
        // outra checagem estática (evita diagnóstico enganoso).
        items.push({
          level: 'block',
          message: `Serviço do compila "${cfg.compilaService}" está ${query.state} — inicie o serviço antes de aplicar (o compilador precisa do AppServer no ar).`,
        });
      } else {
        items.push({
          level: 'ok',
          message: `Serviço do compila "${cfg.compilaService}" em execução.`,
        });
      }
    }

    for (const rawIni of cfg.prodInis) {
      const { ini: iniPath, env } = parseProdIniEntry(rawIni);
      try {
        const doc = (await IniFile.read(iniPath)).document;
        let sections = this.sectionsWithFolder(doc);
        if (env) {
          const exact = sections.filter(
            (s) => s.name.toLowerCase() === env.toLowerCase(),
          );
          if (exact.length) sections = exact;
        }
        if (sections.length === 0) {
          items.push({
            level: 'block',
            message: `Nenhuma seção com SourcePath em "${iniPath}"${env ? ` (ambiente ${env})` : ''}.`,
          });
        }
      } catch {
        items.push({
          level: 'block',
          message: `Não foi possível ler "${iniPath}".`,
        });
      }
    }

    if (cfg.compilaIni) {
      try {
        const doc = (await IniFile.read(cfg.compilaIni)).document;
        const tds = doc['TDS'] as Record<string, unknown> | undefined;
        const allowKey = tds
          ? Object.keys(tds).find((k) => k.toLowerCase() === 'allowapplypatch')
          : undefined;
        const allow = allowKey ? String(tds![allowKey]).trim() : '';
        if (!allow || allow === '0' || allow.toLowerCase() === 'false') {
          items.push({
            level: needsPatchApply ? 'block' : 'warn',
            message: needsPatchApply
              ? '[TDS] AllowApplyPatch não liberado no ini do compila (libere a estação/IP ou use "*"). Conectar via TDS/VS Code funciona sem essa chave, mas a APLICAÇÃO de patch é bloqueada pelo AppServer sem ela.'
              : '[TDS] AllowApplyPatch ausente no ini do compila — dispensável para compilar fontes (só patch .ptm/.upd exige).',
          });
        } else {
          items.push({
            level: 'ok',
            message: `[TDS] AllowApplyPatch liberado (${allow}).`,
          });
        }
      } catch {
        items.push({
          level: 'block',
          message: 'Não foi possível ler o ini do compila.',
        });
      }
    }

    // Leitura estática barata (só INI): sem netstat/conexões neste caminho.
    const staticInfo = await this.buildKillUsersInfo(environmentId);
    if (staticInfo.buildKillUsers) {
      items.push({
        level: 'warn',
        message:
          'BuildKillUsers=1 no [General]: o restart encerra TODAS as sessões do AppServer, inclusive de ambientes vizinhos.',
      });
    }
    const primary = staticInfo.inis[0];
    if (primary && primary.environments.length > 1) {
      items.push({
        level: 'warn',
        message: `O AppServer "${primary.ini}" hospeda ${primary.environments.length} ambiente(s) — o restart derruba os vizinhos: ${primary.environments.join(', ')}.`,
      });
    }

    try {
      const prod = await this.resolveProd(cfg);
      const prodFolder = prod[0]?.sections[0]?.folder;
      if (prodFolder) {
        items.push({
          level: 'ok',
          message: `Clonagem ativa: o RPO de produção (${prodFolder}) será espelhado sobre o compila antes de aplicar.`,
        });
        const needed =
          (await this.folderSize(prodFolder)) * 2 + 50 * 1024 * 1024;
        const free = await this.freeBytesOn(prodFolder);
        if (free !== null && free < needed) {
          items.push({
            level: 'block',
            message: `Espaço em disco insuficiente para clone + pasta nova (disponível: ${Math.round(free / 1048576)} MB).`,
          });
        } else if (free !== null) {
          items.push({
            level: 'ok',
            message: `Espaço em disco suficiente (${Math.round(free / 1048576)} MB livres).`,
          });
        }
      }
    } catch (error) {
      items.push({
        level: 'block',
        message: `Falha ao inspecionar RPOs: ${String(error)}`,
      });
    }

    if (cfg.versionsBaseFolder) {
      const folders = await this.principalSourceFolders(cfg);
      if (
        folders.length > 0 &&
        !folders.some(
          (f) =>
            rpoAnchorFolder(f, cfg.versionsBaseFolder) ===
            cfg.versionsBaseFolder,
        )
      ) {
        items.push({
          level: 'warn',
          message: `A "Pasta base das versões" (${cfg.versionsBaseFolder}) não contém o RPO atual do Principal (${folders[0]}) — será ignorada e valerá a regra automática por nome de pasta.`,
        });
      } else if (folders.length > 0) {
        items.push({
          level: 'ok',
          message: `Versões novas nascem em "${cfg.versionsBaseFolder}" (Pasta base das versões).`,
        });
      }
    }

    return {
      ok: !items.some((i) => i.level === 'block'),
      configured: true,
      items,
    };
  }

  // ------------------------------------------------------------ discovery

  /**
   * Descobre automaticamente os caminhos de RPO ativos no ambiente: lê o
   * SourcePath de todos os appserver.ini de produção, deduplica os caminhos
   * distintos e calcula o hash de cada um. Se os RPOs ativos em caminhos
   * distintos (que deveriam estar sincronizados) divergirem, marca divergent.
   */
  async discover(environmentId: string): Promise<RpoDiscovery> {
    const cfg = this.getConfig(environmentId);
    if (!cfg) {
      return {
        ok: false,
        configured: false,
        distinct: [],
        divergent: false,
        items: [
          {
            level: 'block',
            message:
              'Configure o ambiente de compilação (compila, produção, RPO alvo) primeiro.',
          },
        ],
      };
    }
    if (cfg.prodInis.length === 0) {
      return {
        ok: false,
        configured: true,
        distinct: [],
        divergent: false,
        items: [
          {
            level: 'block',
            message:
              'Nenhum appserver de produção configurado (pelo menos um .ini).',
          },
        ],
      };
    }

    const items: RpoCheckItem[] = [];
    const byFolder = new Map<
      string,
      { inis: Set<string>; files: Map<string, string> }
    >();
    for (const rawIni of cfg.prodInis) {
      const { ini: iniPath, env } = parseProdIniEntry(rawIni);
      try {
        const doc = (await IniFile.read(iniPath)).document;
        const all = this.sectionsWithFolder(doc);
        let sections: RpoSectionRef[];
        if (env) {
          // Escopo por ambiente (::ENV) é estrito: seção que não casa vira
          // warn e é ignorada — nunca "todas as seções do ini" em silêncio
          // (isso arrastava ambientes vizinhos, ex. RPO próprio, para a
          // comparação e gerava falso bloqueio de deploy).
          const exact = all.filter(
            (s) => s.name.toLowerCase() === env.toLowerCase(),
          );
          if (exact.length === 0) {
            items.push({
              level: 'warn',
              message: `Entrada de produção "${iniPath}::${env}" não tem seção de ambiente correspondente no .ini — ignorada na verificação de RPOs.`,
            });
            continue;
          }
          sections = exact;
        } else {
          sections = all;
        }
        if (sections.length === 0) {
          items.push({
            level: 'warn',
            message: `Nenhuma seção com SourcePath em "${iniPath}"${env ? ` (ambiente ${env})` : ''}.`,
          });
          continue;
        }
        for (const s of sections) {
          let entry = byFolder.get(s.folder);
          if (!entry) {
            entry = { inis: new Set(), files: new Map() };
            byFolder.set(s.folder, entry);
          }
          entry.inis.add(iniPath + (env ? `::${env}` : ''));
          for (const f of s.rpoFiles ?? []) {
            const base = basenameOfRpoPath(f);
            if (!base) continue;
            const lower = base.toLowerCase();
            if (!entry.files.has(lower)) entry.files.set(lower, base);
          }
        }
      } catch {
        items.push({
          level: 'block',
          message: `Não foi possível ler "${iniPath}".`,
        });
      }
    }

    const distinct: RpoDiscoveredFolder[] = [];
    for (const [folder, entry] of byFolder) {
      const files = [...entry.files.values()].sort((a, b) =>
        a.toLowerCase().localeCompare(b.toLowerCase()),
      );
      const { hash, fallback } = await this.hashEffectiveRpo(
        folder,
        files,
        'discover/producao',
      );
      distinct.push({
        folder,
        hash,
        inis: [...entry.inis],
        files,
        fallback,
      });
    }

    // Divergência REAL por arquivo compartilhado. Só pastas comparáveis
    // (arquivos efetivos declarados E existentes) participam: pasta em
    // fallback ("hash da pasta inteira") mistura restos/backup/RPO com
    // conjunto próprio (cliente real: ambiente AGRO com .rpo de ~1GB) e
    // comparar maçã com laranja bloqueava deploy legítimo. Fallback vira
    // warn — nunca bloqueia sozinho.
    const comparable = distinct.filter((d) => !d.fallback);
    const nonComparable = distinct.filter((d) => d.fallback);
    for (const d of nonComparable) {
      items.push({
        level: 'warn',
        message: `Pasta "${d.folder}" não é comparável: nenhum arquivo de RPO declarado existe nela (hash cobre a pasta inteira, incluindo restos/backup). Tratada como conjunto de RPO próprio e não participa da verificação de sincronia.`,
      });
    }
    const divergentKeys: string[] = [];
    if (comparable.length > 1) {
      const keyInfos = new Map<string, Array<{ hash: string; size: number }>>();
      for (const d of comparable) {
        const hashes = await this.rpoFileHashes(d.folder, d.files);
        for (const [key, info] of hashes) {
          const arr = keyInfos.get(key) ?? [];
          arr.push({ hash: info.hash, size: info.size });
          keyInfos.set(key, arr);
        }
      }
      for (const [key, arr] of keyInfos) {
        if (
          arr.length > 1 &&
          new Set(arr.map((i) => `${i.hash}:${i.size}`)).size > 1
        ) {
          divergentKeys.push(key);
        }
      }
    }
    let divergent: boolean;
    if (distinct.length === 0) {
      divergent = false;
    } else if (comparable.length > 1) {
      divergent = divergentKeys.length > 0;
    } else if (comparable.length === 1) {
      // Uma pasta comparável isolada não tem com quem divergir — as demais
      // (fallback) não podem ser comparadas com segurança.
      divergent = false;
    } else {
      // Nada comparável: mantém o comportamento anterior de comparar o hash
      // agregado das pastas inteiras (mínimo: segurar divergência óbvia).
      divergent =
        distinct.length > 1 && new Set(distinct.map((d) => d.hash)).size > 1;
    }
    let divergence: RpoDivergence | undefined;
    if (distinct.length === 0) {
      items.push({
        level: 'block',
        message: 'Nenhum caminho de RPO detectado nos appservers de produção.',
      });
    } else if (divergent) {
      const anomaly =
        comparable.length > 1
          ? `${divergentKeys.length} arquivo(s) com conteúdo diferente`
          : 'hashes de pastas diferentes';
      let detailText: string;
      try {
        const computed = await this.computeRpoDivergence(distinct);
        detailText = this.formatRpoDivergence(distinct, computed);
        divergence = this.buildRpoDivergence(cfg, distinct, computed);
      } catch {
        detailText = `Hashes: ${distinct.map((d) => `"${d.folder}"=${d.hash.slice(0, 8)}…`).join(' vs ')}.`;
      }
      items.push({
        level: 'block',
        message: `RPOs fora de sincronia: ${anomaly} em ${distinct.length} caminho(s). Com confirmação, os divergentes serão sobrescritos com o RPO do principal (backup temporário só para reverter se o deploy falhar). ${detailText}`,
      });
    } else {
      items.push({
        level: 'ok',
        message: `${distinct.length} caminho(s) distinto(s) de RPO detectado(s), ${divergent ? 'DIVERGENTES' : 'sincronizados entre si'}: ${distinct.map((d) => d.folder).join(' | ')}.`,
      });
    }

    return {
      ok: !items.some((i) => i.level === 'block'),
      configured: true,
      distinct,
      divergent,
      items,
      ...(divergence ? { divergence } : {}),
    };
  }

  /**
   * Ambientes com RPO SEPARADO (cenário 2): seções no escopo do deploy cujo
   * SourcePath (normalizado) é distinto de todas as pastas do Principal.
   * Cenário 1 (tudo compartilhado) retorna []. Reaproveita a mesma resolução
   * de seções do deploy (sufixo ::ENV via resolveProd + selectSections por
   * environmentId) e a mesma normalização de comparação.
   */
  async separateRpoEnvironments(
    environmentId: string,
  ): Promise<RpoSeparateEnvironment[]> {
    const cfg = this.getConfig(environmentId);
    if (!cfg || cfg.prodInis.length === 0) return [];
    let prod: Array<{ ini: string; sections: RpoSectionRef[] }>;
    try {
      prod = await this.resolveProd(cfg);
    } catch {
      return [];
    }
    // Pastas dos Principais (mesma regra do deploy: lista múltipla com
    // fallback ao ::ENV da seleção legada / 1ª entrada, filtro ::ENV por item).
    const primaryFolders = new Set<string>();
    for (const primaryRaw of this.getPrimaryProdInis(cfg).length
      ? this.getPrimaryProdInis(cfg)
      : [cfg.prodInis[0]].filter(Boolean)) {
      const { ini: primaryIni, env: primaryEnv } = parseProdIniEntry(
        primaryRaw ?? '',
      );
      const primaryEntry = prod.find((p) => p.ini === primaryIni) ?? prod[0];
      if (!primaryEntry) continue;
      let pSecs = primaryEntry.sections;
      if (primaryEnv) {
        const exact = pSecs.filter(
          (s) => s.name.toLowerCase() === primaryEnv.toLowerCase(),
        );
        if (exact.length) pSecs = exact;
      }
      // Não filtra por environmentId: o ambiente já foi definido pelo ::ENV no prodInis
      for (const s of pSecs)
        primaryFolders.add(this.normalizeRpoPath(s.folder));
    }
    if (primaryFolders.size === 0) return [];
    const out: RpoSeparateEnvironment[] = [];
    const seen = new Set<string>();
    for (const entry of prod) {
      const sections = entry.sections;
      const svc = cfg.iniServices[entry.ini] ?? '';
      for (const s of sections) {
        const norm = this.normalizeRpoPath(s.folder);
        if (primaryFolders.has(norm)) continue;
        const key = `${entry.ini.toLowerCase()}::${s.name.toLowerCase()}::${norm}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({
          environment: s.name,
          ini: entry.ini,
          folder: s.folder,
          service: svc,
        });
      }
    }
    return out;
  }

  /**
   * Lista unificada de RPOs separados para a confirmação bloqueante:
   * - com stamp: secundários do manifest (mesma derivação do rollback,
   *   incluindo compat com manifests antigos sem secondaryOverwrites);
   * - sem stamp: estado atual dos INIs (fluxos aplicar-agora e agendar).
   */
  async separateRpos(
    environmentId: string,
    stamp?: string,
  ): Promise<RpoSeparateEnvironment[]> {
    const cfg = this.getConfig(environmentId);
    if (!cfg) return [];
    if (stamp) {
      const manifest = await this.loadManifest(environmentId, stamp);
      if (!manifest) return [];
      const secs = await this.resolveEffectiveSecondaries(
        manifest,
        cfg,
        environmentId,
      );
      if (secs.length === 0) return [];
      return this.describeSecondaryFolders(cfg, secs);
    }
    return this.separateRpoEnvironments(environmentId);
  }

  /**
   * Secundários efetivos de um manifest: os registrados em
   * secondaryOverwrites ou, por compat com manifests antigos, derivados da
   * config atual (secundários com SourcePath distinto do principal).
   * Mesma lógica usada pelo rollback — extraída para não duplicar.
   */
  private async resolveEffectiveSecondaries(
    manifest: RpoManifest,
    cfg: RpoConfig,
    environmentId: string,
  ): Promise<Array<{ ini: string; folder: string }>> {
    const effective: Array<{ ini: string; folder: string }> = [
      ...(manifest.secondaryOverwrites ?? []),
    ];
    // Principais naquele stamp: lista múltipla com fallback ao legado único.
    const manifestPrimarySet = new Set(
      [
        ...(manifest.primaryProdInis ?? []),
        ...(manifest.primaryProdIni ? [manifest.primaryProdIni] : []),
      ]
        .map((p) => String(p ?? '').trim())
        .filter(Boolean),
    );
    if (
      effective.length === 0 &&
      manifestPrimarySet.size > 0 &&
      cfg.prodInis.length > 1
    ) {
      // Deriva secundários separados da config atual que NÃO compartilham SourcePath com nenhum principal naquele stamp
      try {
        // Usa distinção atual: verifica quais prodInis atuais têm SourcePath distinto do principal
        for (const rawIni of cfg.prodInis) {
          if (manifestPrimarySet.has(rawIni)) continue;
          const { ini: iniPath, env } = parseProdIniEntry(rawIni);
          try {
            const doc = (await IniFile.read(iniPath)).document;
            let secs = this.sectionsWithFolder(doc);
            if (env) {
              const exact = secs.filter(
                (s) => s.name.toLowerCase() === env.toLowerCase(),
              );
              if (exact.length) secs = exact;
            }
            for (const s of secs) {
              const norm = s.folder.toLowerCase();
              const isPrimary = manifest.newFolders.some(
                (n) => n.oldFolder.toLowerCase() === norm,
              );
              if (!isPrimary) {
                // Secundário separado: será sobrescrito
                if (!effective.some((e) => e.folder.toLowerCase() === norm)) {
                  effective.push({
                    ini: iniPath,
                    folder: s.folder,
                  });
                }
              }
            }
          } catch {
            /* ini ilegível — ignora */
          }
        }
      } catch {
        /* compat best-effort */
      }
    }
    return effective;
  }

  /**
   * Descreve pastas secundárias {ini, folder} como ambientes nomeados para
   * exibição ao operador (resolve o nome da seção pelo SourcePath atual;
   * fallback para o basename da pasta quando o .ini mudou desde o deploy).
   */
  private async describeSecondaryFolders(
    cfg: RpoConfig,
    secs: Array<{ ini: string; folder: string }>,
  ): Promise<RpoSeparateEnvironment[]> {
    const out: RpoSeparateEnvironment[] = [];
    const seen = new Set<string>();
    for (const sec of secs) {
      const svc = cfg.iniServices[sec.ini] ?? '';
      let names: string[] = [];
      try {
        const doc = (await IniFile.read(sec.ini)).document;
        const norm = this.normalizeRpoPath(sec.folder);
        names = this.sectionsWithFolder(doc)
          .filter((s) => this.normalizeRpoPath(s.folder) === norm)
          .map((s) => s.name);
      } catch {
        /* ini ilegível — fallback abaixo */
      }
      if (names.length === 0) names = [basename(sec.folder)];
      for (const name of names) {
        const key = `${sec.ini.toLowerCase()}::${name.toLowerCase()}::${this.normalizeRpoPath(sec.folder)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({
          environment: name,
          ini: sec.ini,
          folder: sec.folder,
          service: svc,
        });
      }
    }
    return out;
  }

  // ------------------------------------------------------- dry-run validation

  /**
   * Uma rodada de validação do dry-run (patchValidate OU compile) contra o
   * compila. Classifica o resultado (ok / outdated-warn / block) e registra
   * o item em blocks/warns/combinedItems com o prefixo do grupo
   * ("Patch: "/"Fontes: " no deploy misto, vazio no fluxo puro).
   */
  private async runDryRunValidation(
    cfg: RpoConfig,
    server: string,
    sectionName: string,
    action: string,
    paths: string[],
    actionLabel: string,
    prefix: string,
    blocks: RpoCheckItem[],
    warns: RpoCheckItem[],
    combinedItems: RpoCheckItem[],
  ): Promise<{
    ok: boolean;
    exitCode: number;
    stdout: string;
    stderr: string;
    isOutdatedWarn: boolean;
    error?: string;
  }> {
    const tag = (msg: string): string => (prefix ? `${prefix}: ${msg}` : msg);
    const result = await this.runAdvplsWithCache(
      cfg,
      server,
      sectionName,
      action,
      paths,
    );
    const output = `${result.stdout}\n${result.stderr}`;
    const isOutdated = /older than RPO|outdated sources/i.test(output);
    if (result.exitCode === 0) {
      return {
        ok: true,
        exitCode: 0,
        stdout: result.stdout,
        stderr: result.stderr,
        isOutdatedWarn: false,
      };
    } else if (isOutdated) {
      const warnMsg = tag(
        'O patch contém fontes/recursos mais antigos que o RPO (outdated/older than RPO). A validação não é bloqueante nesse caso — o patchApply aplicará apenas os recursos novos ou todos se "Aplicar fontes antigas" estiver marcado.',
      );
      const warnItem: RpoCheckItem = { level: 'warn', message: warnMsg };
      warns.push(warnItem);
      combinedItems.push(warnItem);
      return {
        ok: false,
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        isOutdatedWarn: true,
        error: warnMsg,
      };
    } else {
      const timedOut = isTimeoutOutput(output);
      const isConnExhausted = isAllConnectionAttemptsFailed(output);
      const isConnFailure = isConnectionFailureOutput(output);
      const codeStr = formatExitCode(result.exitCode);
      let msg: string;
      if (timedOut) {
        msg = tag(
          `${actionLabel} interrompido: processo interrompido por tempo limite (após ${Math.round(ADVPLS_TIMEOUT_MS / 60000)} min) — saída parcial: ${output.trim().slice(0, 800) || 'sem saída'}`,
        );
      } else if (
        isConnExhausted ||
        (isConnFailure && toSignedExitCode(result.exitCode) === -1)
      ) {
        msg = tag(FRIENDLY_CONNECTION_MSG);
      } else {
        msg = tag(
          `${actionLabel} falhou (exit code ${codeStr}): ${output.trim().slice(0, 800) || 'sem saída'}`,
        );
      }
      const blockItem: RpoCheckItem = { level: 'block', message: msg };
      blocks.push(blockItem);
      combinedItems.push(blockItem);
      return {
        ok: false,
        exitCode: toSignedExitCode(result.exitCode),
        stdout: result.stdout,
        stderr: result.stderr,
        isOutdatedWarn: false,
        error: msg,
      };
    }
  }

  async dryRun(
    environmentId: string,
    patchPaths: string[],
  ): Promise<{
    ok: boolean;
    configured: boolean;
    items: RpoCheckItem[];
    blocks: RpoCheckItem[];
    warns: RpoCheckItem[];
    check: RpoCheck;
    discovery: RpoDiscovery;
    separateRpos: RpoSeparateEnvironment[];
    patchValidate?: {
      ok: boolean;
      exitCode: number;
      stdout: string;
      stderr: string;
      isOutdatedWarn: boolean;
      error?: string;
    };
  }> {
    const cfg = this.getConfig(environmentId);
    if (!cfg) {
      const items: RpoCheckItem[] = [
        {
          level: 'block',
          message:
            'Configure o ambiente de compilação (compila, produção, RPO alvo) primeiro.',
        },
      ];
      return {
        ok: false,
        configured: false,
        items,
        blocks: items,
        warns: [],
        check: { ok: false, configured: false, items },
        discovery: {
          ok: false,
          configured: false,
          distinct: [],
          divergent: false,
          items,
        },
        separateRpos: [],
      };
    }

    let dryNeedsPatchApply = true;
    try {
      const paths = Array.isArray(patchPaths)
        ? patchPaths.filter((p) => p?.trim())
        : [];
      if (paths.length > 0) {
        dryNeedsPatchApply = this.normalizePatchFiles(paths).type !== 'source';
      }
    } catch {
      dryNeedsPatchApply = true;
    }
    const check = await this.check(environmentId, dryNeedsPatchApply);
    const discovery = await this.discover(environmentId);
    // RPOs separados (cenário 2) para a confirmação bloqueante do agendamento.
    let separateRpos: RpoSeparateEnvironment[] = [];
    try {
      separateRpos = await this.separateRpoEnvironments(environmentId);
    } catch {
      separateRpos = [];
    }
    const combinedItems: RpoCheckItem[] = [
      ...check.items,
      ...discovery.items.filter(
        (d) => !check.items.some((c) => c.message === d.message),
      ),
    ];
    const blocks: RpoCheckItem[] = combinedItems.filter(
      (i) => i.level === 'block',
    );
    const warns: RpoCheckItem[] = combinedItems.filter(
      (i) => i.level === 'warn',
    );

    let patchValidate: RpoDeployService['dryRun'] extends (
      ...args: unknown[]
    ) => Promise<infer R>
      ? R extends { patchValidate?: infer P }
        ? P
        : never
      : never = undefined as unknown as never;

    const normalizedPaths: string[] = Array.isArray(patchPaths)
      ? patchPaths.filter((p) => p?.trim())
      : [];

    if (normalizedPaths.length > 0) {
      for (const p of normalizedPaths) {
        if (!existsSync(p)) {
          const msg = `Arquivo não encontrado: "${p}"`;
          const item: RpoCheckItem = { level: 'block', message: msg };
          blocks.push(item);
          combinedItems.push(item);
          patchValidate = {
            ok: false,
            exitCode: -1,
            stdout: '',
            stderr: msg,
            isOutdatedWarn: false,
            error: msg,
          };
          return {
            ok: false,
            configured: true,
            items: combinedItems,
            blocks,
            warns,
            check,
            discovery,
            separateRpos,
            patchValidate: patchValidate,
          };
        }
      }
      try {
        const actions = this.resolvePatchActions(cfg, normalizedPaths);
        const compila = await this.resolveCompila(cfg);
        const server = await this.resolveCompilaServer(cfg);
        let mixed: { patchFiles: string[]; sourceFiles: string[] } | null =
          null;
        try {
          const n = this.normalizePatchFiles(normalizedPaths);
          if (n.type === 'mixed') {
            mixed = { patchFiles: n.patchFiles, sourceFiles: n.sourceFiles };
          }
        } catch {
          mixed = null;
        }
        if (mixed) {
          // Deploy misto: valida os dois grupos (patch + fontes).
          const patchRes = await this.runDryRunValidation(
            cfg,
            server,
            compila.sectionName,
            'patchValidate',
            mixed.patchFiles,
            'patchValidate',
            'Patch',
            blocks,
            warns,
            combinedItems,
          );
          const sourceAction = cfg.validateAction || 'compile';
          const sourceRes = await this.runDryRunValidation(
            cfg,
            server,
            compila.sectionName,
            sourceAction,
            mixed.sourceFiles,
            sourceAction,
            'Fontes',
            blocks,
            warns,
            combinedItems,
          );
          // Reflete a pior: falha bloqueante > outdated-warn > ok; empate fica com a última.
          const rank = (r: { ok: boolean; isOutdatedWarn: boolean }): number =>
            !r.ok && !r.isOutdatedWarn ? 2 : !r.ok ? 1 : 0;
          patchValidate =
            rank(sourceRes) >= rank(patchRes) ? sourceRes : patchRes;
        } else {
          patchValidate = await this.runDryRunValidation(
            cfg,
            server,
            compila.sectionName,
            actions.validate,
            normalizedPaths,
            'patchValidate',
            '',
            blocks,
            warns,
            combinedItems,
          );
        }
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const blockItem: RpoCheckItem = { level: 'block', message: msg };
        blocks.push(blockItem);
        combinedItems.push(blockItem);
        patchValidate = {
          ok: false,
          exitCode: -1,
          stdout: '',
          stderr: msg,
          isOutdatedWarn: false,
          error: msg,
        };
      }
    }

    const isOutdatedOnly =
      patchValidate &&
      (patchValidate as unknown as { isOutdatedWarn: boolean })
        .isOutdatedWarn === true;
    const hasBlockingPatchError =
      patchValidate &&
      !(patchValidate as unknown as { ok: boolean }).ok &&
      !isOutdatedOnly;

    const ok = blocks.length === 0 && !hasBlockingPatchError;

    return {
      ok,
      configured: true,
      items: combinedItems,
      blocks,
      warns,
      check,
      discovery,
      separateRpos,
      patchValidate: patchValidate as unknown as
        | {
            ok: boolean;
            exitCode: number;
            stdout: string;
            stderr: string;
            isOutdatedWarn: boolean;
            error?: string;
          }
        | undefined,
    };
  }

  // ------------------------------------------------------------ resolution

  private async resolveCompila(cfg: RpoConfig): Promise<{
    ini: string;
    folder: string;
    sectionName: string;
    rpoFiles: string[];
  }> {
    if (!cfg.compilaIni) {
      throw new Error('Configure o caminho do ini do compila.');
    }
    if (!existsSync(cfg.compilaIni)) {
      throw new Error(`Ini do compila não encontrado: "${cfg.compilaIni}".`);
    }
    const file = await IniFile.read(cfg.compilaIni);
    const sections = this.sectionsWithFolder(file.document);
    if (sections.length === 0) {
      throw new Error(
        `Nenhuma seção com SourcePath no ini do compila "${cfg.compilaIni}".`,
      );
    }
    // Prioridade 1: ambiente explicitamente escolhido na configuração (novo campo compilaEnvironment)
    const explicit = cfg.compilaEnvironment?.trim();
    if (explicit) {
      const matched = sections.find(
        (s) => s.name.toLowerCase() === explicit.toLowerCase(),
      );
      if (matched) {
        return {
          ini: cfg.compilaIni,
          folder: matched.folder,
          sectionName: matched.name,
          rpoFiles: matched.rpoFiles,
        };
      }
      this.logger.warn(
        `Ini do compila "${cfg.compilaIni}" não contém a seção ambiente "${explicit}" configurada (${sections.map((s) => s.name).join(', ')}); tentando fallback App_Environment/primeira seção.`,
      );
    }
    if (sections.length === 1) {
      return {
        ini: cfg.compilaIni,
        folder: sections[0].folder,
        sectionName: sections[0].name,
        rpoFiles: sections[0].rpoFiles,
      };
    }
    const appEnv = file.get('General', 'App_Environment')?.trim();
    if (appEnv) {
      const matched = sections.find(
        (s) => s.name.toLowerCase() === appEnv.toLowerCase(),
      );
      if (matched) {
        return {
          ini: cfg.compilaIni,
          folder: matched.folder,
          sectionName: matched.name,
          rpoFiles: matched.rpoFiles,
        };
      }
      this.logger.warn(
        `Ini do compila "${cfg.compilaIni}" tem ${sections.length} seções com SourcePath, mas [GENERAL] App_Environment="${appEnv}" não corresponde a nenhuma delas (${sections.map((s) => s.name).join(', ')}); usando "${sections[0].name}".`,
      );
    } else {
      this.logger.warn(
        `Ini do compila "${cfg.compilaIni}" tem ${sections.length} seções com SourcePath e nenhum [GENERAL] App_Environment definido; usando "${sections[0].name}" (${sections.map((s) => s.name).join(', ')}).`,
      );
    }
    const first = sections[0];
    return {
      ini: cfg.compilaIni,
      folder: first.folder,
      sectionName: first.name,
      rpoFiles: first.rpoFiles,
    };
  }

  private async resolveProd(
    cfg: RpoConfig,
  ): Promise<Array<{ ini: string; sections: RpoSectionRef[] }>> {
    const results: Array<{ ini: string; sections: RpoSectionRef[] }> = [];
    for (const rawIni of cfg.prodInis) {
      const { ini: iniPath, env } = parseProdIniEntry(rawIni);
      const file = await IniFile.read(iniPath);
      let sections = this.sectionsWithFolder(file.document);
      if (env) {
        const exact = sections.filter(
          (s) => s.name.toLowerCase() === env.toLowerCase(),
        );
        if (exact.length) sections = exact;
      }
      // Filtra seções cuja pasta de RPO não existe (evita erro silencioso)
      const validSections: RpoSectionRef[] = [];
      for (const s of sections) {
        if (existsSync(s.folder)) validSections.push(s);
        else
          this.logger.warn(
            `Seção "${s.name}" (${iniPath}) ignorada: pasta de RPO não existe (${s.folder})`,
          );
      }
      if (validSections.length === 0) {
        this.logger.warn(
          `Arquivo ${iniPath} não tem seções com pasta de RPO válida.`,
        );
        continue;
      }
      results.push({
        ini: iniPath,
        sections: validSections,
      });
    }
    if (results.length === 0 || results[0].sections.length === 0) {
      throw new Error('Nenhum appserver de produção com RPO configurado.');
    }
    return results;
  }

  private selectSections(
    sections: RpoSectionRef[],
    environmentId: string,
  ): RpoSectionRef[] {
    const exact = sections.filter(
      (s) => s.name.toLowerCase() === environmentId.toLowerCase(),
    );
    if (exact.length > 0) {
      return exact;
    }
    this.logger.warn(
      `Nenhuma seção com o nome do ambiente "${environmentId}" no ini; usando todas as seções com RPO.`,
    );
    return sections;
  }

  // --------------------------------------------------------------- scripts

  buildScript(
    cfg: RpoConfig,
    action: string,
    server: string,
    environmentName: string,
    patchPaths: string[],
    buildOverride?: string,
    secureOverride?: string,
  ): string {
    const [host, rawPort] = server.split(':');
    const port = rawPort || '1234';
    const build = (buildOverride ?? 'AUTO').trim() || 'AUTO';
    const secure = (secureOverride ?? '0').trim() || '0';
    const lines = [
      // Parâmetros gerais do TDS-CLI: exibe no console (stdout, que o PACA
      // transmite em tempo real para a "Saída do deploy") as mesmas mensagens
      // [LOG]/[INFO]/[WARN] que a extensão TDS do VS Code mostra.
      'showConsoleOutput=true',
      '',
      '[authentication]',
      'action=authentication',
      `server=${host}`,
      `port=${port}`,
      `secure=${secure}`,
      `build=${build}`,
      `environment=${environmentName}`,
      `user=${cfg.tdsUser || ''}`,
      `psw=${cfg.tdsPsw || ''}`,
      '',
    ];
    if (action === 'auth') {
      // Apenas a seção [authentication] já montada acima: valida credenciais
      // sem tocar em nenhum serviço (usado antes de parar/subir o compila).
    } else if (action === 'compile' || action === 'recompile') {
      const normalized = this.normalizePatchFiles(patchPaths);
      // Fluxo misto passa só os fontes aqui (type 'source'); o relaxamento
      // para 'mixed' é defesa: usa só os fontes do grupo.
      if (normalized.type !== 'source' && normalized.type !== 'mixed') {
        throw new Error(
          'Ação compile espera arquivos de fonte, não patch pronto.',
        );
      }
      const sources =
        normalized.type === 'mixed' ? normalized.sourceFiles : normalized.files;
      if (sources.length === 0) {
        throw new Error('Nenhum fonte válido informado.');
      }
      const linesForCompile = [
        '[compile]',
        `action=${action}`,
        `program=${sources.join(',')}`,
        'recompile=T',
      ];
      if (cfg.includesDir?.trim()) {
        linesForCompile.push(
          `includes=${cfg.includesDir.trim().replace(/\\/g, '/')}`,
        );
      }
      lines.push(...linesForCompile);
    } else if (action === 'deleteProg') {
      // Remoção de fontes do RPO: `patchPaths` carrega os NOMES (não arquivos).
      const names = patchPaths.map((n) => n.trim()).filter(Boolean);
      if (names.length === 0) {
        throw new Error('Nenhum fonte informado para remoção.');
      }
      lines.push(
        '[deleteProg]',
        'action=deleteProg',
        `program=${names.join(',')}`,
      );
    } else if (action === 'defragRPO') {
      // Desfragmentação do RPO: sem parâmetros (só autenticação acima).
      lines.push('[defragRPO]', 'action=defragRPO');
    } else {
      const normalized = this.normalizePatchFiles(patchPaths);
      // Fluxo misto passa só os patches aqui (type 'patch'); o relaxamento
      // para 'mixed' é defesa: usa o primeiro patch do grupo.
      if (normalized.type !== 'patch' && normalized.type !== 'mixed') {
        throw new Error(
          'Ação de patch espera arquivo .ptm/.upd/.pak, não fontes avulsas.',
        );
      }
      const patchFile =
        normalized.type === 'mixed'
          ? normalized.patchFiles[0]
          : normalized.files[0];
      const applyOld = cfg.applyOldProgram ? ['applyOldProgram=True'] : [];
      lines.push(
        `[${action}]`,
        `action=${action}`,
        `patchFile=${patchFile}`,
        'localPatch=True',
        ...applyOld,
      );
    }
    return lines.join('\r\n');
  }

  private listPatchSources(patchPath: string): string[] {
    const extensions = ['.prw', '.prx', '.ch', '.apo', '.tlpp'];
    try {
      const entries = readdirSync(patchPath, { withFileTypes: true });
      const files = entries
        .filter(
          (e) =>
            e.isFile() &&
            extensions.some((ext) => e.name.toLowerCase().endsWith(ext)),
        )
        .map((e) => join(patchPath, e.name));
      return files;
    } catch {
      return [patchPath];
    }
  }

  /**
   * Valida e normaliza uma lista de arquivos de patch/fonte.
   * Retorna { type: 'patch' | 'source' | 'mixed', files, patchFiles, sourceFiles }
   * 'mixed' = patch pronto (.ptm/.upd/.pak) + fontes (.prw/.tlpp/etc) no mesmo
   * deploy: o patch é validado/aplicado via patchValidate/patchApply e os
   * fontes via compile, com uma única promoção no final.
   */
  private normalizePatchFiles(patchPaths: string[]): {
    type: 'patch' | 'source' | 'mixed';
    files: string[];
    patchFiles: string[];
    sourceFiles: string[];
  } {
    if (!patchPaths || patchPaths.length === 0) {
      throw new Error('Nenhum arquivo informado.');
    }

    const sourceExts = ['.prw', '.prx', '.ch', '.apo', '.tlpp'];
    const patchExts = ['.ptm', '.upd', '.pak'];

    let hasSource = false;
    let hasPatch = false;
    const validFiles: string[] = [];
    const patchFiles: string[] = [];
    const sourceFiles: string[] = [];

    for (const p of patchPaths) {
      if (!existsSync(p)) {
        throw new Error(`Arquivo não encontrado: "${p}"`);
      }
      // Diretório (usado nos testes como pasta de patch): trata como patch
      try {
        const st = statSync(p);
        if (st.isDirectory()) {
          const target = this.resolvePatchTarget(p);
          if (target) {
            hasPatch = true;
            validFiles.push(target);
            patchFiles.push(target);
            continue;
          }
          const sources = this.listPatchSources(p);
          if (sources.length && sources[0] !== p) {
            hasSource = true;
            validFiles.push(...sources);
            sourceFiles.push(...sources);
            continue;
          }
          // diretório sem .ptm nem fontes válidas
          try {
            const entries = readdirSync(p);
            if (entries.length > 0) {
              // contém arquivos mas nenhum válido (ex.: nada.txt) -> trata como fonte vazia para falhar com "Nenhum fonte"
              hasSource = true;
              continue;
            }
          } catch {}
          // pasta vazia — compatibilidade com testes antigos que usam pasta "patch" vazia
          hasPatch = true;
          validFiles.push(p);
          continue;
        }
      } catch {}
      const lower = p.toLowerCase();
      const isSource = sourceExts.some((ext) => lower.endsWith(ext));
      const isPatch = patchExts.some((ext) => lower.endsWith(ext));

      if (isSource) hasSource = true;
      if (isPatch) hasPatch = true;

      if (!isSource && !isPatch) {
        // Se não é fonte nem patch conhecido, trata como source (fallback)
        hasSource = true;
      }
      validFiles.push(p);
      if (isPatch) patchFiles.push(p);
      else sourceFiles.push(p);
    }

    const type: 'patch' | 'source' | 'mixed' =
      hasSource && hasPatch ? 'mixed' : hasPatch ? 'patch' : 'source';

    return {
      type,
      files: validFiles,
      patchFiles: type === 'source' ? [] : patchFiles,
      sourceFiles: type === 'patch' ? [] : sourceFiles,
    };
  }

  // Patch da TOTVS é um arquivo .ptm/.upd/.pak: a validação/aplicação usam as
  // ações patchValidate/patchApply do TDS-CLI (com patchFile=), NÃO a ação
  // compile (que espera fontes e exige program OU programList).
  private isPatchFile(patchPath: string): boolean {
    return /\.(ptm|upd|pak)$/i.test(patchPath);
  }

  // O usuário pode selecionar o arquivo de patch ou a PASTA do pacote de
  // correção (que contém o .ptm/.upd/.pak dentro). Retorna o caminho do
  // arquivo de patch efetivo, ou undefined se não houver.
  private resolvePatchTarget(patchPath: string): string | undefined {
    if (this.isPatchFile(patchPath)) {
      return patchPath;
    }
    try {
      const entries = readdirSync(patchPath, { withFileTypes: true });
      const patches = entries
        .filter((e) => e.isFile() && /\.(ptm|upd|pak)$/i.test(e.name))
        .map((e) => join(patchPath, e.name));
      return patches.sort((a, b) => b.length - a.length)[0];
    } catch {
      return undefined;
    }
  }

  private resolvePatchActions(
    cfg: RpoConfig,
    patchPaths: string[],
  ): { validate: string; apply: string } {
    const normalized = this.normalizePatchFiles(patchPaths);
    if (normalized.type === 'patch' || normalized.type === 'mixed') {
      return { validate: 'patchValidate', apply: 'patchApply' };
    }
    return {
      validate: cfg.validateAction || 'compile',
      apply: cfg.applyAction || 'compile',
    };
  }

  private async writeCp1252(path: string, content: string): Promise<void> {
    await writeFile(path, iconv.encode(content, 'cp1252'));
  }

  private async runAdvpls(
    cfg: RpoConfig,
    scriptContent: string,
    onOutput?: (chunk: string) => void,
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const dir = join(pacaConfig.dataDir, 'advpls-scripts');
    await mkdir(dir, { recursive: true });
    const scriptFile = join(
      dir,
      `advpls-${Date.now()}${Math.floor(Math.random() * 1000)}${SCRIPT_EXT}`,
    );
    await this.writeCp1252(scriptFile, scriptContent);
    try {
      const template = (cfg.advplsArgs || DEFAULT_ADVPLS_ARGS).trim();
      const args = template
        .split(/\s+/)
        .map((part) => part.replace('{script}', scriptFile));
      this.logger.log(
        `Executando advpls: "${this.resolveAdvplsPath(cfg)}" ${args.join(' ')}`,
      );
      const result = await this.runner(
        this.resolveAdvplsPath(cfg),
        args,
        onOutput,
      );
      return {
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
      };
    } finally {
      void rm(scriptFile, { force: true }).catch(() => undefined);
    }
  }

  // ---------------------------------------------------------- advpls cache

  private advplsCacheKey(cfg: RpoConfig, server: string): string {
    const svc = cfg.compilaService?.trim();
    if (svc) return `advpls.cache.${svc}`;
    const safe = server.replace(/[^a-zA-Z0-9]/g, '_');
    return `advpls.cache.${safe}`;
  }

  private getCachedAdvplsConnection(
    cfg: RpoConfig,
    server: string,
  ): { build: string; secure: string } | null {
    const key = this.advplsCacheKey(cfg, server);
    const raw = this.settings.get(key);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as { build?: unknown; secure?: unknown };
      const build = typeof parsed.build === 'string' ? parsed.build.trim() : '';
      const secure =
        typeof parsed.secure === 'string' ? parsed.secure.trim() : '';
      if (!build || (secure !== '0' && secure !== '1')) return null;
      return { build, secure };
    } catch {
      return null;
    }
  }

  private setCachedAdvplsConnection(
    cfg: RpoConfig,
    server: string,
    build: string,
    secure: string,
  ): void {
    const key = this.advplsCacheKey(cfg, server);
    this.settings.set(
      key,
      JSON.stringify({ build, secure, updatedAt: new Date().toISOString() }),
    );
    this.logger.log(
      `Cache advpls salvo ${key}: build=${build} secure=${secure}`,
    );
  }

  private clearCachedAdvplsConnection(cfg: RpoConfig, server: string): void {
    const key = this.advplsCacheKey(cfg, server);
    this.settings.set(key, '');
  }

  /**
   * O TDS-CLI aplica/valida UM patch por chamada (`patchFile=`): com vários .ptm, só o primeiro era processado
   * e o painel dizia "aplicado". Aqui cada patch roda em sequência, na ordem escolhida.
   * Validação: patch "mais antigo que o RPO" não bloqueia (como antes); qualquer outra falha para na hora e
   * devolve só a saída do patch que falhou (a classificação do erro não mistura saídas).
   */
  private async runAdvplsWithCache(
    cfg: RpoConfig,
    server: string,
    environmentName: string,
    action: string,
    patchPaths: string[],
    onOutput?: (chunk: string) => void,
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const isPatchAction = action === 'patchValidate' || action === 'patchApply';
    if (!isPatchAction || patchPaths.length <= 1) {
      return this.runAdvplsOnce(
        cfg,
        server,
        environmentName,
        action,
        patchPaths,
        onOutput,
      );
    }
    const outdatedRe = /older than RPO|outdated sources/i;
    let stdout = '';
    let stderr = '';
    let outdatedExit: number | null = null;
    for (let i = 0; i < patchPaths.length; i++) {
      const label = `[patch ${i + 1}/${patchPaths.length}] ${basename(patchPaths[i])}`;
      onOutput?.(`\n=== ${label} (${action}) ===\n`);
      const r = await this.runAdvplsOnce(
        cfg,
        server,
        environmentName,
        action,
        [patchPaths[i]],
        onOutput,
      );
      if (r.exitCode !== 0) {
        const out = `${r.stdout}
${r.stderr}`;
        if (action === 'patchValidate' && outdatedRe.test(out)) {
          outdatedExit ??= r.exitCode;
        } else {
          return r;
        }
      }
      stdout += `\n=== ${label} ===\n${r.stdout}`;
      stderr += r.stderr;
    }
    return { exitCode: outdatedExit ?? 0, stdout, stderr };
  }

  private async runAdvplsOnce(
    cfg: RpoConfig,
    server: string,
    environmentName: string,
    action: string,
    patchPaths: string[],
    onOutput?: (chunk: string) => void,
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const cached = this.getCachedAdvplsConnection(cfg, server);
    if (cached) {
      const scriptCached = this.buildScript(
        cfg,
        action,
        server,
        environmentName,
        patchPaths,
        cached.build,
        cached.secure,
      );
      this.logger.log(
        `advpls cache hit ${cached.build} secure=${cached.secure} -> tentando caminho rápido`,
      );
      const start = Date.now();
      const result = await this.runAdvpls(cfg, scriptCached, onOutput);
      const elapsed = Date.now() - start;
      if (result.exitCode === 0) {
        this.logger.log(
          `advpls cache hit OK (${elapsed}ms) build=${cached.build} secure=${cached.secure}`,
        );
        return result;
      }
      const out = `${result.stdout}\n${result.stderr}`;
      const isConn = isConnectionFailureOutput(out);
      const isExhausted = isAllConnectionAttemptsFailed(out);
      if (!isConn && !isExhausted) {
        this.logger.log(
          `advpls cache hit falhou por motivo não-conexão (exit ${formatExitCode(result.exitCode)}), sem fallback`,
        );
        return result;
      }
      this.logger.warn(
        `advpls cache desatualizado ou conexão falhou (exit ${formatExitCode(result.exitCode)}, ${elapsed}ms), caindo para AUTO...`,
      );
    } else {
      this.logger.log('advpls cache miss -> negociação AUTO');
    }
    const scriptAuto = this.buildScript(
      cfg,
      action,
      server,
      environmentName,
      patchPaths,
      'AUTO',
      '0',
    );
    const startAuto = Date.now();
    const resultAuto = await this.runAdvpls(cfg, scriptAuto, onOutput);
    const elapsedAuto = Date.now() - startAuto;
    if (resultAuto.exitCode === 0) {
      const detected = parseDetectedBuild(
        `${resultAuto.stdout}\n${resultAuto.stderr}`,
      );
      if (detected) {
        this.setCachedAdvplsConnection(
          cfg,
          server,
          detected.build,
          detected.secure,
        );
        this.logger.log(
          `advpls cache atualizado via AUTO (${elapsedAuto}ms): ${detected.build} secure=${detected.secure}`,
        );
      } else {
        this.logger.log(
          `advpls AUTO OK mas sem linha de detecção de build (${elapsedAuto}ms)`,
        );
      }
    } else {
      this.logger.warn(
        `advpls AUTO falhou (exit ${formatExitCode(resultAuto.exitCode)}, ${elapsedAuto}ms)`,
      );
    }
    return resultAuto;
  }

  // ---------------------------------------------------------------- ini io

  private rewriteIniValue(
    content: string,
    targets: Array<{ name: string; folder: string }>,
  ): {
    changed: boolean;
    changedSource: boolean;
    content: string;
    expected: IniExpectedKey[];
  } {
    const wanted = new Map(
      targets.map((t) => [t.name.toLowerCase(), t.folder]),
    );
    const eol = dominantEol(content);
    const lines = content.split(/\r?\n/);
    let current = '';
    let changedSource = false;
    let changed = false;
    // Captura o nome do arquivo RpoCustom de cada seção alvo ANTES de reescrever:
    // o RpoCustom deve "andar junto" com o SourcePath (mesmo diretório).
    const rpocustomFile = new Map<string, string>();
    const sectionLabel = new Map<string, string>();
    for (const line of lines) {
      const header = /^\s*\[(.+)\]\s*$/.exec(line);
      if (header) {
        current = header[1].trim().toLowerCase();
        if (wanted.has(current) && !sectionLabel.has(current)) {
          sectionLabel.set(current, header[1].trim());
        }
        continue;
      }
      if (wanted.has(current)) {
        const m = /^\s*rpocustom\s*=\s*(.*)$/i.exec(line);
        if (m) {
          const file = basename(m[1].trim());
          if (file) {
            rpocustomFile.set(current, file);
          }
        }
      }
    }
    const srcRe = /^(\s*sourcepath\s*=\s*)(.*)$/i;
    const rpoRe = /^(\s*rpocustom\s*=\s*)(.*)$/i;
    const rewrittenRpo = new Set<string>();
    const output = lines.map((line) => {
      const header = /^\s*\[(.+)\]\s*$/.exec(line);
      if (header) {
        current = header[1].trim().toLowerCase();
        return line;
      }
      const folder = wanted.get(current);
      if (folder === undefined) {
        return line;
      }
      const src = srcRe.exec(line);
      if (src) {
        changed = true;
        changedSource = true;
        return `${src[1]}${folder}`;
      }
      const rpo = rpoRe.exec(line);
      const customFile = rpocustomFile.get(current);
      if (rpo && customFile) {
        changed = true;
        rewrittenRpo.add(current);
        return `${rpo[1]}${join(folder, customFile)}`;
      }
      return line;
    });
    const expected: IniExpectedKey[] = [];
    for (const [lower, folder] of wanted) {
      const label =
        sectionLabel.get(lower) ??
        targets.find((t) => t.name.toLowerCase() === lower)?.name ??
        lower;
      expected.push({ section: label, key: 'SourcePath', value: folder });
      const customFile = rpocustomFile.get(lower);
      if (customFile && rewrittenRpo.has(lower)) {
        expected.push({
          section: label,
          key: 'RpoCustom',
          value: join(folder, customFile),
        });
      }
    }
    return {
      changed,
      // sucesso exige pelo menos um SourcePath reescrito (é o que descobre a seção)
      changedSource,
      content: changed ? output.join(eol) : content,
      expected,
    };
  }

  private async rewriteIniAtomic(
    iniPath: string,
    targets: Array<{ name: string; folder: string }>,
  ): Promise<boolean> {
    // Ciclo completo dentro do lock (leitura → backup → escrita).
    return withIniLock(iniPath, async () => {
      const originalBuffer = await readFile(iniPath);
      const original = iconv.decode(originalBuffer, 'cp1252');
      const result = this.rewriteIniValue(original, targets);
      if (!result.changedSource) {
        this.logger.warn(
          `Nenhuma linha sourcepath= encontrada nas seções alvo de "${iniPath}".`,
        );
        return false;
      }
      await backupIniFile(iniPath, originalBuffer, {
        logger: this.logger,
      });
      await writeIniAtomic({
        fullPath: iniPath,
        content: result.content,
        originalBuffer,
        expectKeys: result.expected,
        logger: this.logger,
      });
      this.logger.log(
        `"${iniPath}" reescrito: ${targets.length} seção(ões) apontando para "${targets[0].folder}".`,
      );
      return true;
    });
  }

  // ---------------------------------------------------------------- deploy

  async deploy(
    environmentId: string,
    patchPaths: string | string[],
    actor = 'web-ui',
    options: RpoDeployOptions = {},
  ): Promise<RpoDeployResult> {
    const normalizedPaths: string[] = Array.isArray(patchPaths)
      ? patchPaths
      : typeof patchPaths === 'string' && patchPaths
        ? [patchPaths]
        : [];
    if (!this.acquireLock(environmentId, 'deploy', actor)) {
      return {
        ok: false,
        error: `Já existe uma operação de RPO em andamento para "${environmentId}". Aguarde a conclusão antes de tentar novamente.`,
      };
    }
    let result: RpoDeployResult | undefined;
    let lockStamp: string | null = null;
    try {
      result = await this.withStuckPolicy(environmentId, actor, () =>
        this.deployLocked(environmentId, normalizedPaths, actor, options),
      );
      // deployLocked já definiu stamp interno quando possível; para casos de
      // falha antes de criar stamp, lockStamp permanece null — ainda armazena.
      lockStamp = (result as unknown as { stamp?: string })?.stamp ?? null;
      // Se deployLocked retornou erro com check mas sem log de arquivo (fallback),
      // tenta inferir stamp do último log criado.
      if (!lockStamp && result && !result.ok && result.error) {
        try {
          const last = await this.deployLog(environmentId);
          lockStamp = last.stamp;
        } catch {
          /* ignore */
        }
      }
      this.lastDeployResult.set(environmentId, {
        result,
        at: new Date().toISOString(),
        stamp: lockStamp,
        actor: this.busyActor.get(environmentId) ?? null,
      });
      return result;
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      const stack = e instanceof Error ? e.stack : undefined;
      this.logger.error(
        `Deploy de "${normalizedPaths.join(', ')}" rejeitado: ${message}`,
        stack ?? message,
      );
      result = {
        ok: false,
        error: message,
        log: stack ? `${message}\n${stack}` : message,
      };
      // Tenta gravar no log de deploy mesmo para falhas fora do deployLocked
      try {
        const fallbackStamp = stampNow();
        await this.appendDeployLog(
          environmentId,
          fallbackStamp,
          `ERRO: ${message}`,
        );
        if (stack)
          await this.appendDeployLog(environmentId, fallbackStamp, stack);
        lockStamp = fallbackStamp;
      } catch {
        /* ignore */
      }
      this.lastDeployResult.set(environmentId, {
        result,
        at: new Date().toISOString(),
        stamp: lockStamp,
        actor: this.busyActor.get(environmentId) ?? null,
      });
      return result;
    } finally {
      this.releaseLock(environmentId);
      this.rpoChanged.emit('changed', environmentId);
      // Não limpar quando o deploy pausou apenas para pedir confirmação
      // de clonagem do compila (requireConfirmation). O arquivo precisa
      // continuar existindo até a segunda chamada com confirmCloneCompila=true.
      const needsConfirmation = Boolean(result?.requireConfirmation);
      // Include ausente: o operador envia o arquivo pelo painel e o deploy é
      // retomado com os MESMOS arquivos — apagar o upload aqui faria a
      // retomada falhar com "Arquivo não encontrado". Se ele desistir, o
      // painel limpa pelo endpoint de cleanup (cleanupPendingUpload).
      const waitingForInclude = (result?.missingIncludes?.length ?? 0) > 0;
      if (needsConfirmation) {
        this.logger.log(
          `Confirmação pendente (cloneCompila) — mantendo diretório temporário de upload para "${normalizedPaths.join(', ')}".`,
        );
      } else if (waitingForInclude) {
        this.logger.log(
          `Include ausente — mantendo diretório temporário de upload para retomada: "${normalizedPaths.join(', ')}".`,
        );
      } else if (result?.ok === false) {
        // Falhou: o painel mantém os arquivos escolhidos para "Aplicar Agora" de novo sem reenviar; apagar o
        // upload aqui fazia a nova tentativa falhar com "Arquivo não encontrado". Sai no descarte (cleanup do
        // painel), no sucesso ou na limpeza diária de uploads antigos.
        this.logger.log(
          `Deploy falhou — mantendo o upload para nova tentativa: "${normalizedPaths.join(', ')}".`,
        );
      } else {
        const dictPaths = Array.isArray(options.dictPaths)
          ? options.dictPaths
          : [];
        this.cleanupUploadDirs([...normalizedPaths, ...dictPaths]);
      }
    }
  }

  /**
   * Limpeza explícita do diretório temporário de upload — usada quando o
   * usuário cancela a confirmação de clonagem (Não) ou quando é necessário
   * descartar o upload pendente sem concluir o deploy.
   */
  cleanupPendingUpload(patchPaths: string | string[]): void {
    const normalizedPaths: string[] = Array.isArray(patchPaths)
      ? patchPaths
      : typeof patchPaths === 'string' && patchPaths
        ? [patchPaths]
        : [];
    this.cleanupUploadDirs(normalizedPaths);
    this.logger.log(
      `Limpeza explícita de upload pendente: "${normalizedPaths.join(', ')}".`,
    );
  }

  // -------------------------------------------------- dicionário (systemload)

  /**
   * RootPath (case-insensitive, aspas externas removidas) de uma seção de
   * ambiente do .ini. Vazio quando a chave não existe na seção.
   */
  private rootPathOfSection(doc: IniDocument, sectionName: string): string {
    const sec = doc[sectionName];
    if (!sec || typeof sec !== 'object') return '';
    const rec = sec as Record<string, unknown>;
    const key = Object.keys(rec).find((k) => k.toLowerCase() === 'rootpath');
    const raw = key ? String(rec[key]) : '';
    const value = raw ? stripOuterQuotes(raw.trim()).trim() : '';
    return value;
  }

  /** Normaliza um RootPath para comparação: case-insensitive, sem trailing slash/backslash. */
  private normalizeRootPath(p: string): string {
    return this.normalizeRpoPath(p);
  }

  /**
   * Resolve o destino dos arquivos de dicionário do pacote acumulado: o
   * appserver PRINCIPAL de produção (primaryProdIni ?? primeiro dos
   * prodInis, respeitando o sufixo ::ENV igual ao resto do serviço), lendo o
   * RootPath da MESMA seção de ambiente usada para o SourcePath.
   * `divergent` lista TODOS os appservers de produção cujo RootPath
   * (normalizado) difira do principal — em ambiente corretamente configurado
   * todos compartilham o mesmo protheus_data. Lança Error amigável PT-BR
   * quando o principal não resolve (usado pelo /api/rpo/dict-preview).
   */
  async resolveDictTarget(environmentId: string): Promise<RpoDictTarget> {
    const cfg = this.getConfig(environmentId);
    if (!cfg) {
      throw new Error(
        `Ambiente "${environmentId}" sem configuração de RPO. Configure compila e produção antes de trabalhar com o dicionário (systemload).`,
      );
    }
    const primaryRaw = this.getPrimaryProdIni(cfg);
    if (!primaryRaw) {
      throw new Error(
        'Nenhum appserver de produção configurado (pelo menos um .ini).',
      );
    }
    const { ini: primaryIniPath, env: primaryEnv } =
      parseProdIniEntry(primaryRaw);
    let doc: IniDocument;
    try {
      doc = (await IniFile.read(primaryIniPath)).document;
    } catch {
      throw new Error(
        `Não foi possível ler o .ini principal de produção: "${primaryIniPath}".`,
      );
    }
    let sections = this.sectionsWithFolder(doc);
    if (primaryEnv) {
      const exact = sections.filter(
        (s) => s.name.toLowerCase() === primaryEnv.toLowerCase(),
      );
      if (exact.length) sections = exact;
    }
    const section = sections[0];
    if (!section) {
      throw new Error(
        `Nenhuma seção com SourcePath no .ini principal "${primaryIniPath}"${primaryEnv ? ` (ambiente ${primaryEnv})` : ''}.`,
      );
    }
    const rootPath = this.rootPathOfSection(doc, section.name);
    if (!rootPath) {
      throw new Error(
        `RootPath não encontrado na seção "${section.name}" do .ini principal — não é possível localizar a pasta systemload.`,
      );
    }
    const primaryRoot = this.normalizeRootPath(rootPath);
    // Divergentes: appservers de produção com RootPath diferente do principal.
    const divergent: Array<{ iniPath: string; rootPath: string }> = [];
    const seen = new Set<string>();
    for (const rawIni of cfg.prodInis) {
      const { ini: iniPath, env } = parseProdIniEntry(rawIni);
      try {
        const d = (await IniFile.read(iniPath)).document;
        let secs = this.sectionsWithFolder(d);
        if (env) {
          const exact = secs.filter(
            (s) => s.name.toLowerCase() === env.toLowerCase(),
          );
          if (exact.length) secs = exact;
        }
        const sec = secs[0];
        if (!sec) continue;
        const rp = this.rootPathOfSection(d, sec.name);
        if (!rp) continue;
        if (this.normalizeRootPath(rp) === primaryRoot) continue;
        const key = `${iniPath.toLowerCase()}::${this.normalizeRootPath(rp)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        divergent.push({ iniPath, rootPath: rp });
      } catch {
        /* ini ilegível — ignora na comparação */
      }
    }
    return {
      systemLoadPath: join(rootPath, 'systemload'),
      primaryIniPath,
      divergent,
    };
  }

  /**
   * Copia os arquivos de dicionário (sx*.txt/*.unq) do upload para a pasta
   * systemload do appserver principal de produção, com backup versionado dos
   * arquivos de mesmo nome já existentes lá (dataDir\backups\dict-systemload\
   * <stamp>). Cria o systemload se não existir. Auditoria com label próprio
   * ('Cópia de dicionário (systemload)'), distinto de 'Aplicação de patch'.
   */
  async copyDictionaryToSystemLoad(
    environmentId: string,
    dictPaths: string[],
    opts: {
      actor?: string;
      progress?: (msg: string) => void | Promise<void>;
      /** Stamp do deploy chamador (vai ao detail para vínculo). */
      stamp?: string;
      /** false = sem auditoria própria (o chamador incorpora ao dele). */
      audit?: boolean;
    } = {},
  ): Promise<RpoDictCopyResult> {
    const actor = opts.actor?.trim() || 'web-ui';
    const progress = opts.progress;
    const copied: string[] = [];
    const backedUp: string[] = [];
    let systemLoadPath = '';
    let divergent: Array<{ iniPath: string; rootPath: string }> = [];
    let error: string | undefined;
    try {
      const target = await this.resolveDictTarget(environmentId);
      systemLoadPath = target.systemLoadPath;
      divergent = target.divergent;
      const files = (dictPaths ?? []).filter(
        (p) => typeof p === 'string' && p.trim() !== '',
      );
      if (files.length === 0) {
        throw new Error('Nenhum arquivo de dicionário informado.');
      }
      if (progress) {
        await progress(
          `Copiando ${files.length} arquivo(s) de dicionário para ${systemLoadPath}...`,
        );
      }
      await mkdir(systemLoadPath, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const backupDir = join(
        pacaConfig.dataDir,
        'backups',
        'dict-systemload',
        stamp,
      );
      for (const p of files) {
        const name = basename(p);
        if (!existsSync(p)) {
          throw new Error(`Arquivo de dicionário não encontrado: "${p}"`);
        }
        // Já existe arquivo de mesmo nome (case-insensitive): backup antes.
        let existing: string | undefined;
        try {
          existing = readdirSync(systemLoadPath)
            .map((n) => ({ n, lower: n.toLowerCase() }))
            .find((e) => e.lower === name.toLowerCase())?.n;
        } catch {
          existing = undefined;
        }
        if (existing) {
          await mkdir(backupDir, { recursive: true });
          await rename(
            join(systemLoadPath, existing),
            join(backupDir, existing),
          );
          backedUp.push(name);
          this.logger.log(
            `Backup de dicionário: ${join(systemLoadPath, existing)} -> ${join(backupDir, existing)}`,
          );
        }
        await copyFile(p, join(systemLoadPath, name));
        copied.push(name);
        this.logger.log(
          `Dicionário copiado para o systemload: ${p} -> ${join(systemLoadPath, name)}`,
        );
      }
      if (progress) {
        await progress(
          `Dicionário copiado (${backedUp.length} sobrescrito(s) com backup).`,
        );
      }
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
      this.logger.error(`Falha ao copiar dicionário (systemload): ${error}`);
    }
    if (opts.audit !== false) {
      this.audit.record({
        actor,
        action: 'Cópia de dicionário (systemload)',
        target: environmentId,
        result: error ? 'failure' : 'success',
        detail: {
          ...(opts.stamp ? { stamp: opts.stamp } : {}),
          systemLoadPath,
          copied: copied.length,
          backedUp: backedUp.length,
          divergent,
          ...(error ? { error } : {}),
        },
      });
    }
    return {
      ok: !error,
      copied,
      backedUp,
      systemLoadPath,
      ...(error ? { error } : {}),
    };
  }

  private async deployLocked(
    environmentId: string,
    patchPaths: string | string[],
    actor: string,
    options: RpoDeployOptions = {},
  ): Promise<RpoDeployResult> {
    const paths: string[] = Array.isArray(patchPaths)
      ? patchPaths
      : typeof patchPaths === 'string' && patchPaths
        ? [patchPaths]
        : [];
    patchPaths = paths;
    const dictPaths: string[] = Array.isArray(options.dictPaths)
      ? options.dictPaths.filter(
          (p) => typeof p === 'string' && p.trim() !== '',
        )
      : [];
    const removeSources: string[] = Array.isArray(options.removeSources)
      ? options.removeSources
          .map((n) => (typeof n === 'string' ? n.trim() : ''))
          .filter(Boolean)
      : [];
    const removeMode = removeSources.length > 0;
    const defragMode = options.defragRpo === true && !removeMode;
    // Operações sem arquivo de patch (remover fonte, desfragmentar) seguem o fluxo do deploy.
    const noPatchFiles = removeMode || defragMode;
    const opLabel = removeMode
      ? 'Remoção de fonte do RPO'
      : defragMode
        ? 'Desfragmentação de RPO'
        : 'Aplicação de patch';
    // Stamp e helpers de log criados ANTES de qualquer validação — garante que
    // TODO motivo de falha gere um arquivo de log consultável via /api/rpo/log
    // e apareça na tela (requisito: nunca só no console).
    const stamp = stampNow();
    await this.startFreshDeployLog(environmentId, stamp);
    const capturedInis: RpoIniRewrite[] = [];
    const progress = (line: string) =>
      this.appendDeployLog(environmentId, stamp, line);
    // Saída do advpls aparece na tela em tempo real (estilo "Saída" do VS Code).
    const live = (chunk: string) =>
      this.appendDeployLogRaw(environmentId, stamp, chunk);

    const savedCfg = this.getConfig(environmentId);
    // A opção por deploy vence a configuração salva (ver RpoDeployOptions.applyOldProgram).
    const cfg =
      savedCfg && typeof options.applyOldProgram === 'boolean'
        ? { ...savedCfg, applyOldProgram: options.applyOldProgram }
        : savedCfg;
    if (!cfg) {
      const msg =
        'Configure o ambiente de compilação (compila, produção e RPO alvo) antes de aplicar.';
      await progress(`ERRO: ${msg}`);
      this.logger.error(`Deploy de "${environmentId}" bloqueado: ${msg}`);
      return {
        ok: false,
        error: msg,
        stamp,
      };
    }
    if (cfg.applyOldProgram) {
      await progress(
        'Opção "aplicar fontes/recursos mais antigos que o RPO" ATIVA neste deploy.',
      );
    }
    const invalidRemoveName = removeSources.find(
      (n) => !REMOVABLE_SOURCE_NAME_RE.test(n),
    );
    if (invalidRemoveName) {
      const msg = `Nome de fonte inválido para remoção: "${invalidRemoveName}".`;
      await progress(`ERRO: ${msg}`);
      return { ok: false, error: msg, stamp };
    }
    if (!noPatchFiles && (!patchPaths || patchPaths.length === 0)) {
      const msg =
        dictPaths.length > 0
          ? 'Dicionário não é aplicado sozinho — selecione ao menos um patch/fonte, ou use a página Dicionário de dados para apenas posicionar o pacote.'
          : `Nenhum arquivo informado.`;
      await progress(`ERRO: ${msg}`);
      this.logger.error(`Deploy de "${environmentId}" bloqueado: ${msg}`);
      return {
        ok: false,
        error: msg,
        stamp,
      };
    }
    for (const p of noPatchFiles ? [] : patchPaths) {
      if (!existsSync(p)) {
        const msg = `Arquivo não encontrado: "${p}"`;
        await progress(`ERRO: ${msg}`);
        this.logger.error(`Deploy de "${environmentId}" bloqueado: ${msg}`);
        return {
          ok: false,
          error: msg,
          stamp,
        };
      }
    }
    // Dicionário (sx*.txt/*.unq) do pacote acumulado: valida os paths com a
    // mesma defesa de upload dos patches — precisa existir e estar sob
    // <dataDir>\uploads (o upload do navegador é a única origem legítima).
    for (const p of dictPaths) {
      if (!existsSync(p)) {
        const msg = `Arquivo de dicionário não encontrado: "${p}"`;
        await progress(`ERRO: ${msg}`);
        this.logger.error(`Deploy de "${environmentId}" bloqueado: ${msg}`);
        return {
          ok: false,
          error: msg,
          stamp,
        };
      }
      if (!this.isUnderUploadsBase(p)) {
        const msg = `Caminho de dicionário fora da área de upload do PACA: "${p}"`;
        await progress(`ERRO: ${msg}`);
        this.logger.error(`Deploy de "${environmentId}" bloqueado: ${msg}`);
        return {
          ok: false,
          error: msg,
          stamp,
        };
      }
    }

    if (options.tdsUser !== undefined) {
      cfg.tdsUser = String(options.tdsUser).trim();
    }
    if (options.tdsPsw !== undefined) {
      cfg.tdsPsw = String(options.tdsPsw);
    }
    if (options.saveCredentials) {
      const saved: RpoConfig = {
        ...cfg,
        tdsUser: cfg.tdsUser,
        tdsPsw: cfg.tdsPsw,
      };
      this.saveConfig(environmentId, saved);
      this.logger.log(
        `Credenciais TDS de "${environmentId}" salvas na configuração.`,
      );
    } else if (options.tdsPsw !== undefined) {
      this.logger.log(
        `Credenciais TDS de "${environmentId}" usadas apenas nesta execução (não salvas).`,
      );
    }

    let needsPatchApply = true;
    if (noPatchFiles) {
      needsPatchApply = false;
    } else if (patchPaths?.length) {
      try {
        needsPatchApply =
          this.normalizePatchFiles(patchPaths).type !== 'source';
      } catch {
        needsPatchApply = true; // erro real aparece adiante
      }
    }
    const check = await this.check(environmentId, needsPatchApply);
    if (!check.ok) {
      const msg =
        'Pré-condições bloqueiam a aplicação: ' +
        check.items
          .filter((i) => i.level === 'block')
          .map((i) => i.message)
          .join(' ');
      await progress(`ERRO: ${msg}`);
      this.logger.error(
        `Deploy de "${environmentId}" bloqueado por pré-condições: ${msg}`,
      );
      return {
        ok: false,
        error: msg,
        check,
        stamp,
      };
    }

    // Estado atômico — visível no catch para limpeza de falha em qualquer fase de promoção
    let atomicBackupBase: string | null = null;
    // Reinício dos serviços já começou? (se não, a reversão não precisa reiniciar nada de produção)
    let atomicRestartStarted = false;
    // Serviços de secundários que o PACA parou para liberar o RPO (precisam voltar se o deploy cair)
    let atomicStoppedSecondaries: Set<string> | null = null;
    let atomicSecondaryBackups: Map<
      string,
      { orig: string; backup: string }
    > | null = null;
    let atomicNewFolders: Array<{
      oldFolder: string;
      newFolder: string;
    }> | null = null;
    let atomicCapturedInisRef: RpoIniRewrite[] | null = null;
    // Falha da cópia de dicionário (systemload) não aborta o deploy do patch:
    // o motivo fica aqui e é devolvido no resultado final.
    let dictCopyError: string | undefined;
    // Arquivos de dicionário copiados (vão ao detail da auditoria do patch —
    // um registro só cobre deploy + dicionário).
    let dictCopiedCount = 0;
    try {
      await progress(
        removeMode
          ? `Remoção iniciada: ${removeSources.length} fonte(s) "${removeSources.join(', ')}", ambiente "${environmentId}".`
          : defragMode
            ? `Desfragmentação iniciada: ambiente "${environmentId}".`
            : `Deploy iniciado: patch "${patchPaths.join(', ')}", ambiente "${environmentId}".`,
      );
      const compila = await this.resolveCompila(cfg);
      const prod = await this.resolveProd(cfg);
      const compilaSection = compila;

      // Descoberta automática: caminhos distintos de RPO + checagem de divergência.
      const discovery = await this.discover(environmentId);
      const distinctFolders = discovery.distinct.map((d) => d.folder);
      if (distinctFolders.length === 0) {
        const message =
          'Nenhum caminho de RPO detectado nos appservers de produção.';
        await progress(`ERRO: ${message}`);
        this.logger.error(`Deploy de "${environmentId}" abortado: ${message}`);
        this.audit.record({
          actor,
          action: 'Aplicação de patch',
          target: environmentId,
          result: 'failure',
          detail: { reason: message, rolledBack: false },
        });
        await this.notify.notify(
          environmentId,
          'Aplicação de patch',
          false,
          `Deploy abortado: ${message}`,
        );
        return { ok: false, error: message, check, stamp };
      }
      if (discovery.divergent) {
        if (options.confirmDivergentOverwrite !== true) {
          const blockDetail = discovery.items.find(
            (i) => i.level === 'block',
          )?.message;
          const message =
            blockDetail ??
            'Divergência detectada: os RPOs ativos nos caminhos distintos NÃO estão sincronizados entre si. Corrija antes de aplicar.';
          await progress(`ERRO: ${message}`);
          this.logger.error(
            `Deploy de "${environmentId}" abortado (divergência sem confirmação): ${message}`,
          );
          this.audit.record({
            actor,
            action: 'Aplicação de patch',
            target: environmentId,
            result: 'failure',
            detail: { reason: message, rolledBack: false },
          });
          await this.notify.notify(
            environmentId,
            'Aplicação de patch',
            false,
            `Deploy abortado: ${message}`,
          );
          return { ok: false, error: message, check, stamp };
        }
        // Divergência confirmada na UI: os caminhos divergentes serão
        // sobrepostos com o RPO do principal (mesmo mecanismo da promoção,
        // com backup atômico por destino para rollback).
        const divergentFolders = discovery.distinct
          .map((d) => d.folder)
          .join(' | ');
        await progress(
          `Sobrescrita dos RPOs divergentes CONFIRMADA: ${divergentFolders} serão sobrepostos com o RPO do principal (com backup para rollback).`,
        );
        this.logger.warn(
          `Deploy de "${environmentId}" prossegue com sobrescrita confirmada de RPOs divergentes: ${divergentFolders}.`,
        );
      }

      // Principal entre os appservers de produção (seleção rádio). Fallback = primeiro da lista.
      const primaryProdIni = this.getPrimaryProdIni(cfg);
      // prodPrimary como referência para hash da produção (conteúdo do principal)
      let prodPrimaryFolder = prod[0]?.sections[0]?.folder;
      let prodPrimaryFiles: string[] = prod[0]?.sections[0]?.rpoFiles ?? [];
      if (primaryProdIni) {
        const { ini: primIni, env: primEnv } =
          parseProdIniEntry(primaryProdIni);
        const primEntry = prod.find((p) => p.ini === primIni);
        if (primEntry) {
          let primSections = primEntry.sections;
          if (primEnv) {
            const exact = primSections.filter(
              (s) => s.name.toLowerCase() === primEnv.toLowerCase(),
            );
            if (exact.length) primSections = exact;
          } else {
            // Fallback ambíguo: se environmentId não corresponde a nenhuma seção e há múltiplas candidatas, aborta explicitamente
            const exact = primSections.filter(
              (s) => s.name.toLowerCase() === environmentId.toLowerCase(),
            );
            if (exact.length === 0 && primSections.length > 1) {
              const candidatos = primSections.map((s) => s.name).join(', ');
              this.logger.warn(
                `Serviço "${environmentId}" tem múltiplos ambientes de produção: (${candidatos}). Usando o primeiro.`,
              );
              primSections = [primSections[0]];
            }
            // Não filtra por environmentId (serviço não é ambiente)
          }
          if (primSections.length) {
            prodPrimaryFolder = primSections[0].folder;
            prodPrimaryFiles = primSections[0].rpoFiles ?? [];
          }
        }
      }
      if (!prodPrimaryFolder) {
        throw new Error('Nenhum appserver principal com RPO configurado.');
      }
      const productionHash = (
        await this.hashEffectiveRpo(
          prodPrimaryFolder,
          prodPrimaryFiles,
          'deploy/producao',
        )
      ).hash;
      const server = await this.resolveCompilaServer(cfg);
      const actions = removeMode
        ? { validate: 'deleteProg', apply: 'deleteProg' }
        : defragMode
          ? { validate: 'defragRPO', apply: 'defragRPO' }
          : this.resolvePatchActions(cfg, patchPaths);
      // Classificação patch/fonte/misto ANTES da autenticação: erro aqui
      // aborta como os demais bloqueios (progress + log + audit, sem throw).
      let normalized: {
        type: 'patch' | 'source' | 'mixed';
        files: string[];
        patchFiles: string[];
        sourceFiles: string[];
      };
      try {
        normalized = noPatchFiles
          ? { type: 'source', files: [], patchFiles: [], sourceFiles: [] }
          : this.normalizePatchFiles(patchPaths);
        // Fonte sem pasta de Includes: o TDS-CLI recusa ("Parameter includes
        // required not found") e o operador via só "exit code -1" (GMS, 03/11).
        // Barra antes de autenticar ou parar qualquer serviço.
        const sourceCount =
          normalized.type === 'mixed'
            ? normalized.sourceFiles.length
            : normalized.type === 'source'
              ? normalized.files.length
              : 0;
        if (sourceCount > 0 && !cfg.includesDir?.trim()) {
          const msg = INCLUDES_NOT_CONFIGURED_MSG;
          throw new Error(
            `${msg.charAt(0).toUpperCase()}${msg.slice(1)}. Nada foi alterado.`,
          );
        }
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        await progress(`ERRO: ${message}`);
        this.logger.error(`Deploy de "${environmentId}" bloqueado: ${message}`);
        this.audit.record({
          actor,
          action: 'Aplicação de patch',
          target: environmentId,
          result: 'failure',
          detail: { reason: message, rolledBack: false },
        });
        await this.notify.notify(
          environmentId,
          'Aplicação de patch',
          false,
          `Falha no deploy: ${message}`,
        );
        return { ok: false, error: message, check, stamp };
      }

      // Autenticação ANTES de qualquer parada/subida de serviço: credenciais
      // erradas abortam o deploy sem tocar nos serviços.
      // Fail-fast quando o compila está desligado (Item 5):
      // (a) health-check TCP rápido (~3s) na porta do compila antes da 1ª
      // tentativa — porta fechada aborta direto com a mensagem amigável, sem
      // gastar nenhuma tentativa de advpls;
      // (b) se as 2 primeiras tentativas falharem com erro de conexão, aborta
      // (não tenta as 8 restantes). Entre a 1ª e a 2ª ainda há 3s +
      // waitForCompilaReady, então se o compila subir no meio do caminho o
      // fluxo normal com retry segue.
      await progress('Autenticando no compila...');
      if (process.env.NODE_ENV !== 'test') {
        const compilaPort = await this.getCompilaPort(cfg);
        if (compilaPort) {
          const alive = await this.waitForPort(
            'localhost',
            compilaPort,
            3000,
            1000,
          );
          if (!alive) {
            const message = FRIENDLY_CONNECTION_MSG;
            await progress(`ERRO: ${message}`);
            this.logger.warn(
              `Health-check do compila falhou (localhost:${compilaPort} fechada), abortando deploy sem gastar tentativas de auth.`,
            );
            this.audit.record({
              actor,
              action: 'Aplicação de patch',
              target: environmentId,
              result: 'failure',
              detail: { reason: message, rolledBack: false },
            });
            await this.notify.notify(
              environmentId,
              'Aplicação de patch',
              false,
              `Falha no deploy: ${message}`,
            );
            return { ok: false, error: message, log: '', check, stamp };
          }
        }
      }
      let auth:
        { exitCode: number; stdout: string; stderr: string } | undefined;
      let authAttempts = 0;
      let connFailures = 0;
      const maxAuthAttempts = 10;
      // Após 2 falhas seguidas de conexão, o compila está desligado: aborta
      // sem gastar as tentativas restantes.
      const maxConnFailures = 2;
      while (authAttempts < maxAuthAttempts) {
        authAttempts++;
        const attemptAuth = await this.runAdvplsWithCache(
          cfg,
          server,
          compilaSection.sectionName,
          'auth',
          patchPaths,
          live,
        );
        auth = attemptAuth;
        if (auth.exitCode === 0) break;
        const out = `${auth.stdout}\n${auth.stderr}`;
        const isConnError =
          isConnectionFailureOutput(out) || isAllConnectionAttemptsFailed(out);
        if (!isConnError || authAttempts >= maxAuthAttempts) break;
        connFailures++;
        if (connFailures >= maxConnFailures) {
          this.logger.warn(
            `Autenticação falhou com erro de conexão ${connFailures}x seguidas (tentativa ${authAttempts}/${maxAuthAttempts}, exit ${formatExitCode(auth.exitCode)}), abortando sem gastar as tentativas restantes...`,
          );
          await progress(
            `Falha de conexão com o compila (${connFailures}x), abortando...`,
          );
          break;
        }
        const delayMs = 3000;
        this.logger.warn(
          `Autenticação falhou com erro de conexão (tentativa ${authAttempts}/${maxAuthAttempts}, exit ${formatExitCode(auth.exitCode)}), aguardando ${delayMs}ms antes de tentar novamente...`,
        );
        await progress(
          `Falha de conexão (tentativa ${authAttempts}/${maxAuthAttempts}), aguardando ${delayMs / 1000}s...`,
        );
        await new Promise((r) => setTimeout(r, delayMs));
        await this.waitForCompilaReady(cfg, progress);
      }
      if (!auth || auth.exitCode !== 0) {
        const rawOut = auth ? `${auth.stdout}\n${auth.stderr}` : '';
        if (auth && isTimeoutOutput(rawOut)) {
          const message = `Autenticação no compila interrompida: processo interrompido por tempo limite (após ${Math.round(ADVPLS_TIMEOUT_MS / 60000)} min). Verifique se o AppServer do compila está respondendo. Nenhum serviço foi parado ou reiniciado.`;
          await progress(`ERRO: ${message}`);
          if (auth) await progress(rawOut.trim());
          this.audit.record({
            actor,
            action: 'Aplicação de patch',
            target: environmentId,
            result: 'failure',
            detail: { reason: message, rolledBack: false },
          });
          await this.notify.notify(
            environmentId,
            'Aplicação de patch',
            false,
            `Falha no deploy: ${message}`,
          );
          return { ok: false, error: message, log: rawOut, check, stamp };
        }
        if (
          auth &&
          (isAllConnectionAttemptsFailed(rawOut) ||
            (isConnectionFailureOutput(rawOut) &&
              toSignedExitCode(auth.exitCode) === -1))
        ) {
          const message = FRIENDLY_CONNECTION_MSG;
          await progress(`ERRO: ${message}`);
          if (auth) await progress(rawOut.trim());
          this.audit.record({
            actor,
            action: 'Aplicação de patch',
            target: environmentId,
            result: 'failure',
            detail: { reason: message, rolledBack: false },
          });
          await this.notify.notify(
            environmentId,
            'Aplicação de patch',
            false,
            `Falha no deploy: ${message}`,
          );
          return { ok: false, error: message, log: rawOut, check, stamp };
        }
        const exitCode = formatExitCode(auth?.exitCode ?? 1);
        const message =
          auth && isInvalidCredentialsOutput(`${auth.stdout}\n${auth.stderr}`)
            ? `A senha do usuário "${cfg.tdsUser}" no Protheus está incorreta ou expirou. Atualize a senha do Protheus (ou a senha TDS salva no PACA) e tente de novo. Nenhum serviço foi parado ou reiniciado.`
            : `Autenticação no compila falhou (exit code ${exitCode}). Verifique usuário/senha TDS. Nenhum serviço foi parado ou reiniciado.`;
        await progress(`ERRO: ${message}`);
        if (auth) await progress(`${auth.stdout}\n${auth.stderr}`.trim());
        this.audit.record({
          actor,
          action: 'Aplicação de patch',
          target: environmentId,
          result: 'failure',
          detail: { reason: message, rolledBack: false },
        });
        await this.notify.notify(
          environmentId,
          'Aplicação de patch',
          false,
          `Falha no deploy: ${message}`,
        );
        return {
          ok: false,
          error: message,
          log: auth ? `${auth.stdout}\n${auth.stderr}` : '',
          check,
          stamp,
        };
      }

      // Clonagem condicional: produção → compila.
      // Se o RPO do compila já for IDÊNTICO ao da produção, não há motivo para
      // parar/subir o serviço nem copiar ~600MB — o patch aplica direto.
      // Se for DIFERENTE, a clonagem é necessária (o compila deve ser espelho
      // da produção antes de aplicar), mas o usuário decide: a UI pergunta
      // "Atualizar o compila? Sim/Não" e reenvia com confirmCloneCompila=true.
      const compilaServiceName = cfg.compilaService?.trim();
      const compilaHash = (
        await this.hashEffectiveRpo(
          compilaSection.folder,
          compilaSection.rpoFiles,
          'deploy/compila',
        )
      ).hash;
      const compilaSynced = compilaHash === productionHash;
      if (compilaSynced) {
        await progress('Compila já sincronizado com a produção.');
        this.logger.log(
          `Compila (${compilaSection.folder}) idêntico à produção (${prodPrimaryFolder}): clonagem dispensada.`,
        );
      } else if (options.confirmCloneCompila !== true) {
        const message =
          'O RPO do compila está diferente do principal. Deseja atualizar o compila antes de aplicar?';
        await progress(`AVISO: ${message}`);
        this.logger.warn(
          `Compila (${compilaSection.folder}) divergente da produção (${prodPrimaryFolder}): aguardando confirmação para clonar.`,
        );
        return {
          ok: false,
          error: message,
          check,
          stamp,
          requireConfirmation: {
            type: 'cloneCompila',
            productionHash,
            compilaHash,
          },
        };
      } else {
        // O compila precisa estar PARADO durante a clonagem (o AppServer mantém
        // o RPO aberto e bloqueia a sobrescrita — EBUSY). Depois da clonagem
        // ele volta a subir para o advpls poder compilar.
        if (compilaServiceName) {
          const compilaState = await this.sc.query(compilaServiceName);
          if (compilaState.found && compilaState.state === 'RUNNING') {
            await progress('Preparando compila para atualização...');
            this.logger.log(
              `Parando o compila "${compilaServiceName}" para liberar o RPO durante a clonagem.`,
            );
            const stopped = await this.sc.stop(compilaServiceName);
            if (stopped.stuck) {
              throw new StuckServiceError(
                compilaServiceName,
                stopped.stuck.pid,
              );
            }
          }
        }
        await progress('Atualizando compila com a produção...');
        this.logger.log(
          `Clonando produção (${prodPrimaryFolder}) sobre o compila (${compilaSection.folder}).`,
        );
        await this.copyRpoFiles(
          prodPrimaryFolder,
          compilaSection.folder,
          prodPrimaryFiles.length > 0
            ? prodPrimaryFiles
            : compilaSection.rpoFiles,
        );
        if (compilaServiceName) {
          await progress('Iniciando compila...');
          this.logger.log(
            `Subindo o compila "${compilaServiceName}" antes de aplicar o patch.`,
          );
          await this.sc.start(compilaServiceName);
          await this.waitForCompilaReady(cfg, progress);
        }
      }

      // Deploy misto (patch + fontes): patch validado/aplicado primeiro
      // (pode trazer includes/recursos que os fontes usam), fontes
      // compilados em seguida, promoção única no final. Falha em qualquer
      // fase aborta tudo sem promover nada.
      // `validate`/`applied` alimentam o manifest e o log de resultado no
      // final (fluxo puro) — o misto atribui os equivalentes ao concluir.
      let validate: { exitCode: number; stdout: string; stderr: string };
      let applied: { exitCode: number; stdout: string; stderr: string };
      if (removeMode) {
        await progress(
          `Removendo ${removeSources.length} fonte(s) do RPO do compila...`,
        );
        const removed = await this.runAdvplsWithCache(
          cfg,
          server,
          compilaSection.sectionName,
          'deleteProg',
          removeSources,
          live,
        );
        if (removed.exitCode !== 0) {
          const removedOutput = `${removed.stdout}
${removed.stderr}`;
          let rMsg: string;
          if (isTimeoutOutput(removedOutput)) {
            rMsg = `remoção interrompida: processo interrompido por tempo limite (após ${Math.round(ADVPLS_TIMEOUT_MS / 60000)} min). Nada foi promovido.`;
          } else if (
            isAllConnectionAttemptsFailed(removedOutput) ||
            (isConnectionFailureOutput(removedOutput) &&
              toSignedExitCode(removed.exitCode) === -1)
          ) {
            rMsg = FRIENDLY_CONNECTION_MSG;
          } else {
            rMsg = `${failureReasonPrefix(removedOutput, cfg.includesDir)}a remoção falhou no compila (exit code ${formatExitCode(removed.exitCode)}). Nada foi promovido.`;
          }
          await progress(`ERRO: ${rMsg}`);
          await progress(removedOutput.trim());
          return { ok: false, error: rMsg, log: removedOutput, check, stamp };
        }
        await progress('Fontes removidos. Promovendo para produção...');
        validate = { exitCode: 0, stdout: '', stderr: '' };
        applied = removed;
      } else if (defragMode) {
        await progress('Desfragmentando o RPO do compila...');
        const defragged = await this.runAdvplsWithCache(
          cfg,
          server,
          compilaSection.sectionName,
          'defragRPO',
          [],
          live,
        );
        if (defragged.exitCode !== 0) {
          const dOutput = `${defragged.stdout}\n${defragged.stderr}`;
          let dMsg: string;
          if (isTimeoutOutput(dOutput)) {
            dMsg = `desfragmentação interrompida: processo interrompido por tempo limite (após ${Math.round(ADVPLS_TIMEOUT_MS / 60000)} min). Nada foi promovido.`;
          } else if (
            isAllConnectionAttemptsFailed(dOutput) ||
            (isConnectionFailureOutput(dOutput) &&
              toSignedExitCode(defragged.exitCode) === -1)
          ) {
            dMsg = FRIENDLY_CONNECTION_MSG;
          } else {
            dMsg = `a desfragmentação falhou no compila (exit code ${formatExitCode(defragged.exitCode)}): ${this.firstErrorLine(dOutput) ?? 'verifique o log.'} Nada foi promovido.`;
          }
          await progress(`ERRO: ${dMsg}`);
          await progress(dOutput.trim());
          return { ok: false, error: dMsg, log: dOutput, check, stamp };
        }
        await progress('RPO desfragmentado. Promovendo para produção...');
        validate = { exitCode: 0, stdout: '', stderr: '' };
        applied = defragged;
      } else if (normalized.type === 'mixed') {
        await progress(
          `Deploy misto: ${normalized.patchFiles.length} patch(es) + ${normalized.sourceFiles.length} fonte(s)...`,
        );
        await progress(`Patch: validando no compila (patchValidate)...`);
        const patchValidate = await this.runAdvplsWithCache(
          cfg,
          server,
          compilaSection.sectionName,
          'patchValidate',
          normalized.patchFiles,
          live,
        );
        if (patchValidate.exitCode !== 0) {
          const patchValidateOutput = `${patchValidate.stdout}\n${patchValidate.stderr}`;
          const outdated = /older than RPO|outdated sources/i.test(
            patchValidateOutput,
          );
          if (outdated) {
            await progress(
              'Patch: AVISO: o patch contém fontes/recursos mais antigos que o RPO. A validação não é bloqueante nesse caso — aplicando via patchApply.',
            );
          } else {
            if (isTimeoutOutput(patchValidateOutput)) {
              const tMsg = `Patch: validação interrompida: processo interrompido por tempo limite (após ${Math.round(ADVPLS_TIMEOUT_MS / 60000)} min). Nada foi promovido.`;
              await progress(`ERRO: ${tMsg}`);
              await progress(patchValidateOutput.trim());
              return {
                ok: false,
                error: tMsg,
                log: patchValidateOutput,
                check,
                stamp,
              };
            }
            if (
              isAllConnectionAttemptsFailed(patchValidateOutput) ||
              (isConnectionFailureOutput(patchValidateOutput) &&
                toSignedExitCode(patchValidate.exitCode) === -1)
            ) {
              const cMsg = `Patch: ${FRIENDLY_CONNECTION_MSG}`;
              await progress(`ERRO: ${cMsg}`);
              await progress(patchValidateOutput.trim());
              return {
                ok: false,
                error: cMsg,
                log: patchValidateOutput,
                check,
                stamp,
              };
            }
            await progress(
              `Patch: ERRO: ${failureReasonPrefix(patchValidateOutput, cfg.includesDir)}validação falhou (exit code ${formatExitCode(patchValidate.exitCode)}). Nada foi promovido.`,
            );
            await progress(patchValidateOutput.trim());
            return {
              ok: false,
              error: `Patch: ${failureReasonPrefix(patchValidateOutput, cfg.includesDir)}patchValidate falhou (exit code ${formatExitCode(patchValidate.exitCode)}). Nada foi promovido.`,
              ...failureDetails(
                patchValidateOutput,
                cfg.includesDir,
                patchPaths,
              ),
              log: patchValidateOutput,
              check,
              stamp,
            };
          }
        } else {
          await progress('Patch: validação OK.');
        }

        await progress(`Patch: aplicando no compila (patchApply)...`);
        const patchApplied = await this.runAdvplsWithCache(
          cfg,
          server,
          compilaSection.sectionName,
          'patchApply',
          normalized.patchFiles,
          live,
        );
        if (patchApplied.exitCode !== 0) {
          const patchAppliedOutput = `${patchApplied.stdout}\n${patchApplied.stderr}`;
          if (isTimeoutOutput(patchAppliedOutput)) {
            const tMsg = `Patch: aplicação do patch interrompida: processo interrompido por tempo limite (após ${Math.round(ADVPLS_TIMEOUT_MS / 60000)} min). Nada foi promovido.`;
            await progress(`ERRO: ${tMsg}`);
            await progress(patchAppliedOutput.trim());
            return {
              ok: false,
              error: tMsg,
              log: patchAppliedOutput,
              check,
              stamp,
            };
          }
          if (
            isAllConnectionAttemptsFailed(patchAppliedOutput) ||
            (isConnectionFailureOutput(patchAppliedOutput) &&
              toSignedExitCode(patchApplied.exitCode) === -1)
          ) {
            const cMsg = `Patch: ${FRIENDLY_CONNECTION_MSG}`;
            await progress(`ERRO: ${cMsg}`);
            await progress(patchAppliedOutput.trim());
            return {
              ok: false,
              error: cMsg,
              log: patchAppliedOutput,
              check,
              stamp,
            };
          }
          await progress(
            `Patch: ERRO: ${failureReasonPrefix(patchAppliedOutput, cfg.includesDir)}aplicação do patch falhou no compila (exit code ${formatExitCode(patchApplied.exitCode)}). Nada foi promovido.`,
          );
          await progress(
            `${patchApplied.stdout}\n${patchApplied.stderr}`.trim(),
          );
          return {
            ok: false,
            error: `Patch: ${failureReasonPrefix(patchAppliedOutput, cfg.includesDir)}aplicação do patch falhou no compila (exit code ${formatExitCode(patchApplied.exitCode)}). Nada foi promovido.`,
            ...failureDetails(patchAppliedOutput, cfg.includesDir, patchPaths),
            log: `${patchApplied.stdout}\n${patchApplied.stderr}`,
            check,
            stamp,
          };
        }
        await progress('Patch: patch aplicado com sucesso no compila.');

        const sourceAction = cfg.validateAction || 'compile';
        await progress(`Fontes: compilando no compila (${sourceAction})...`);
        const compiled = await this.runAdvplsWithCache(
          cfg,
          server,
          compilaSection.sectionName,
          sourceAction,
          normalized.sourceFiles,
          live,
        );
        if (compiled.exitCode !== 0) {
          const compiledOutput = `${compiled.stdout}\n${compiled.stderr}`;
          if (isTimeoutOutput(compiledOutput)) {
            const tMsg = `Fontes: compilação interrompida: processo interrompido por tempo limite (após ${Math.round(ADVPLS_TIMEOUT_MS / 60000)} min). Nada foi promovido.`;
            await progress(`ERRO: ${tMsg}`);
            await progress(compiledOutput.trim());
            return {
              ok: false,
              error: tMsg,
              log: compiledOutput,
              check,
              stamp,
            };
          }
          if (
            isAllConnectionAttemptsFailed(compiledOutput) ||
            (isConnectionFailureOutput(compiledOutput) &&
              toSignedExitCode(compiled.exitCode) === -1)
          ) {
            const cMsg = `Fontes: ${FRIENDLY_CONNECTION_MSG}`;
            await progress(`ERRO: ${cMsg}`);
            await progress(compiledOutput.trim());
            return {
              ok: false,
              error: cMsg,
              log: compiledOutput,
              check,
              stamp,
            };
          }
          await progress(
            `Fontes: ERRO: ${failureReasonPrefix(compiledOutput, cfg.includesDir)}compilação falhou no compila (exit code ${formatExitCode(compiled.exitCode)}). Nada foi promovido.`,
          );
          await progress(`${compiled.stdout}\n${compiled.stderr}`.trim());
          return {
            ok: false,
            error: `Fontes: ${failureReasonPrefix(compiledOutput, cfg.includesDir)}${sourceAction} falhou (exit code ${formatExitCode(compiled.exitCode)}). Nada foi promovido.`,
            ...failureDetails(compiledOutput, cfg.includesDir, patchPaths),
            log: `${compiled.stdout}\n${compiled.stderr}`,
            check,
            stamp,
          };
        }
        await progress('Fontes: compilação OK.');
        await progress(
          'Patch aplicado e fontes compilados no compila. Promovendo...',
        );
        // Equivalentes para o manifest/log final (todas as fases saíram 0).
        validate = patchValidate;
        applied = {
          exitCode: compiled.exitCode,
          stdout: `${patchApplied.stdout}\n${compiled.stdout}`,
          stderr: `${patchApplied.stderr}\n${compiled.stderr}`,
        };
      } else {
        await progress(
          `Validando/compilando no compila (${actions.validate})...`,
        );
        validate = await this.runAdvplsWithCache(
          cfg,
          server,
          compilaSection.sectionName,
          actions.validate,
          patchPaths,
          live,
        );
        if (validate.exitCode !== 0) {
          const validateOutput = `${validate.stdout}\n${validate.stderr}`;
          const outdated = /older than RPO|outdated sources/i.test(
            validateOutput,
          );
          if (outdated) {
            // O patch contém fontes/recursos mais antigos que o RPO. NÃO é um
            // erro fatal: o patchApply segue aplicando SÓ os novos (padrão, sem
            // applyOldProgram) ou todos (com applyOldProgram=True) — mesmo
            // comportamento da extensão TDS do VS Code com "Apply old files".
            await progress(
              'AVISO: o patch contém fontes/recursos mais antigos que o RPO. A validação não é bloqueante nesse caso — aplicando via patchApply.',
            );
          } else {
            if (isTimeoutOutput(validateOutput)) {
              const tMsg = `validação/compilação interrompida: processo interrompido por tempo limite (após ${Math.round(ADVPLS_TIMEOUT_MS / 60000)} min). Nada foi promovido.`;
              await progress(`ERRO: ${tMsg}`);
              await progress(validateOutput.trim());
              return {
                ok: false,
                error: tMsg,
                log: validateOutput,
                check,
                stamp,
              };
            }
            if (
              isAllConnectionAttemptsFailed(validateOutput) ||
              (isConnectionFailureOutput(validateOutput) &&
                toSignedExitCode(validate.exitCode) === -1)
            ) {
              const cMsg = FRIENDLY_CONNECTION_MSG;
              await progress(`ERRO: ${cMsg}`);
              await progress(validateOutput.trim());
              return {
                ok: false,
                error: cMsg,
                log: validateOutput,
                check,
                stamp,
              };
            }
            await progress(
              `ERRO: ${failureReasonPrefix(validateOutput, cfg.includesDir)}validação/compilação falhou (exit code ${formatExitCode(validate.exitCode)}). Nada foi promovido.`,
            );
            await progress(validateOutput.trim());
            return {
              ok: false,
              error: `${failureReasonPrefix(validateOutput, cfg.includesDir)}patchValidate falhou (exit code ${formatExitCode(validate.exitCode)}). Nada foi promovido.`,
              ...failureDetails(validateOutput, cfg.includesDir, patchPaths),
              log: validateOutput,
              check,
              stamp,
            };
          }
        } else {
          await progress('Validação OK.');
        }

        await progress(`Aplicando patch no compila (${actions.apply})...`);
        applied = await this.runAdvplsWithCache(
          cfg,
          server,
          compilaSection.sectionName,
          actions.apply,
          patchPaths,
          live,
        );
        if (applied.exitCode !== 0) {
          const appliedOutput = `${applied.stdout}\n${applied.stderr}`;
          if (isTimeoutOutput(appliedOutput)) {
            const tMsg = `aplicação do patch interrompida: processo interrompido por tempo limite (após ${Math.round(ADVPLS_TIMEOUT_MS / 60000)} min). Nada foi promovido.`;
            await progress(`ERRO: ${tMsg}`);
            await progress(appliedOutput.trim());
            return {
              ok: false,
              error: tMsg,
              log: appliedOutput,
              check,
              stamp,
            };
          }
          if (
            isAllConnectionAttemptsFailed(appliedOutput) ||
            (isConnectionFailureOutput(appliedOutput) &&
              toSignedExitCode(applied.exitCode) === -1)
          ) {
            const cMsg = FRIENDLY_CONNECTION_MSG;
            await progress(`ERRO: ${cMsg}`);
            await progress(appliedOutput.trim());
            return {
              ok: false,
              error: cMsg,
              log: appliedOutput,
              check,
              stamp,
            };
          }
          await progress(
            `ERRO: ${failureReasonPrefix(appliedOutput, cfg.includesDir)}aplicação do patch falhou no compila (exit code ${formatExitCode(applied.exitCode)}). Nada foi promovido.`,
          );
          await progress(`${applied.stdout}\n${applied.stderr}`.trim());
          return {
            ok: false,
            error: `${failureReasonPrefix(appliedOutput, cfg.includesDir)}Aplicação do patch falhou no compila (exit code ${formatExitCode(applied.exitCode)}). Nada foi promovido.`,
            ...failureDetails(appliedOutput, cfg.includesDir, patchPaths),
            log: `${applied.stdout}\n${applied.stderr}`,
            check,
            stamp,
          };
        }
        await progress('Patch aplicado com sucesso no compila.');
      } // fim do ramo patch-fonte puro; o misto foi orquestrado por grupo acima
      // Compila sincronizado (sem clonagem): restart pulado de propósito.
      // Nada após o patchApply consome o compila via TDS — só arquivo
      // (hash, cópia, rewrite de INI, sobrescrita de secundários) — e o
      // serviço pode hospedar ambiente-irmão de produção no mesmo
      // .ini/processo. O RPO novo é recarregado na próxima subida natural.
      if (compilaSynced) {
        this.logger.log(
          `Restart do compila "${compilaServiceName ?? ''}" pulado após patchApply (compila sincronizado, sem clonagem): RPO recarregado na próxima subida natural.`,
        );
      }

      // Dicionário de dados do pacote acumulado (sx*.txt/*.unq): copia para o
      // systemload do appserver PRINCIPAL de produção logo após o patch ser
      // aplicado no compila e ANTES da promoção. Falha NÃO aborta o deploy do
      // patch — RootPath ausente é AVISO (configuração legada), demais erros
      // ficam no dictCopyError do resultado final.
      if (dictPaths.length > 0) {
        try {
          const dictResult = await this.copyDictionaryToSystemLoad(
            environmentId,
            dictPaths,
            {
              actor,
              progress: (msg) =>
                this.appendDeployLog(environmentId, stamp, msg),
              stamp,
              // Sem auditoria própria: incorporado ao 'Aplicação de patch'
              audit: false,
            },
          );
          if (dictResult.ok) {
            dictCopiedCount = dictResult.copied.length;
          }
          if (!dictResult.ok) {
            if (/^RootPath não encontrado/i.test(dictResult.error ?? '')) {
              await progress(
                'AVISO: RootPath não encontrado no .ini principal — dicionário NÃO copiado.',
              );
            } else {
              dictCopyError = dictResult.error ?? 'falha desconhecida';
              await progress(
                `ERRO: falha ao copiar dicionário: ${dictCopyError}`,
              );
            }
          }
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          if (/^RootPath não encontrado/i.test(message)) {
            await progress(
              'AVISO: RootPath não encontrado no .ini principal — dicionário NÃO copiado.',
            );
          } else {
            dictCopyError = message;
            await progress(`ERRO: falha ao copiar dicionário: ${message}`);
          }
        }
      }

      const compilaHashAfter = (
        await this.hashEffectiveRpo(
          compilaSection.folder,
          compilaSection.rpoFiles,
          'deploy/compila-apos-patch',
        )
      ).hash;

      // Diferenciação Principal / Secundários:
      // - Principal: pasta nova versionada com timestamp (histórico).
      // - Secundário compartilhado (mesmo SourcePath físico do principal): reaponta para a MESMA pasta nova do principal, sem cópia extra.
      // - Secundário separado (SourcePath diferente): sobrescreve diretamente a pasta existente com o RPO recém-compilado (sem pasta versionada própria).
      const normalizeForCompare = (p: string): string =>
        p.replace(/\/+/g, '\\').replace(/\\+$/, '').toLowerCase();
      const newFolderByOldFolder = new Map<string, string>();
      const newFolders: Array<{ oldFolder: string; newFolder: string }> = [];
      let primaryNewFolder: string | undefined;
      const cloneNewFolderFor = async (oldFolder: string): Promise<string> => {
        let target = newFolderByOldFolder.get(normalizeForCompare(oldFolder));
        if (!target) {
          const anchor = rpoAnchorFolder(oldFolder, cfg.versionsBaseFolder);
          target = join(anchor, rpoFolderNameFor(oldFolder, stamp, anchor));
          await mkdir(target, { recursive: true });
          await this.copyRpoFiles(
            compilaSection.folder,
            target,
            compilaSection.rpoFiles,
          );
          newFolderByOldFolder.set(normalizeForCompare(oldFolder), target);
          newFolderByOldFolder.set(oldFolder, target);
          newFolders.push({ oldFolder, newFolder: target });
          primaryNewFolder ??= target;
        }
        return target;
      };

      // Identifica pastas dos principais para classificação de secundários.
      // Múltiplos principais: cada um ganha a própria pasta versionada
      // (cloneNewFolderFor cria UMA pasta nova por SourcePath distinto);
      // secundários que compartilha SourcePath com um deles são reapontados
      // para a pasta nova correspondente.
      const primaryEntries =
        this.getPrimaryProdInis(cfg).length > 0
          ? this.getPrimaryProdInis(cfg)
          : [primaryProdIni ?? cfg.prodInis[0]].filter(Boolean);
      const primaryFoldersSet = new Set<string>();
      const primarySectionsForFolders: RpoSectionRef[] = [];
      for (const primaryRaw of primaryEntries) {
        const { ini: pIni, env: pEnv } = parseProdIniEntry(primaryRaw ?? '');
        const pProd = prod.find((p) => p.ini === pIni);
        if (pProd) {
          let pSecs = pProd.sections;
          if (pEnv) {
            const exact = pSecs.filter(
              (s) => s.name.toLowerCase() === pEnv.toLowerCase(),
            );
            if (exact.length) pSecs = exact;
          }
          // Não filtra por environmentId: o ambiente já foi definido pelo ::ENV no prodInis
          for (const s of pSecs) {
            primaryFoldersSet.add(normalizeForCompare(s.folder));
            primarySectionsForFolders.push(s);
          }
        }
      }
      if (primarySectionsForFolders.length === 0 && prod[0]) {
        for (const s of prod[0].sections) {
          primaryFoldersSet.add(normalizeForCompare(s.folder));
          primarySectionsForFolders.push(s);
        }
      }
      // Fallback: se ainda vazio, usa productionHash folder
      if (primaryFoldersSet.size === 0 && prodPrimaryFolder) {
        primaryFoldersSet.add(normalizeForCompare(prodPrimaryFolder));
      }

      const inis: RpoIniRewrite[] = [];
      const secondaryOverwrites: Array<{ ini: string; folder: string }> = [];
      // Serviços de secundários que o PACA PAROU para liberar o RPO: precisam
      // voltar mesmo num deploy "a quente" (sem reinício pedido).
      const stoppedSecondaries = new Set<string>();
      // Para rollback de sobrescrita e para restart: coleta todos os serviços
      const allServicesToRestart = new Set<string>();
      // --- Atomic deploy: backup de secundários + limpeza de pastas fantasmas
      // Pasta provisória do backup dos secundários; reescolhida (disco do RPO ou dados) antes de parar serviços.
      let backupBase = join(
        pacaConfig.workDir,
        'rpo-backup-tmp',
        `${environmentId}_${stamp}`,
      );
      const secondaryBackups = new Map<
        string,
        { orig: string; backup: string }
      >();
      let secondaryBackupIndex = 0;
      atomicBackupBase = backupBase;
      atomicStoppedSecondaries = stoppedSecondaries;
      atomicSecondaryBackups = secondaryBackups;
      atomicNewFolders = newFolders;
      atomicCapturedInisRef = capturedInis;
      const failAtomic = async (message: string): Promise<RpoDeployResult> => {
        await progress(`ERRO: ${message} Revertendo (tudo ou nada)...`);
        this.logger.warn(`Falha atômica, revertendo: ${message}`);
        // Só INIs voltam: nesta fase nenhum serviço principal foi reiniciado, então reiniciá-los aqui só
        // derrubava a produção à toa (~25 s por serviço, em sequência).
        const notReverted =
          capturedInis.length > 0
            ? await this.autoRollback(cfg, capturedInis, false)
            : [];
        const { keep: keepFolders, warning: keepWarning } = this.keepFoldersOf(
          notReverted,
          newFolders,
        );
        if (keepWarning) await progress(keepWarning);
        if (secondaryBackups.size > 0)
          await this.restoreSecondaryBackups(secondaryBackups, progress);
        const leftovers = await this.cleanupNewFolders(
          newFolders,
          progress,
          keepFolders,
        );
        await this.cleanupBackupDir(backupBase);
        // Serviços que o PACA parou para liberar o RPO de um secundário voltam mesmo com o deploy desfeito
        // (antes ficavam parados: o appserver do RPO separado só voltava com deploy bem-sucedido).
        if (stoppedSecondaries.size > 0) {
          const toBringBack = [...stoppedSecondaries];
          await progress(
            `Religando ${toBringBack.length} serviço(s) parado(s) para o deploy...`,
          );
          try {
            const { failed } = await this.restartServicesParallel(
              toBringBack,
              progress,
            );
            if (failed.length) {
              await progress(
                `ATENÇÃO: não foi possível religar ${failed.map((f) => `"${f.service}"`).join(', ')} — inicie manualmente em Serviços.`,
              );
            }
          } catch (e) {
            await progress(
              `ATENÇÃO: falha ao religar os serviços parados: ${String(e)} — inicie manualmente em Serviços.`,
            );
          }
        }
        await progress(
          keepWarning
            ? `Reversão INCOMPLETA — veja o aviso acima. Nenhum histórico foi registrado.`
            : leftovers.length
              ? `Reversão concluída (os .ini voltaram ao RPO anterior), mas ficou uma pasta temporária para apagar à mão — veja o aviso acima.`
              : `Reversão concluída — nenhuma pasta fantasma permanece, nenhum histórico foi registrado.`,
        );
        const tail =
          (keepWarning
            ? ` ${keepWarning}`
            : ' Reversão concluída (tudo ou nada).') +
          (leftovers.length
            ? ` Não consegui apagar a pasta temporária ${leftovers.map((f) => `"${f}"`).join(', ')}: apague manualmente (nenhum serviço usa essa pasta).`
            : '');
        this.audit.record({
          actor,
          action: 'Aplicação de patch',
          target: environmentId,
          result: 'failure',
          detail: {
            reason: message,
            rolledBack: !keepWarning,
            ...(notReverted.length
              ? { inisNaoRevertidos: notReverted.map((i) => i.ini) }
              : {}),
          },
        });
        await this.notify.notify(
          environmentId,
          'Aplicação de patch',
          false,
          `${message}${tail}`,
        );
        return {
          ok: false,
          error: `${message}${tail}`,
          rolledBack: !keepWarning,
          check,
          stamp,
        };
      };

      // Primeiro: cria pastas novas e reaponta os PRINCIPAIS (+ compartilhados)
      // Ordem atômica: todos os reapontamentos fáceis (Principais/shared) antes de qualquer sobrescrita destrutiva de Secundário.
      const primaryRawSet = new Set<string>(primaryEntries.filter(Boolean));
      // Antes de criar pasta nova ou reapontar qualquer coisa: os .ini dos principais aceitam gravação?
      // (falha aqui = "nada foi alterado", em vez de descobrir no meio, no slave03.)
      for (const entry of prod) {
        const isPrimary =
          primaryRawSet.has(entry.ini) ||
          primaryEntries.some((p) => parseProdIniEntry(p).ini === entry.ini);
        if (!isPrimary) continue;
        try {
          await assertIniWritable(entry.ini);
        } catch (error) {
          return await failAtomic(
            `${error instanceof Error ? error.message : String(error)} Nada foi alterado.`,
          );
        }
      }
      const pendingSecondaries: Array<{
        entry: (typeof prod)[number];
        targets: RpoSectionRef[];
        svc: string;
      }> = [];
      // Se primaryProdIni contém ::ENV, só a seção daquele env é principal; demais seções do mesmo ini são secundárias
      // Itera sobre todos os prod e classifica cada section individualmente.
      for (const entry of prod) {
        // Aborta com mensagem explícita se fallback for ambíguo (múltiplas seções sem correspondência exata)
        {
          const exact = entry.sections.filter(
            (s) => s.name.toLowerCase() === environmentId.toLowerCase(),
          );
          const envFromEntry = parseProdIniEntry(
            cfg.prodInis.find((p) => parseProdIniEntry(p).ini === entry.ini) ??
              entry.ini,
          ).env;
          if (
            !envFromEntry &&
            exact.length === 0 &&
            entry.sections.length > 1
          ) {
            const candidatos = entry.sections.map((s) => s.name).join(', ');
            this.logger.warn(
              `Serviço de produção tem múltiplos ambientes (${candidatos}). Usando o primeiro (${entry.sections[0].name}).`,
            );
            entry.sections = [entry.sections[0]];
          }
        }
        const sections = entry.sections;
        if (sections.length === 0) {
          const message = `Nenhuma seção com RPO encontrada em "${entry.ini}" para o ambiente "${environmentId}".`;
          return await failAtomic(message);
        }

        // Classifica seções desta entrada: principal vs secundário.
        // Múltiplos principais: o ::ENV de CADA item da lista vale só para a
        // própria entrada; demais seções do mesmo ini seguem secundárias.
        const primaryForEntry = primaryEntries.find(
          (p) => parseProdIniEntry(p).ini === entry.ini,
        );
        const isPrimaryIni = primaryRawSet.has(entry.ini) || !!primaryForEntry;
        const primaryEnv = primaryForEntry
          ? parseProdIniEntry(primaryForEntry).env
          : undefined;
        const rewriteTargets: Array<{ name: string; folder: string }> = [];
        const iniSections: RpoIniRewrite['sections'] = [];
        let hasRewrite = false;
        let hasOverwrite = false;
        const overwriteTargets: RpoSectionRef[] = [];

        for (const s of sections) {
          const isShared = primaryFoldersSet.has(normalizeForCompare(s.folder));
          const isPrimarySection =
            isPrimaryIni &&
            (!primaryEnv || s.name.toLowerCase() === primaryEnv.toLowerCase());
          if (isPrimarySection) {
            // Principal: pasta nova versionada
            const target = await cloneNewFolderFor(s.folder);
            rewriteTargets.push({ name: s.name, folder: target });
            iniSections.push({
              name: s.name,
              oldFolder: s.folder,
              newFolder: target,
            });
            hasRewrite = true;
          } else if (isShared) {
            // Secundário compartilhado: reaponta para MESMA pasta nova do principal (sem cópia extra)
            let target = newFolderByOldFolder.get(
              normalizeForCompare(s.folder),
            );
            if (!target) {
              // Principal ainda não criou para este folder (ordem): cria agora e reaproveita
              target = await cloneNewFolderFor(s.folder);
            }
            rewriteTargets.push({ name: s.name, folder: target });
            iniSections.push({
              name: s.name,
              oldFolder: s.folder,
              newFolder: target,
            });
            hasRewrite = true;
          } else {
            // Secundário separado: sobrescrita direta (sem pasta nova, sem rewrite de ini)
            overwriteTargets.push(s);
            hasOverwrite = true;
          }
        }

        if (hasRewrite) {
          const iniState: RpoIniRewrite = {
            ini: entry.ini,
            serviceName: cfg.iniServices[entry.ini] ?? '',
            sections: iniSections,
          };
          try {
            await progress(
              `Criando pasta nova de RPO e reapontando "${entry.ini}"...`,
            );
            const rewritten = await this.rewriteIniAtomic(
              entry.ini,
              rewriteTargets,
            );
            if (!rewritten) {
              throw new Error(
                `Nenhuma linha sourcepath= encontrada nas seções alvo de "${entry.ini}".`,
              );
            }
            inis.push(iniState);
            capturedInis.push(iniState);
            if (iniState.serviceName)
              allServicesToRestart.add(iniState.serviceName);
          } catch (error) {
            const message = `Falha ao reescrever "${entry.ini}": ${String(error)}`;
            return await failAtomic(message);
          }
        }
        if (hasOverwrite) {
          // Adia sobrescrita destrutiva para segunda fase (após todos os Principais já reapontados)
          const secondarySvc = cfg.iniServices[entry.ini]?.trim() ?? '';
          pendingSecondaries.push({
            entry,
            targets: overwriteTargets,
            svc: secondarySvc,
          });
        }
        if (!hasRewrite && !hasOverwrite) {
          const message = `Nenhuma seção com RPO encontrada em "${entry.ini}" para o ambiente "${environmentId}".`;
          return await failAtomic(message);
        }
      }
      // Segunda fase: sobrescrita de Secundários separados (com backup para rollback atômico)
      // 2a: divergência de TODOS os secundários antes de parar qualquer serviço (falhou aqui, nada foi tocado).
      for (const pending of pendingSecondaries) {
        const { targets } = pending;
        // Checagem de divergência antes de sobrescrever (só arquivos efetivos).
        // Com sobrescrita confirmada na UI (confirmDivergentOverwrite), a
        // divergência pré-existente é esperada: sobrepõe mesmo assim, com
        // backup atômico logo abaixo para rollback.
        for (const s of targets) {
          const current = await this.hashEffectiveRpo(
            s.folder,
            s.rpoFiles ?? [],
            `deploy/secundario-${s.name}`,
          );
          if (current.fallback) {
            // Sem RpoCustom declarado (ex.: `;RpoCustom=` comentado) ou arquivo efetivo inexistente: o hash cobre a
            // pasta inteira (inclui o tttm120.rpo próprio) e NUNCA bate com o do principal. discover() já trata essa
            // pasta como "conjunto próprio de RPO" (não participa da sincronia); aqui também — antes o deploy
            // abortava com "fora de sincronia" mesmo com o preflight dizendo que estava tudo igual.
            await progress(
              `Secundário "${s.name}" (${s.folder}) não declara um arquivo de RPO efetivo (RpoCustom): sincronia não verificável — será sobreposto com backup para rollback.`,
            );
            continue;
          }
          const currentHash = current.hash;
          if (currentHash === productionHash) continue;
          if (options.confirmDivergentOverwrite !== true) {
            const detail = await this.describeRpoDivergence([
              {
                folder: prodPrimaryFolder,
                hash: productionHash,
                inis: [],
                files: prodPrimaryFiles,
                fallback: prodPrimaryFiles.length === 0,
              },
              {
                folder: s.folder,
                hash: currentHash,
                inis: [],
                files: s.rpoFiles ?? [],
                fallback: (s.rpoFiles ?? []).length === 0,
              },
            ]);
            const message = `Secundário "${s.name}" fora de sincronia com o principal (${productionHash.slice(0, 8)} vs ${currentHash.slice(0, 8)}): ${s.folder}. Corrija antes de aplicar. ${detail}`;
            return await failAtomic(message);
          }
          await progress(
            `Secundário "${s.name}" (${s.folder}) está DIVERGENTE do principal — sobrescrita confirmada, será sobreposto com backup para rollback.`,
          );
        }
      }
      // 2b: espaço para o backup integral dos secundários, ANTES de parar qualquer serviço. O backup vai para o
      // disco do próprio RPO (costuma ter mais espaço que o C:); sem espaço lá, tenta a pasta de dados do PACA.
      if (pendingSecondaries.length > 0) {
        const unique = new Map<string, string>();
        for (const p of pendingSecondaries) {
          for (const s of p.targets) {
            if (existsSync(s.folder)) {
              unique.set(
                s.folder
                  .replace(/\/+/g, '\\')
                  .replace(/\\+$/, '')
                  .toLowerCase(),
                s.folder,
              );
            }
          }
        }
        let needed = 50 * 1024 * 1024;
        for (const folder of unique.values()) {
          needed += await this.folderSize(folder);
        }
        const roots: string[] = [];
        for (const folder of unique.values()) {
          const root = join(
            `${this.driveOf(folder)}\\`,
            '.paca-rpo-backup-tmp',
          );
          if (!roots.includes(root)) roots.push(root);
        }
        roots.push(join(pacaConfig.workDir, 'rpo-backup-tmp'));
        let chosen: string | null = null;
        const tried: string[] = [];
        for (const root of roots) {
          const free = await this.freeBytesOn(root);
          if (free === null || free >= needed) {
            chosen = root;
            break;
          }
          const msg = `${this.driveOf(root)} (${Math.floor(free / 1048576)} MB livres)`;
          if (!tried.includes(msg)) tried.push(msg);
        }
        if (!chosen) {
          return await failAtomic(
            `Espaço insuficiente para o backup do RPO secundário: precisa de cerca de ${Math.ceil(needed / 1048576)} MB e só há ${tried.join(', ')}. Libere espaço num desses discos e aplique de novo. Nada foi alterado.`,
          );
        }
        backupBase = join(chosen, `${environmentId}_${stamp}`);
        atomicBackupBase = backupBase;
        // 2c: para os serviços dos secundários em paralelo (cada um tem RPO próprio; antes era um por vez).
        const toStop = new Map<string, string>();
        for (const p of pendingSecondaries) {
          if (p.svc) toStop.set(p.svc, p.entry.ini);
        }
        for (const svc of toStop.keys()) stoppedSecondaries.add(svc);
        const stopResults = await Promise.allSettled(
          [...toStop].map(([svc, ini]) =>
            this.stopServiceForRpoOverwrite(svc, ini, progress),
          ),
        );
        const stopFailed = stopResults.find(
          (r): r is PromiseRejectedResult => r.status === 'rejected',
        );
        if (stopFailed) {
          // a reversão (catch do deploy) religa os serviços já parados
          throw stopFailed.reason;
        }
      }
      // 2d: backup + sobrescrita de cada secundário
      for (const pending of pendingSecondaries) {
        const { entry: pEntry, targets, svc: secondarySvc } = pending;
        for (const s of targets) {
          const norm = s.folder
            .replace(/\/+/g, '\\')
            .replace(/\\+$/, '')
            .toLowerCase();
          if (!secondaryBackups.has(norm)) {
            const safeName = `sec_${secondaryBackupIndex++}_${basename(s.folder).replace(/[^a-zA-Z0-9._-]/g, '_')}`;
            const bkp = join(backupBase, safeName);
            await mkdir(backupBase, { recursive: true });
            if (existsSync(s.folder)) {
              try {
                // Backup atômico de segurança: pasta INTEGRAL de propósito
                // (rollback garantido) — nunca copyRpoFiles() aqui.
                await this.cloneFolder(s.folder, bkp);
                this.logger.log(
                  `Backup de secundário criado: ${s.folder} -> ${bkp}`,
                );
              } catch (e) {
                const code = (e as { code?: string })?.code;
                const message =
                  code === 'ENOSPC' || /ENOSPC/.test(String(e))
                    ? `Disco ${this.driveOf(backupBase)} cheio ao criar o backup do secundário "${s.folder}" (a cópia vai para ${backupBase}). Libere espaço nesse disco e aplique de novo.`
                    : `Falha ao criar backup do secundário "${s.folder}": ${String(e)}`;
                return await failAtomic(message);
              }
            } else {
              await mkdir(bkp, { recursive: true });
            }
            secondaryBackups.set(norm, { orig: s.folder, backup: bkp });
          }
          await progress('Atualizando RPO secundário...');
          this.logger.log(
            `Sobrescrevendo secundário ${pEntry.ini} [${s.name}] ${s.folder} com ${compilaSection.folder}`,
          );
          try {
            await rm(s.folder, { recursive: true, force: true });
          } catch {}
          await mkdir(dirname(s.folder), { recursive: true });
          try {
            await this.copyRpoFiles(
              compilaSection.folder,
              s.folder,
              compilaSection.rpoFiles.length > 0
                ? compilaSection.rpoFiles
                : (s.rpoFiles ?? []),
            );
          } catch (e) {
            const message = `Falha ao sobrescrever secundário "${s.folder}": ${String(e)}`;
            return await failAtomic(message);
          }
          secondaryOverwrites.push({ ini: pEntry.ini, folder: s.folder });
        }
        const svc = secondarySvc;
        if (svc) allServicesToRestart.add(svc);
        else {
          for (const svcName of cfg.prodServices)
            allServicesToRestart.add(svcName);
        }
      }

      const newFolder =
        primaryNewFolder ??
        join(
          rpoAnchorFolder(prodPrimaryFolder, cfg.versionsBaseFolder),
          rpoFolderNameFor(
            prodPrimaryFolder,
            stamp,
            rpoAnchorFolder(prodPrimaryFolder, cfg.versionsBaseFolder),
          ),
        );

      // Reinício opcional: manual pode aplicar sem reiniciar (hot patch suportado pela TOTVS).
      // O restart SÓ acontece aqui — depois do patch validado, aplicado, inis reescritos e secundários sobrescritos com sucesso.
      // Scope 'separates': o PRINCIPAL (serviço dos usuários) NUNCA reinicia sem
      // a caixinha marcada — só os RPOs separados. O principal fica pendente
      // (restartPending) para o "Reiniciar agora" posterior.
      const restart = options.restart !== false;
      const scope: 'all' | 'separates' | 'hot' = !restart
        ? 'hot'
        : options.restartScope === 'separates'
          ? 'separates'
          : 'all';
      const principalSvc = (
        cfg.iniServices[parseProdIniEntry(primaryEntries[0] ?? '').ini] ?? ''
      ).trim();
      if (restart) {
        const services = [...allServicesToRestart].filter(Boolean);
        // Se não há serviços mapeados (iniServices vazio), fallback para inis
        const fallback = services.length
          ? services
          : inis.map((i) => i.serviceName).filter(Boolean);
        // Dedup (+ inis não cobertos, ex.: secundário sem iniServices)
        const dedup = [...new Set(fallback)];
        for (const iniState of inis) {
          if (iniState.serviceName && !dedup.includes(iniState.serviceName)) {
            dedup.push(iniState.serviceName);
          }
        }
        // 'separates': NENHUM serviço principal reinicia — não só o primeiro, mas todos os que tiveram o INI
        // reapontado (Broker, slaves, Master...). Antes só `principalSvc` ficava de fora e os slaves reiniciavam.
        const principalSvcs = new Set<string>(
          [
            principalSvc,
            ...inis.map((i) => (i.serviceName ?? '').trim()),
          ].filter(Boolean),
        );
        const toRestart =
          scope === 'separates'
            ? dedup.filter((s) => !principalSvcs.has(s))
            : dedup;
        if (!toRestart.length) {
          await progress(
            'Principal mantido a quente (sem reinício) — nenhum RPO separado mapeado para reiniciar.',
          );
        } else {
          await progress(
            scope === 'separates'
              ? `Promovendo para produção. Reiniciando ${toRestart.length} serviço(s)...`
              : `Promovendo para produção. Reiniciando ${toRestart.length || inis.length} serviço(s)...`,
          );
          atomicRestartStarted = true;
          // Serviços independentes: Promise.allSettled (falha de um não aborta os demais)
          const { failed: restartFailed } = await this.restartServicesParallel(
            toRestart,
            progress,
          );
          if (restartFailed.length) {
            throw new Error(
              `Falha ao reiniciar ${restartFailed.length} appserver(s) de produção: ${restartFailed
                .map((f) => `"${f.service}" (${f.error})`)
                .join('; ')}`,
            );
          }
          await progress('Serviços reiniciados com o novo RPO.');
        }
      } else {
        if (stoppedSecondaries.size > 0) {
          // Sem isto, um deploy pela API (ou agendado) com restart=false deixava
          // os RPOs separados parados: a tela evita forçando o reinício, mas
          // quem chama direto não.
          const toBringBack = [...stoppedSecondaries];
          await progress(
            `Reiniciando ${toBringBack.length} serviço(s) atualizado(s)...`,
          );
          const { failed } = await this.restartServicesParallel(
            toBringBack,
            progress,
          );
          if (failed.length) {
            throw new Error(
              `Falha ao religar ${failed.length} appserver(s) de RPO separado: ${failed
                .map((f) => `"${f.service}" (${f.error})`)
                .join('; ')}`,
            );
          }
        }
        await progress(
          'Promovido para produção. Aplicado sem reinício — reinicie quando desejar.',
        );
      }

      // Leitura estática barata (só INI): sem netstat/conexões neste caminho.
      const staticInfo = await this.buildKillUsersInfo(environmentId);
      // Comparador de fontes: hashes SHA-256 dos arquivos aplicados, lidos
      // do upload-dir antes da limpeza (para .ptm, o hash do próprio .ptm).
      let appliedSources: RpoAppliedSource[] = [];
      try {
        appliedSources = noPatchFiles
          ? []
          : await this.collectAppliedSources(patchPaths);
      } catch {
        appliedSources = [];
      }
      const manifest: RpoManifest = {
        environmentId,
        stamp,
        createdAt: new Date().toISOString(),
        actor,
        patchPath: removeMode
          ? `Remoção do RPO: ${removeSources.join(', ')}`
          : defragMode
            ? 'Desfragmentação do RPO'
            : patchPaths.join(', '),
        compilaService: cfg.compilaService,
        compilaServer: server,
        validateExit: validate.exitCode,
        applyExit: applied.exitCode,
        productionHash,
        compilaHashAfter,
        rpoFolder: newFolder,
        distinctPaths: distinctFolders.map((folder) => ({
          folder,
          hash: discovery.distinct.find((d) => d.folder === folder)?.hash ?? '',
        })),
        newFolders,
        inis,
        buildKillUsers: staticInfo.buildKillUsers,
        // Conexões ativas não são mais medidas nestes fluxos (netstat removido
        // por custo): null = "não medido", não 0.
        connectionsKilled: null,
        restartPending: scope === 'separates' ? true : !restart,
        restartScope: scope,
        primaryProdIni: primaryProdIni,
        ...(primaryEntries.length > 1
          ? { primaryProdInis: primaryEntries }
          : {}),
        secondaryOverwrites: secondaryOverwrites.length
          ? secondaryOverwrites
          : undefined,
        appliedSources,
        description:
          typeof options.description === 'string'
            ? options.description.slice(0, 500)
            : '',
        restartRequested: options.restartRequested,
      };
      await this.saveManifest(manifest);
      this.audit.record({
        actor,
        action: opLabel,
        target: environmentId,
        result: 'success',
        detail: {
          stamp,
          ...(removeMode ? { removedSources: removeSources } : {}),
          folder: newFolder,
          distinctPaths: distinctFolders.length,
          newFolders: newFolders.length,
          inis: inis.length,
          restart,
          restartPending: !restart,
          buildKillUsers: manifest.buildKillUsers,
          connectionsKilled: manifest.connectionsKilled,
          description: manifest.description ?? '',
          restartRequested: manifest.restartRequested ?? null,
          restartScope: manifest.restartScope ?? null,
          ...(dictCopiedCount > 0 ? { dictCopied: dictCopiedCount } : {}),
        },
      });
      await this.notify.notify(
        environmentId,
        opLabel,
        true,
        `Concluído: ${basename(newFolder)} — ${distinctFolders.length} ambiente(s) atualizado(s)${restart ? ', reiniciados.' : ', sem reinício.'}`,
      );
      await progress(
        `Concluído: ${basename(newFolder)} — ${distinctFolders.length} ambiente(s) atualizado(s).`,
      );
      // Limpeza do backup temporário em caso de sucesso (não deve virar lixo em disco)
      if (atomicBackupBase) await this.cleanupBackupDir(atomicBackupBase);
      // Item 4 — retenção configurável de backups (só após sucesso, nunca em falha/revert)
      try {
        await this.pruneRetention(environmentId, progress);
      } catch (e) {
        this.logger.warn(`Falha na retenção de backups: ${String(e)}`);
      }
      return {
        ok: true,
        folder: newFolder,
        stamp,
        restartPending: !restart,
        log: `${validate.stdout}\n${applied.stdout}`,
        check,
        ...(dictCopyError ? { dictCopyError } : {}),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const stack = error instanceof Error ? error.stack : undefined;
      this.logger.error(
        `ERRO inesperado no deploy de "${environmentId}": ${message}`,
        stack ?? message,
      );
      await progress(`ERRO inesperado: ${message}`);
      if (stack) await progress(stack);
      // Rollback atômico completo em erro inesperado (inclui restart failures)
      const inisToRollback = atomicCapturedInisRef ?? capturedInis;
      let notRevertedInis: RpoIniRewrite[] = [];
      if (inisToRollback.length > 0) {
        // Só reinicia a produção se o reinício já tinha começado: antes disso os serviços seguem no RPO antigo.
        notRevertedInis = await this.autoRollback(
          cfg,
          inisToRollback,
          atomicRestartStarted,
        );
      }
      const keepInfo = this.keepFoldersOf(
        notRevertedInis,
        atomicNewFolders ?? [],
      );
      if (keepInfo.warning) await progress(keepInfo.warning);
      if (atomicSecondaryBackups && atomicSecondaryBackups.size > 0) {
        await this.restoreSecondaryBackups(atomicSecondaryBackups, progress);
      }
      // Serviços de secundários parados para o deploy voltam (o reinício geral, se ocorreu, já os religou)
      if (!atomicRestartStarted && atomicStoppedSecondaries?.size) {
        try {
          await this.restartServicesParallel(
            [...atomicStoppedSecondaries],
            progress,
          );
        } catch {
          /* best-effort: o painel mostra o estado dos serviços */
        }
      }
      if (atomicNewFolders && atomicNewFolders.length > 0) {
        await this.cleanupNewFolders(atomicNewFolders, progress, keepInfo.keep);
      }
      if (atomicBackupBase) await this.cleanupBackupDir(atomicBackupBase);
      await progress(
        keepInfo.warning
          ? `Reversão INCOMPLETA — veja o aviso acima.`
          : `Reversão concluída (tudo ou nada) — nenhuma pasta fantasma permanece.`,
      );
      const finalTail = keepInfo.warning
        ? ` ${keepInfo.warning}`
        : ' Reversão concluída (tudo ou nada).';
      this.audit.record({
        actor,
        action: 'Aplicação de patch',
        target: environmentId,
        result: 'failure',
        detail: {
          reason: message,
          rolledBack:
            !keepInfo.warning &&
            (inisToRollback.length > 0 ||
              (atomicSecondaryBackups?.size ?? 0) > 0 ||
              (atomicNewFolders?.length ?? 0) > 0),
          ...(notRevertedInis.length
            ? { inisNaoRevertidos: notRevertedInis.map((i) => i.ini) }
            : {}),
        },
      });
      await this.notify.notify(
        environmentId,
        'Aplicação de patch',
        false,
        `Falha no deploy: ${message}${finalTail}`,
      );
      return {
        ok: false,
        error: `${message}${finalTail}`,
        rolledBack: !keepInfo.warning,
        check,
        stamp,
      };
    }
  }

  private async autoRollback(
    cfg: RpoConfig,
    inis: RpoIniRewrite[],
    restartServices = true,
  ): Promise<RpoIniRewrite[]> {
    this.logger.warn(`Rollback automático do deploy (${inis.length} ini(s)).`);
    // INIs que NÃO voltaram ao RPO anterior (ainda apontam para a pasta nova): quem chama não pode apagá-la.
    const notReverted: RpoIniRewrite[] = [];
    for (const iniState of inis) {
      try {
        const rewritten = await this.rewriteIniAtomic(
          iniState.ini,
          iniState.sections.map((s) => ({
            name: s.name,
            folder: s.oldFolder,
          })),
        );
        if (!rewritten) {
          notReverted.push(iniState);
          this.logger.error(
            `Rollback automático não encontrou linha sourcepath= para reverter em "${iniState.ini}" — revise manualmente, o ambiente pode ter ficado apontando para a pasta nova.`,
          );
        }
      } catch (error) {
        notReverted.push(iniState);
        this.logger.error(
          `Falha no rollback de "${iniState.ini}": ${String(error)}`,
        );
      }
      if (restartServices && iniState.serviceName) {
        try {
          await this.restartService(iniState.serviceName);
        } catch (error) {
          this.logger.error(
            `Falha ao subir "${iniState.serviceName}" após rollback: ${String(error)}`,
          );
        }
      }
    }
    return notReverted;
  }

  /**
   * Pastas novas de RPO que NÃO podem ser apagadas na reversão: algum `.ini` que não voltou ainda aponta para
   * elas (apagar deixaria o appserver sem RPO no próximo reinício). Devolve também o aviso para o operador.
   */
  private keepFoldersOf(
    notReverted: RpoIniRewrite[],
    folders: Array<{ oldFolder: string; newFolder: string }>,
  ): { keep: Set<string>; warning: string } {
    const keep = new Set<string>();
    for (const st of notReverted) {
      for (const sec of st.sections)
        keep.add(normalizeForCompare(sec.newFolder));
    }
    const kept = folders.filter((f) =>
      keep.has(normalizeForCompare(f.newFolder)),
    );
    const warning = notReverted.length
      ? `ATENÇÃO: ${notReverted.length} arquivo(s) .ini não voltaram ao RPO anterior e continuam apontando para a pasta nova (${notReverted.map((i) => i.ini).join('; ')}). ` +
        `A pasta nova foi MANTIDA${kept.length ? ` (${kept.map((f) => f.newFolder).join('; ')})` : ''}. ` +
        `Restaure o SourcePath pelo backup em Arquivos .ini (Restaurar backup) antes de reiniciar esses serviços.`
      : '';
    return { keep, warning };
  }

  private async restoreSecondaryBackups(
    backups: Map<string, { orig: string; backup: string }>,
    progress?: (msg: string) => Promise<void>,
  ): Promise<void> {
    for (const [, { orig, backup }] of backups) {
      try {
        if (!existsSync(backup)) continue;
        if (progress)
          await progress(
            `Restaurando secundário "${orig}" a partir do backup...`,
          );
        this.logger.log(`Restaurando secundário ${orig} a partir de ${backup}`);
        try {
          await rm(orig, { recursive: true, force: true });
        } catch {}
        await mkdir(dirname(orig), { recursive: true });
        // Restore do backup atômico: pasta INTEGRAL de propósito (o backup
        // foi feito integral; restaurar só os efetivos perderia arquivos).
        await this.cloneFolder(backup, orig);
      } catch (e) {
        this.logger.error(
          `Falha ao restaurar secundário ${orig}: ${String(e)}`,
        );
        if (progress)
          await progress(`Falha ao restaurar secundário ${orig}: ${String(e)}`);
      }
    }
  }

  private async cleanupNewFolders(
    folders: Array<{ oldFolder: string; newFolder: string }>,
    progress?: (msg: string) => Promise<void>,
    keep?: Set<string>,
  ): Promise<string[]> {
    // Pastas que NÃO foi possível apagar (arquivo em uso: antivírus/indexador logo após a cópia). Sem isso a pasta
    // ficava no disco como "sem registro" no histórico e a falha da limpeza passava em branco.
    const leftovers: string[] = [];
    for (const entry of folders) {
      if (keep?.has(normalizeForCompare(entry.newFolder))) continue;
      try {
        if (existsSync(entry.newFolder)) {
          // maxRetries/retryDelay: o rm repete em EBUSY/EPERM/ENOTEMPTY (bloqueio passageiro logo após copiar ~1 GB)
          await rm(entry.newFolder, {
            recursive: true,
            force: true,
            maxRetries: 8,
            retryDelay: 400,
          });
          this.logger.log(
            `Pasta temporária de deploy removida (rollback): ${entry.newFolder}`,
          );
          if (progress)
            await progress(
              `Pasta temporária removida (rollback): ${entry.newFolder}`,
            );
        }
      } catch (e) {
        leftovers.push(entry.newFolder);
        this.logger.warn(
          `Falha ao remover pasta temporária ${entry.newFolder}: ${String(e)}`,
        );
        if (progress) {
          await progress(
            `ATENÇÃO: não consegui apagar a pasta temporária "${entry.newFolder}" (arquivo em uso por outro programa?). ` +
              `Ela NÃO está em uso por nenhum serviço — apague manualmente; no histórico ela aparece como "sem registro".`,
          );
        }
      }
    }
    return leftovers;
  }

  private async cleanupBackupDir(backupBase: string): Promise<void> {
    try {
      if (backupBase && existsSync(backupBase)) {
        await rm(backupBase, { recursive: true, force: true });
        this.logger.log(`Backup temporário removido: ${backupBase}`);
      }
    } catch {}
  }

  private getRetentionLimit(environmentId: string): number {
    const DEFAULT_N = 10;
    const rawGlobal =
      this.settings.get('rpo.retention') ?? this.settings.get('rpoRetention');
    const rawEnv = this.settings.get(`rpo.${environmentId}.retention`);
    const raw = rawEnv ?? rawGlobal;
    if (raw == null || String(raw).trim() === '') return DEFAULT_N;
    const n = Number(String(raw).trim());
    if (!Number.isFinite(n) || n < 1) return DEFAULT_N;
    return Math.min(100, Math.max(1, Math.floor(n)));
  }

  private async pruneRetention(
    environmentId: string,
    progress?: (msg: string) => Promise<void>,
  ): Promise<void> {
    const limit = this.getRetentionLimit(environmentId);
    const history = await this.listHistory(environmentId);
    if (history.length <= limit) return;
    // Determina pastas ativas no momento para proteção (nunca apagar ativa, mesmo se for a mais antiga)
    const activeFolders = new Set<string>();
    try {
      const cfg = this.getConfig(environmentId);
      if (cfg) {
        const prod = await this.resolveProd(cfg);
        for (const entry of prod) {
          let secs = this.sectionsWithFolder(
            (await IniFile.read(entry.ini)).document,
          );
          // filtra por ambiente irmão se houver ::ENV
          const rawEntry = cfg.prodInis.find(
            (p) => parseProdIniEntry(p).ini === entry.ini,
          );
          const envSuffix = rawEntry
            ? parseProdIniEntry(rawEntry).env
            : undefined;
          if (envSuffix) {
            const exact = secs.filter(
              (s) => s.name.toLowerCase() === envSuffix.toLowerCase(),
            );
            if (exact.length) secs = exact;
          } else {
            // Não filtra por environmentId (serviço não é ambiente)
          }
          for (const s of secs) {
            activeFolders.add(
              s.folder.replace(/\/+/g, '\\').replace(/\\+$/, '').toLowerCase(),
            );
          }
        }
      }
    } catch {}
    // Fallback: se não conseguiu determinar ativas, usa distinct do history mais recente
    if (activeFolders.size === 0 && history[0]) {
      for (const f of history[0].manifest.distinctPaths ?? []) {
        if (f.folder)
          activeFolders.add(
            f.folder.replace(/\/+/g, '\\').replace(/\\+$/, '').toLowerCase(),
          );
      }
      if (history[0].manifest.rpoFolder)
        activeFolders.add(
          history[0].manifest.rpoFolder
            .replace(/\/+/g, '\\')
            .replace(/\\+$/, '')
            .toLowerCase(),
        );
    }
    const toDelete = history.slice(limit);
    for (const entry of toDelete) {
      const rpoNorm = (entry.manifest.rpoFolder || '')
        .replace(/\/+/g, '\\')
        .replace(/\\+$/, '')
        .toLowerCase();
      if (rpoNorm && activeFolders.has(rpoNorm)) {
        this.logger.log(
          `Retenção: pulando pasta ativa ${entry.manifest.rpoFolder} (stamp ${entry.stamp})`,
        );
        if (progress)
          await progress(
            `Retenção: mantendo pasta ativa ${entry.manifest.rpoFolder}`,
          );
        continue;
      }
      const foldersToRemove = new Set<string>();
      if (entry.manifest.rpoFolder)
        foldersToRemove.add(entry.manifest.rpoFolder);
      for (const nf of entry.manifest.newFolders ?? [])
        if (nf.newFolder) foldersToRemove.add(nf.newFolder);
      // Para entradas sintéticas (sem manifest), usa rpoFolder já incluído
      for (const f of [...foldersToRemove]) {
        const n = f.replace(/\/+/g, '\\').replace(/\\+$/, '').toLowerCase();
        if (activeFolders.has(n)) {
          this.logger.log(`Retenção: pulando pasta ativa ${f}`);
          foldersToRemove.delete(f);
        }
      }
      for (const folder of foldersToRemove) {
        try {
          if (existsSync(folder)) {
            await rm(folder, { recursive: true, force: true });
            this.logger.log(
              `Retenção: pasta antiga removida ${folder} (stamp ${entry.stamp})`,
            );
            if (progress) await progress(`Limpeza: versão antiga removida.`);
          }
        } catch (e) {
          this.logger.warn(`Retenção falha ao remover ${folder}: ${String(e)}`);
        }
      }
      try {
        const mp = this.manifestPath(environmentId, entry.stamp);
        if (existsSync(mp)) {
          await rm(mp, { force: true });
          this.logger.log(`Retenção: manifest removido ${mp}`);
        }
      } catch (e) {
        this.logger.warn(
          `Retenção falha manifest ${entry.stamp}: ${String(e)}`,
        );
      }
    }
    this.logger.log(
      `Retenção aplicada: limite ${limit}, removidas ${toDelete.length} versões antigas (protegida ativa se necessário).`,
    );
    if (progress)
      await progress(
        `Limpeza automática: ${toDelete.length} versão(ões) antiga(s) removida(s).`,
      );
  }

  private async restartService(serviceName: string): Promise<void> {
    this.logger.log(`Reiniciando produção: "${serviceName}".`);
    const result = await this.sc.restart(serviceName);
    if (result.stuck) {
      throw new StuckServiceError(serviceName, result.stuck.pid);
    }
    if (!result.found || result.state === 'UNKNOWN') {
      throw new Error(
        `Falha ao reiniciar "${serviceName}" (estado ${result.state}).`,
      );
    }
  }

  /**
   * Reinicia N serviços independentes em paralelo (Item 4).
   * Cada `restart()` já tem timeout próprio (stop 45s + start 45s), então o
   * paralelismo é seguro: usa `Promise.allSettled` para que a falha de um
   * serviço NÃO aborte os demais — os erros são coletados e devolvidos no
   * final para o chamador decidir (throw / best-effort / agregado).
   * Log indica cada serviço individualmente (início/fim/ok/falha com nome).
   */
  private async restartServicesParallel(
    serviceNames: string[],
    progress?: (msg: string) => Promise<void>,
  ): Promise<{
    ok: string[];
    failed: Array<{ service: string; error: string }>;
  }> {
    const names = [
      ...new Set(
        serviceNames
          .map((s) => s?.trim())
          .filter((s): s is string => Boolean(s)),
      ),
    ];
    if (!names.length) return { ok: [], failed: [] };
    if (progress) {
      await progress(
        `Reiniciando ${names.length} serviço(s) em paralelo: ${names.join(', ')}...`,
      );
    }
    this.logger.log(
      `Reiniciando ${names.length} serviço(s) em paralelo: ${names.join(', ')}.`,
    );
    const settled = await Promise.allSettled(
      names.map(async (svc) => {
        this.logger.log(`Reiniciando produção (paralelo): "${svc}".`);
        await this.restartService(svc);
        this.logger.log(`Produção reiniciada (paralelo): "${svc}".`);
      }),
    );
    const ok: string[] = [];
    const failed: Array<{ service: string; error: string }> = [];
    for (let i = 0; i < names.length; i++) {
      const svc = names[i];
      const r = settled[i];
      if (r.status === 'fulfilled') {
        ok.push(svc);
        if (progress) await progress(`Reiniciado: ${svc}`);
      } else {
        const err =
          r.reason instanceof Error ? r.reason.message : String(r.reason);
        failed.push({ service: svc, error: err });
        this.logger.error(`Falha ao reiniciar "${svc}" (paralelo): ${err}`);
        if (progress) await progress(`FALHA ao reiniciar "${svc}": ${err}`);
      }
    }
    if (failed.length) {
      this.logger.warn(
        `Reinício em paralelo concluído com ${failed.length} falha(s) de ${names.length}: ${failed.map((f) => f.service).join(', ')}.`,
      );
    } else {
      this.logger.log(
        `Reinício em paralelo concluído: ${names.length} serviço(s).`,
      );
    }
    return { ok, failed };
  }

  /**
   * Helper compartilhado entre deploy e rollback: para o serviço Windows do
   * RPO secundário antes de sobrescrever o conteúdo do disco (evita EBUSY).
   * Mesma lógica nos dois fluxos — evita que correção em um esqueça o outro.
   * `label` só troca o substantivo nas mensagens de log ("secundário" ou
   * "compila"); comportamento idêntico.
   */
  private async stopServiceForRpoOverwrite(
    serviceName: string,
    iniPath: string,
    progress?: (msg: string) => Promise<void>,
    label = 'secundário',
  ): Promise<void> {
    const svc = serviceName.trim();
    if (!svc) return;
    try {
      const st = await this.sc.query(svc);
      if (st.found && st.state === 'RUNNING') {
        if (progress)
          await progress(
            `Parando serviço do RPO ${label} "${svc}" para liberar o RPO...`,
          );
        this.logger.log(
          `Parando ${label} "${svc}" para liberar RPO antes de sobrescrever ${iniPath}`,
        );
        const stopped = await this.sc.stop(svc);
        if (stopped.stuck) throw new StuckServiceError(svc, stopped.stuck.pid);
      } else if (st.found) {
        this.logger.log(
          `Serviço ${label} "${svc}" já está ${st.state}, prosseguindo com sobrescrita.`,
        );
      } else {
        this.logger.warn(
          `Serviço ${label} "${svc}" não encontrado, tentando sobrescrever mesmo assim.`,
        );
      }
    } catch (e) {
      // Serviço preso em "Parando…": sobrescrever o RPO em uso só falharia adiante, com erro pior
      if (e instanceof StuckServiceError) throw e;
      this.logger.warn(
        `Falha ao parar serviço ${label} "${svc}": ${String(e)} — tentando sobrescrever mesmo assim.`,
      );
    }
  }

  /**
   * Realinha o compila ao principal revertido pelo rollback: copia a pasta do
   * principal (já reapontada nos INIs) sobre a pasta do compila, parando o
   * serviço do compila antes (evita EBUSY, mesmo padrão dos secundários) e
   * subindo depois. Sem isso, o patch seguinte acusa divergência no
   * clone-preview (compilaHash !== productionHash) e exige confirmação +
   * restart do compila. Rollback é ação destrutiva já confirmada — sem
   * confirmação nova, só log. Falha aqui NÃO desfaz o rollback do principal
   * (já concluído): lança erro de rollback parcial para o chamador sinalizar
   * sem silenciar.
   */
  private async realignCompilaAfterRollback(
    cfg: RpoConfig,
    sourceFolder: string,
    logs: string[],
    alreadyRestarted: Set<string>,
  ): Promise<void> {
    if (!cfg.compilaIni?.trim()) {
      logs.push('Compila não configurado — realinhamento pulado.');
      return;
    }
    let compilaFolder: string;
    let compilaIni: string;
    let compilaRpoFiles: string[] = [];
    try {
      const compila = await this.resolveCompila(cfg);
      compilaFolder = compila.folder;
      compilaIni = compila.ini;
      compilaRpoFiles = compila.rpoFiles ?? [];
    } catch (e) {
      logs.push(`FALHA ao realinhar o compila: ${String(e)}`);
      throw new Error(
        `Rollback parcial: principal já revertido, mas não foi possível resolver a pasta do compila (${String(e)}).`,
      );
    }
    if (
      this.normalizeRpoPath(compilaFolder) ===
      this.normalizeRpoPath(sourceFolder)
    ) {
      logs.push(
        'Compila já compartilha a pasta do principal revertido — nada a copiar.',
      );
      return;
    }
    if (!existsSync(sourceFolder)) {
      logs.push(
        `FALHA ao realinhar o compila: pasta do principal revertido "${sourceFolder}" não existe mais.`,
      );
      throw new Error(
        `Rollback parcial: principal já revertido, mas a pasta do principal revertido "${sourceFolder}" não existe mais para realinhar o compila.`,
      );
    }
    const compilaService = cfg.compilaService?.trim() ?? '';
    const prodIniPaths = new Set(
      cfg.prodInis.map((p) => this.normalizeRpoPath(parseProdIniEntry(p).ini)),
    );
    const prodServices = new Set([
      ...cfg.prodServices.map((s) => s.trim()).filter(Boolean),
      ...Object.values(cfg.iniServices)
        .map((s) => s.trim())
        .filter(Boolean),
      ...alreadyRestarted,
    ]);
    // Ambiente-irmão: compila divide serviço/processo com a produção (mesmo
    // serviço ou mesmo .ini). O restart desse serviço já faz parte do resumo
    // do rollback — só anota a colateral no log.
    const shared =
      (compilaService !== '' && prodServices.has(compilaService)) ||
      prodIniPaths.has(this.normalizeRpoPath(compilaIni));
    const siblingNote = shared
      ? ` (serviço "${compilaService || compilaIni}" compartilhado com ambiente-irmão de produção — restart incluído no resumo do rollback)`
      : '';
    if (compilaService) {
      await this.stopServiceForRpoOverwrite(
        compilaService,
        compilaIni,
        undefined,
        'compila',
      );
    }
    try {
      try {
        await rm(compilaFolder, { recursive: true, force: true });
      } catch {}
      await mkdir(dirname(compilaFolder), { recursive: true });
      await this.copyRpoFiles(sourceFolder, compilaFolder, compilaRpoFiles);
    } catch (e) {
      const principalDone = logs.join(' | ') || 'nenhum';
      logs.push(
        `FALHA ao realinhar o compila "${compilaFolder}" ← "${sourceFolder}": ${String(e)} (principal já revertido: ${principalDone})`,
      );
      throw new Error(
        `Rollback parcial: principal já revertido [${principalDone}], mas falha ao realinhar o compila "${compilaFolder}" (EBUSY?): ${String(e)} — copie manualmente de "${sourceFolder}" ou reaplique o patch.`,
      );
    }
    logs.push(
      `compila realinhado ao principal revertido: ${compilaFolder} ← ${sourceFolder}${siblingNote}`,
    );
    this.logger.log(
      `Compila realinhado ao principal revertido: ${compilaFolder} ← ${sourceFolder}.`,
    );
    if (compilaService) {
      try {
        await this.sc.start(compilaService);
        logs.push(
          `Compila "${compilaService}" reiniciado após realinhamento${shared ? ' (ambiente-irmão de produção reiniciado junto — mesmo serviço/processo)' : ''}.`,
        );
      } catch (e) {
        logs.push(
          `FALHA ao subir o compila "${compilaService}" após realinhamento: ${String(e)}`,
        );
        throw new Error(
          `Rollback parcial: principal já revertido e compila copiado, mas falha ao subir "${compilaService}": ${String(e)} — suba o serviço manualmente.`,
        );
      }
    }
  }

  private async saveManifest(manifest: RpoManifest): Promise<void> {
    const path = this.manifestPath(manifest.environmentId, manifest.stamp);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(manifest, null, 2), 'utf8');
    this.logger.log(`Manifest gravado: ${path}`);
  }

  // -------------------------------------------------------------- rollback

  /** Avisa quem guarda cópia do conteúdo do RPO (ex.: Inspetor de Objetos) que ele mudou. */
  // ------------------------------------------------------- promover RPO

  /**
   * Plano da promoção: de onde vem o RPO (pasta do Principal da etiqueta de
   * origem) e para onde vai (cada pasta de RPO de produção da etiqueta de
   * destino, com os serviços que a usam). Não altera nada.
   */
  /**
   * Ambientes que podem ser origem/destino numa etiqueta: toda seção com
   * SourcePath de todos os .ini de produção configurados, EXCETO o que está
   * definido como compila (compila nunca é promovido nem sobrescrito aqui).
   */
  async listPromoteEnvironments(
    tag: EnvKey,
  ): Promise<
    | { ok: true; rpoEnv: string; environments: RpoPromoteEnvironment[] }
    | { ok: false; error: string }
  > {
    const label = ENV_LABEL[tag];
    const rpoEnv = this.settings.resolveEnv(tag, 'rpoEnv');
    if (!rpoEnv) {
      return {
        ok: false,
        error: `${label} não tem ambiente de RPO configurado (Configurações › ${label}).`,
      };
    }
    const cfg = this.getConfig(rpoEnv);
    if (!cfg || !cfg.prodInis.length) {
      return {
        ok: false,
        error: `${label} não tem appservers de produção configurados em Patchs / Fontes.`,
      };
    }
    let compilaIni = '';
    let compilaName = '';
    if (cfg.compilaIni?.trim()) {
      compilaIni = this.normalizeRpoPath(cfg.compilaIni);
      compilaName = (cfg.compilaEnvironment ?? '').trim().toLowerCase();
      try {
        compilaName = (
          await this.resolveCompila(cfg)
        ).sectionName.toLowerCase();
      } catch {
        /* usa o que está configurado */
      }
    }
    const seen = new Set<string>();
    const environments: RpoPromoteEnvironment[] = [];
    // Appservers configurados como produção + todo .ini com SourcePath na pasta
    // bin da etiqueta (o operador pode não ter cadastrado todos em Patchs / Fontes).
    const iniList = [
      ...cfg.prodInis.map((r) => parseProdIniEntry(r).ini),
      ...this.scanIniFiles(this.settings.resolveEnv(tag, 'binPath')),
    ];
    for (const ini of iniList) {
      const key = this.normalizeRpoPath(ini);
      if (seen.has(key)) continue;
      seen.add(key);
      let sections: RpoSectionRef[];
      let iniFile: IniFile;
      try {
        iniFile = await IniFile.read(ini);
        sections = this.sectionsWithFolder(iniFile.document);
      } catch {
        continue;
      }
      if (!sections.length) continue;
      const configured = cfg.iniServices?.[ini]?.trim();
      const services = configured
        ? [configured]
        : [iniFile.getServiceName()?.trim() || basename(dirname(ini))];
      for (const s of sections) {
        const isCompila =
          compilaIni !== '' &&
          key === compilaIni &&
          (compilaName === '' || s.name.toLowerCase() === compilaName);
        if (isCompila) continue;
        environments.push({
          id: `${ini}::${s.name}`,
          ini,
          name: s.name,
          folder: s.folder,
          services,
          sharedWith: sections.filter((o) => o !== s).map((o) => o.name),
        });
      }
    }
    return { ok: true, rpoEnv, environments };
  }

  /** .ini sob a pasta bin (até 3 níveis), para enumerar ambientes não cadastrados. */
  private scanIniFiles(binPath: string | undefined, maxDepth = 3): string[] {
    const out: string[] = [];
    if (!binPath?.trim()) return out;
    const walk = (dir: string, depth: number): void => {
      let entries: Dirent[];
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const full = join(dir, e.name);
        if (e.isDirectory()) {
          if (depth < maxDepth) walk(full, depth + 1);
        } else if (e.isFile() && e.name.toLowerCase().endsWith('.ini')) {
          out.push(full);
        }
      }
    };
    walk(binPath, 0);
    return out.sort();
  }

  async planPromote(
    from: EnvKey,
    to: EnvKey,
    kind: RpoPromoteKind = 'both',
    choice: RpoPromoteChoice = {},
  ): Promise<
    { ok: true; plan: RpoPromotePlan } | { ok: false; error: string }
  > {
    if (from === to) {
      return { ok: false, error: 'Origem e destino precisam ser diferentes.' };
    }
    const label = (k: EnvKey): string => ENV_LABEL[k];
    const fromRpoEnv = this.settings.resolveEnv(from, 'rpoEnv');
    const toRpoEnv = this.settings.resolveEnv(to, 'rpoEnv');
    if (!fromRpoEnv) {
      return {
        ok: false,
        error: `${label(from)} não tem ambiente de RPO configurado (Configurações › ${label(from)}).`,
      };
    }
    if (!toRpoEnv) {
      return {
        ok: false,
        error: `${label(to)} não tem ambiente de RPO configurado (Configurações › ${label(to)}).`,
      };
    }
    const srcCfg = this.getConfig(fromRpoEnv);
    const dstCfg = this.getConfig(toRpoEnv);
    if (!srcCfg || !srcCfg.prodInis.length) {
      return {
        ok: false,
        error: `${label(from)} não tem appservers de produção configurados em Patchs / Fontes.`,
      };
    }
    if (!dstCfg || !dstCfg.prodInis.length) {
      return {
        ok: false,
        error: `${label(to)} não tem appservers de produção configurados em Patchs / Fontes.`,
      };
    }
    let sourceFolder: string | undefined;
    let sourceEnvName: string | undefined;
    if (choice.fromEnv) {
      const listed = await this.listPromoteEnvironments(from);
      if (!listed.ok) return listed;
      const env = listed.environments.find((e) => e.id === choice.fromEnv);
      if (!env) {
        return {
          ok: false,
          error: `O ambiente de origem escolhido não existe em ${label(from)} (ou é o compila, que não pode ser promovido).`,
        };
      }
      sourceFolder = env.folder;
      sourceEnvName = env.name;
    } else {
      sourceFolder = (await this.principalSourceFolders(srcCfg))[0];
    }
    if (!sourceFolder || !existsSync(sourceFolder)) {
      return {
        ok: false,
        error: `Pasta de RPO de ${label(from)} não encontrada${sourceFolder ? `: ${sourceFolder}` : ''}.`,
      };
    }
    const allNames = this.listSiblingRpoFiles(sourceFolder);
    if (!allNames.length) {
      return {
        ok: false,
        error: `A pasta de RPO de ${label(from)} não tem arquivos .rpo: ${sourceFolder}.`,
      };
    }
    const rpoNames = allNames.filter((n) =>
      kind === 'both'
        ? true
        : kind === 'custom'
          ? isCustomRpoName(n)
          : !isCustomRpoName(n),
    );
    if (!rpoNames.length) {
      return {
        ok: false,
        error: `A pasta de RPO de ${label(from)} não tem RPO ${kind === 'custom' ? 'custom' : 'padrão'} (${allNames.join(', ')}).`,
      };
    }
    const rpoFiles = rpoNames.map((name) => {
      const st = statSync(join(sourceFolder, name));
      return { name, size: st.size, mtime: st.mtime.toISOString() };
    });
    const byFolder = new Map<
      string,
      { folder: string; services: Set<string>; inis: Set<string> }
    >();
    let targetEnvNames: string[] | undefined;
    let alsoRestarted: string[] | undefined;
    if (choice.toEnvs?.length) {
      const listed = await this.listPromoteEnvironments(to);
      if (!listed.ok) return listed;
      const chosen: RpoPromoteEnvironment[] = [];
      for (const id of choice.toEnvs) {
        const env = listed.environments.find((e) => e.id === id);
        if (!env) {
          return {
            ok: false,
            error: `O ambiente de destino escolhido não existe em ${label(to)} (ou é o compila, que não recebe RPO por aqui).`,
          };
        }
        chosen.push(env);
      }
      const names = chosen.map((e) => e.name);
      for (const env of chosen) {
        const key = this.normalizeRpoPath(env.folder);
        const t = byFolder.get(key) ?? {
          folder: env.folder,
          services: new Set<string>(),
          inis: new Set<string>(),
        };
        env.services.forEach((s) => t.services.add(s));
        t.inis.add(env.ini);
        byFolder.set(key, t);
      }
      targetEnvNames = names;
      alsoRestarted = [
        ...new Set(
          chosen.flatMap((e) => e.sharedWith).filter((n) => !names.includes(n)),
        ),
      ];
    } else {
      let prod: Array<{ ini: string; sections: RpoSectionRef[] }>;
      try {
        prod = await this.resolveProd(dstCfg);
      } catch (e) {
        return {
          ok: false,
          error: `Appservers de ${label(to)} sem RPO válido: ${e instanceof Error ? e.message : String(e)}`,
        };
      }
      for (const entry of prod) {
        const svc = this.servicesOfInis(dstCfg, [entry.ini])[0];
        for (const s of entry.sections) {
          const key = this.normalizeRpoPath(s.folder);
          const t = byFolder.get(key) ?? {
            folder: s.folder,
            services: new Set<string>(),
            inis: new Set<string>(),
          };
          if (svc) t.services.add(svc);
          t.inis.add(entry.ini);
          byFolder.set(key, t);
        }
      }
    }
    if (byFolder.has(this.normalizeRpoPath(sourceFolder))) {
      return {
        ok: false,
        error: `${label(to)} usa a mesma pasta de RPO de ${label(from)} (${sourceFolder}); não há o que promover.`,
      };
    }
    return {
      ok: true,
      plan: {
        from,
        to,
        kind,
        fromRpoEnv,
        toRpoEnv,
        sourceFolder,
        sourceEnvName,
        targetEnvNames,
        alsoRestarted,
        rpoFiles,
        targets: [...byFolder.values()].map((t) => ({
          folder: t.folder,
          services: [...t.services],
          inis: [...t.inis],
        })),
      },
    };
  }

  /**
   * Promover RPO (como no TCloud): copia o RPO já validado de uma etiqueta
   * (normalmente Produção) por cima do RPO de Homologação/Desenvolvimento,
   * sem reaplicar patch e sem guardar histórico. Troca atômica por arquivo:
   * copia para `*.paca-new` com serviços ainda no ar, confere tamanho, só
   * então para os serviços, troca (`.paca-old` guarda o anterior até o fim) e
   * sobe de volta os que estavam rodando. Qualquer falha desfaz a troca.
   */
  async promoteRpo(
    from: EnvKey,
    to: EnvKey,
    actor = 'web-ui',
    kind: RpoPromoteKind = 'both',
    choice: RpoPromoteChoice = {},
  ): Promise<RpoPromoteResult> {
    const planned = await this.planPromote(from, to, kind, choice);
    if (!planned.ok) return { ok: false, error: planned.error };
    const plan = planned.plan;
    if (!this.acquireLock(plan.toRpoEnv, 'deploy', actor)) {
      return {
        ok: false,
        error: `Já existe uma operação de RPO em andamento para "${plan.toRpoEnv}". Aguarde a conclusão antes de tentar novamente.`,
      };
    }
    const log: string[] = [];
    const say = (m: string): void => {
      log.push(m);
      this.logger.log(`Promover RPO ${from}→${to}: ${m}`);
    };
    const staged: Array<{ dir: string; name: string }> = [];
    const swapped: Array<{ dir: string; name: string; hadOld: boolean }> = [];
    const wasRunning: string[] = [];
    const stopped: string[] = [];
    let result: RpoPromoteResult;
    try {
      // 1) Espaço livre: o novo RPO fica ao lado do atual até a troca.
      const need = plan.rpoFiles.reduce((s, f) => s + f.size, 0);
      for (const t of plan.targets) {
        const free = await this.freeBytesOn(t.folder);
        if (free !== null && free < need * 1.05) {
          throw new Error(
            `Espaço insuficiente em ${this.driveOf(t.folder)}: livre ${Math.round(free / 1048576)} MB, necessário ${Math.round((need * 1.05) / 1048576)} MB.`,
          );
        }
      }
      // 2) Copia para *.paca-new (serviços seguem no ar) e confere o tamanho.
      for (const t of plan.targets) {
        await mkdir(t.folder, { recursive: true });
        for (const f of plan.rpoFiles) {
          const tmp = join(t.folder, `${f.name}.paca-new`);
          say(`copiando ${f.name} para ${t.folder}`);
          staged.push({ dir: t.folder, name: f.name });
          await copyFile(join(plan.sourceFolder, f.name), tmp);
          const got = statSync(tmp).size;
          if (got !== f.size) {
            throw new Error(
              `cópia de ${f.name} para "${t.folder}" ficou com ${got} bytes (origem ${f.size}).`,
            );
          }
        }
      }
      // 3) Para os serviços que estavam rodando.
      const services = [...new Set(plan.targets.flatMap((t) => t.services))];
      for (const svc of services) {
        const st = await this.sc.query(svc);
        if (st.found && st.state === 'RUNNING') wasRunning.push(svc);
      }
      for (const t of plan.targets) {
        for (const svc of t.services) {
          if (!wasRunning.includes(svc) || stopped.includes(svc)) continue;
          await this.stopServiceForRpoOverwrite(
            svc,
            t.inis[0] ?? '',
            undefined,
            'de destino',
          );
          stopped.push(svc);
          say(`serviço ${svc} parado`);
        }
      }
      // 4) Troca: atual → .paca-old, novo → nome final.
      for (const t of plan.targets) {
        for (const f of plan.rpoFiles) {
          const finalPath = join(t.folder, f.name);
          const hadOld = existsSync(finalPath);
          if (hadOld) await rename(finalPath, `${finalPath}.paca-old`);
          swapped.push({ dir: t.folder, name: f.name, hadOld });
          await rename(`${finalPath}.paca-new`, finalPath);
        }
      }
      say('arquivos trocados');
      // 5) Limpa os .paca-old (best-effort) e sobe o que estava rodando.
      for (const s of swapped) {
        if (!s.hadOld) continue;
        try {
          await rm(join(s.dir, `${s.name}.paca-old`), { force: true });
        } catch {
          /* resto inofensivo: não é lido pelo appserver */
        }
      }
      const restarted = await this.restartServicesParallel(wasRunning);
      if (restarted.failed.length) {
        result = {
          ok: false,
          plan,
          error: `RPO promovido, mas falhou ao reiniciar: ${restarted.failed.map((x) => `${x.service} (${x.error})`).join('; ')}.`,
          log,
        };
      } else {
        result = { ok: true, plan, restarted: restarted.ok, log };
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      this.logger.error(`Promover RPO ${from}→${to} falhou: ${message}`);
      // Desfaz a troca (do último para o primeiro) e limpa a área de cópia.
      for (const s of swapped.reverse()) {
        const finalPath = join(s.dir, s.name);
        try {
          if (s.hadOld) await rename(`${finalPath}.paca-old`, finalPath);
        } catch (re) {
          this.logger.error(
            `Falha ao restaurar ${finalPath}: ${String(re)} (a cópia anterior está em ${finalPath}.paca-old)`,
          );
        }
      }
      for (const s of staged) {
        try {
          await rm(join(s.dir, `${s.name}.paca-new`), { force: true });
        } catch {
          /* best-effort */
        }
      }
      try {
        if (stopped.length) await this.restartServicesParallel(stopped);
      } catch {
        /* já registrado pelo restart */
      }
      result = { ok: false, plan, error: message, log };
    } finally {
      this.releaseLock(plan.toRpoEnv);
      this.rpoChanged.emit('changed', plan.toRpoEnv);
    }
    this.audit.record({
      actor,
      action: 'Promoção de RPO',
      target: `${from} → ${to}`,
      result: result.ok ? 'success' : 'failure',
      detail: {
        tipo: kind,
        ambienteOrigem: plan.sourceEnvName,
        ambientesDestino: plan.targetEnvNames,
        origem: plan.sourceFolder,
        destinos: plan.targets.map((t) => t.folder),
        arquivos: plan.rpoFiles.map((f) => f.name),
        servicosReiniciados: result.restarted ?? [],
        erro: result.error,
      },
    });
    return result;
  }

  readonly rpoChanged = new EventEmitter();

  async rollback(
    environmentId: string,
    stamp: string,
    actor = 'web-ui',
  ): Promise<RpoRollbackResult> {
    if (!this.acquireLock(environmentId, 'rollback', actor)) {
      return {
        ok: false,
        error: `Já existe uma operação de RPO em andamento para "${environmentId}". Aguarde a conclusão antes de tentar novamente.`,
      };
    }
    const opStamp = stampNow();
    try {
      const result = await this.withStuckPolicy(environmentId, actor, () =>
        this.rollbackLocked(environmentId, stamp, actor),
      );
      await this.recordRollbackResult(environmentId, opStamp, result);
      return result;
    } finally {
      this.releaseLock(environmentId);
      this.rpoChanged.emit('changed', environmentId);
    }
  }

  private async rollbackLocked(
    environmentId: string,
    stamp: string,
    actor: string,
  ): Promise<RpoRollbackResult> {
    const manifest = await this.loadManifest(environmentId, stamp);
    const cfg = this.getConfig(environmentId);
    if (!cfg) {
      return { ok: false, error: 'Configuração do ambiente não encontrada.' };
    }
    // Fallback físico: se não há manifest mas a pasta existe em disco, permite rollback direto
    if (!manifest) {
      const physical = await this.collectPhysicalVersions(environmentId);
      const info = physical.get(stamp);
      if (!info) {
        return {
          ok: false,
          error: `Manifest "${stamp}" não encontrado para "${environmentId}".`,
        };
      }
      // Constrói inis sintéticos a partir da config atual + pastas físicas do stamp — pre-valida tudo antes de reescrever
      const logs: string[] = [];
      try {
        const pending: Array<{
          iniPath: string;
          rewriteTargets: RpoSectionRef[];
        }> = [];
        for (const rawIni of cfg.prodInis) {
          const { ini: iniPath, env } = parseProdIniEntry(rawIni);
          let doc: IniDocument;
          try {
            doc = (await IniFile.read(iniPath)).document;
          } catch {
            throw new Error(`Não foi possível ler "${iniPath}".`);
          }
          let sections: RpoSectionRef[];
          if (env) {
            const all = this.sectionsWithFolder(doc);
            const exact = all.filter(
              (s) => s.name.toLowerCase() === env.toLowerCase(),
            );
            sections = exact.length ? exact : all;
          } else {
            sections = this.selectSections(
              this.sectionsWithFolder(doc),
              environmentId,
            );
          }
          const use = sections.length ? sections : this.sectionsWithFolder(doc);
          if (!use.length)
            throw new Error(
              `Nenhuma seção com SourcePath em "${iniPath}"${env ? ` (ambiente ${env})` : ''}.`,
            );
          const rewriteTargets: RpoSectionRef[] = [];
          for (const sec of use) {
            const anchor = rpoAnchorFolder(sec.folder, cfg.versionsBaseFolder);
            const prefix = rpoVersionPrefix(sec.folder, anchor);
            const candidate = info.folders.find(
              (f) =>
                rpoAnchorFolder(f, cfg.versionsBaseFolder) === anchor &&
                basename(f) === `${prefix}_${stamp}`,
            );
            const fallback = candidate || join(anchor, `${prefix}_${stamp}`);
            if (!existsSync(fallback)) {
              throw new Error(
                `Pasta de RPO "${fallback}" não existe mais (rollback físico indisponível).`,
              );
            }
            rewriteTargets.push({
              name: sec.name,
              folder: fallback,
              rpoFiles: sec.rpoFiles ?? [],
            });
          }
          pending.push({ iniPath, rewriteTargets });
        }
        const servicesToRestart: string[] = [];
        for (const { iniPath, rewriteTargets } of pending) {
          const rewritten = await this.rewriteIniAtomic(
            iniPath,
            rewriteTargets,
          );
          if (!rewritten)
            throw new Error(
              `Nenhuma linha sourcepath= encontrada nas seções alvo de "${iniPath}".`,
            );
          const targets = [
            ...new Set(rewriteTargets.map((s) => s.folder)),
          ].join(', ');
          logs.push(`${iniPath} → ${targets}`);
          const svc = cfg.iniServices[iniPath];
          if (svc) servicesToRestart.push(svc);
        }
        // Rewrites sequenciais (um arquivo por vez); restarts independentes em paralelo
        const { failed: rbFailed } =
          await this.restartServicesParallel(servicesToRestart);
        if (rbFailed.length) {
          throw new Error(
            `Falha ao reiniciar ${rbFailed.length} serviço(s) no rollback: ${rbFailed
              .map((f) => `"${f.service}" (${f.error})`)
              .join('; ')}`,
          );
        }
        // Realinha o compila ao principal revertido (mesmo motivo do caminho
        // com manifest: evita divergência no próximo patch). Falha vira
        // rollback parcial sinalizado no catch abaixo.
        await this.realignCompilaAfterRollback(
          cfg,
          info.folders[0],
          logs,
          new Set(servicesToRestart),
        );
        this.audit.record({
          actor,
          action: 'Rollback de RPO',
          target: environmentId,
          result: 'success',
          detail: {
            stamp,
            folder: info.folders[0],
            physical: true,
            inis: cfg.prodInis.length,
          },
        });
        await this.notify.notify(
          environmentId,
          'Rollback de RPO',
          true,
          `Rollback (físico) para ${stamp} concluído (compila realinhado).`,
        );
        // Cria manifest sintético para retorno
        const synthetic: RpoManifest = {
          environmentId,
          stamp,
          createdAt: info.createdAt,
          actor: 'desconhecido',
          patchPath: '(sem registro — pasta física em disco)',
          compilaService: cfg.compilaService,
          compilaServer: cfg.compilaServer,
          validateExit: 0,
          applyExit: 0,
          productionHash: '',
          compilaHashAfter: '',
          rpoFolder: info.folders[0],
          distinctPaths: info.folders.map((f) => ({ folder: f, hash: '' })),
          newFolders: info.folders.map((f) => ({
            oldFolder: rpoAnchorFolder(f, cfg.versionsBaseFolder),
            newFolder: f,
          })),
          inis: [],
          buildKillUsers: false,
          connectionsKilled: 0,
          restartPending: false,
        };
        return { ok: true, manifest: synthetic, log: logs.join('\n') };
      } catch (error) {
        this.audit.record({
          actor,
          action: 'Rollback de RPO',
          target: environmentId,
          result: 'failure',
          detail: { stamp, reason: String(error), physical: true },
        });
        await this.notify.notify(
          environmentId,
          'Rollback de RPO',
          false,
          `Falha no rollback físico: ${String(error)}`,
        );
        return {
          ok: false,
          error: String(error),
          manifest: undefined,
          log: logs.join('\n'),
        };
      }
    }
    const distinctFolders = [
      ...new Set(
        manifest.inis.flatMap((iniState) =>
          iniState.sections.map((s) => s.newFolder),
        ),
      ),
    ];
    const missingFolder = distinctFolders.find((f) => !existsSync(f));
    if (missingFolder) {
      return {
        ok: false,
        error: `Pasta de RPO "${missingFolder}" não existe mais (rollback pristino indisponível).`,
      };
    }

    const logs: string[] = [];
    try {
      const manifestServices: string[] = [];
      for (const iniState of manifest.inis) {
        const sections: RpoSectionRef[] = iniState.sections.map((s) => ({
          name: s.name,
          folder: s.newFolder,
          rpoFiles: [],
        }));
        const rewritten = await this.rewriteIniAtomic(iniState.ini, sections);
        if (!rewritten) {
          throw new Error(
            `Nenhuma linha sourcepath= encontrada nas seções alvo de "${iniState.ini}".`,
          );
        }
        const targets = [...new Set(sections.map((s) => s.folder))].join(', ');
        logs.push(`${iniState.ini} → ${targets}`);
        if (iniState.serviceName) {
          manifestServices.push(iniState.serviceName);
        }
      }
      // Rewrites sequenciais; restarts independentes em paralelo (falha de um
      // não aborta os demais — erros agregados e lançados no final)
      const { ok: rbOk, failed: rbFailed } =
        await this.restartServicesParallel(manifestServices);
      for (const s of rbOk) logs.push(`Reiniciado: ${s}`);
      for (const f of rbFailed)
        logs.push(`FALHA ao reiniciar "${f.service}": ${f.error}`);
      if (rbFailed.length) {
        throw new Error(
          `Falha ao reiniciar ${rbFailed.length} serviço(s) no rollback: ${rbFailed
            .map((f) => `"${f.service}" (${f.error})`)
            .join('; ')}`,
        );
      }
      // Secundários separados: sobrescreve o conteúdo com a versão histórica do principal
      const effectiveSecondaries = await this.resolveEffectiveSecondaries(
        manifest,
        cfg,
        environmentId,
      );
      // Determina fonte histórica (pasta do principal naquele stamp)
      let sourceFolderForSecondaries = manifest.rpoFolder;
      if (
        !existsSync(sourceFolderForSecondaries) &&
        manifest.newFolders.length
      ) {
        sourceFolderForSecondaries = manifest.newFolders[0].newFolder;
      }
      // Para EBUSY: parar secundário antes de sobrescrever (mesmo helper do deploy)
      const stoppedForRollback = new Set<string>();
      const succeededSecondaries: string[] = [];
      // Sobrescritas seguem sequenciais (rm/clone por pasta); os restarts dos
      // secundários são coletados e executados em paralelo no final (best-effort)
      const secondaryServicesToRestart = new Set<string>();
      for (const sec of effectiveSecondaries) {
        if (
          !sourceFolderForSecondaries ||
          !existsSync(sourceFolderForSecondaries)
        ) {
          throw new Error(
            `Pasta de RPO histórica "${sourceFolderForSecondaries}" não existe mais (rollback de secundários indisponível).`,
          );
        }
        const svcForSec = cfg.iniServices[sec.ini]?.trim() ?? '';
        if (svcForSec && !stoppedForRollback.has(svcForSec)) {
          await this.stopServiceForRpoOverwrite(svcForSec, sec.ini);
          stoppedForRollback.add(svcForSec);
        }
        try {
          try {
            await rm(sec.folder, { recursive: true, force: true });
          } catch {}
          await mkdir(dirname(sec.folder), { recursive: true });
          // Arquivos efetivos do secundário lidos do .ini atual (mesma pasta);
          // vazio = fallback integral dentro do copyRpoFiles (nunca destino vazio).
          let secRpoFiles: string[] = [];
          try {
            const secDoc = (await IniFile.read(sec.ini)).document;
            const match = this.sectionsWithFolder(secDoc).find(
              (s) =>
                this.normalizeRpoPath(s.folder) ===
                this.normalizeRpoPath(sec.folder),
            );
            if (match) secRpoFiles = match.rpoFiles ?? [];
          } catch {
            /* ini ilegível — fallback integral */
          }
          await this.copyRpoFiles(
            sourceFolderForSecondaries,
            sec.folder,
            secRpoFiles,
          );
        } catch (e) {
          const succeeded = succeededSecondaries.join(', ') || 'nenhum';
          const principalDone = logs.join(' | ') || 'nenhum';
          logs.push(
            `FALHA: ${sec.ini} [${sec.folder}] — ${String(e)} (principal já revertido: ${principalDone}; secundários revertidos: ${succeeded})`,
          );
          throw new Error(
            `Falha ao sobrescrever secundário "${sec.folder}" (EBUSY?): ${String(e)} — principal já revertido [${principalDone}], secundários com sucesso: [${succeeded}]`,
          );
        }
        logs.push(
          `${sec.ini} [${sec.folder}] ← ${sourceFolderForSecondaries} (secundário sobrescrito)`,
        );
        succeededSecondaries.push(sec.folder);
        if (svcForSec) secondaryServicesToRestart.add(svcForSec);
      }
      // Restarts dos secundários em paralelo (best-effort: falha de um não
      // aborta os demais nem o rollback; erros vão para o log agregado)
      if (secondaryServicesToRestart.size) {
        const { ok: secOk, failed: secFailed } =
          await this.restartServicesParallel([...secondaryServicesToRestart]);
        for (const s of secOk) logs.push(`Reiniciado (secundário): ${s}`);
        for (const f of secFailed)
          logs.push(`FALHA ao reiniciar secundário "${f.service}": ${f.error}`);
      }
      // Realinha o compila ao principal revertido (evita divergência no
      // próximo patch exigindo confirmação + restart do compila). Rollback já
      // confirmado: sem confirmação nova, só log. Falha aqui vira rollback
      // parcial (principal já revertido é mantido, erro sinalizado no catch).
      await this.realignCompilaAfterRollback(
        cfg,
        sourceFolderForSecondaries,
        logs,
        new Set([...manifestServices, ...secondaryServicesToRestart]),
      );
      this.audit.record({
        actor,
        action: 'Rollback de RPO',
        target: environmentId,
        result: 'success',
        detail: {
          stamp,
          folder: manifest.rpoFolder,
          inis: manifest.inis.length,
          secondaries: effectiveSecondaries.length,
        },
      });
      await this.notify.notify(
        environmentId,
        'Rollback de RPO',
        true,
        `Rollback para ${manifest.rpoFolder} concluído${effectiveSecondaries.length ? ` + ${effectiveSecondaries.length} secundário(s) sobrescrito(s)` : ''} (compila realinhado).`,
      );
      return { ok: true, manifest, log: logs.join('\n') };
    } catch (error) {
      this.audit.record({
        actor,
        action: 'Rollback de RPO',
        target: environmentId,
        result: 'failure',
        detail: { stamp, reason: String(error) },
      });
      await this.notify.notify(
        environmentId,
        'Rollback de RPO',
        false,
        `Falha no rollback: ${String(error)}`,
      );
      return {
        ok: false,
        error: String(error),
        manifest,
        log: logs.join('\n'),
      };
    }
  }

  // ----------------------------------------------- reinício opcional (hot patch)

  /**
   * Conclui o reinício de um deploy que foi aplicado sem reinício
   * (restartPending = hot patch). Reinicia os serviços que o manifest registrou e
   * atualiza o manifest marcando o reinício como concluído. Linguagem neutra: não é pendência.
   */
  restartNow(
    environmentId: string,
    stamp: string,
    actor = 'web-ui',
  ): Promise<RpoRestartResult> {
    return this.withStuckPolicy(environmentId, actor, () =>
      this.restartNowInner(environmentId, stamp, actor),
    );
  }

  private async restartNowInner(
    environmentId: string,
    stamp: string,
    actor: string,
  ): Promise<RpoRestartResult> {
    if (!this.acquireLock(environmentId, 'restart', actor)) {
      return {
        ok: false,
        error: `Já existe uma operação de RPO em andamento para "${environmentId}". Aguarde a conclusão antes de tentar novamente.`,
      };
    }
    const opStamp = stampNow();
    try {
      const manifest = await this.loadManifest(environmentId, stamp);
      if (!manifest) {
        return {
          ok: false,
          error: `Manifest "${stamp}" não encontrado para "${environmentId}".`,
        };
      }
      if (!manifest.restartPending) {
        return {
          ok: false,
          error: `O deploy "${stamp}" não está marcado como aplicado sem reinício (restartPending=false).`,
        };
      }
      const cfgForRestart = this.getConfig(environmentId);
      const fromInis = manifest.inis.map((i) => i.serviceName).filter(Boolean);
      const fromSecondaries = (manifest.secondaryOverwrites ?? [])
        .map((s) => cfgForRestart?.iniServices[s.ini] ?? '')
        .filter(Boolean);
      const serviceNames = [...new Set([...fromInis, ...fromSecondaries])];
      if (serviceNames.length === 0) {
        return {
          ok: false,
          error:
            'Nenhum serviço de produção registrado no manifest para reiniciar.',
        };
      }
      const logs: string[] = [];
      // Serviços independentes: em paralelo; falha de um não aborta os demais
      const { ok: restartedOk, failed: restartedFailed } =
        await this.restartServicesParallel(serviceNames);
      for (const s of restartedOk) logs.push(`Reiniciado: ${s}`);
      for (const f of restartedFailed)
        logs.push(`FALHA ao reiniciar "${f.service}": ${f.error}`);
      if (restartedFailed.length) {
        // Falha parcial: mantém restartPending para permitir nova tentativa
        // dos que faltaram (os que subiram reiniciam de novo, idempotente).
        const error =
          `Falha ao reiniciar ${restartedFailed.length} serviço(s): ${restartedFailed
            .map((f) => `"${f.service}" (${f.error})`)
            .join('; ')}` +
          (restartedOk.length
            ? ` — reiniciados com sucesso: ${restartedOk.join(', ')}.`
            : '.');
        this.audit.record({
          actor,
          action: 'Reinicialização de serviços',
          target: environmentId,
          result: 'failure',
          detail: {
            stamp,
            reason: error,
            ok: restartedOk,
            failed: restartedFailed.map((f) => f.service),
          },
        });
        await this.notify.notify(
          environmentId,
          'Reinicialização de serviços',
          false,
          `Falha ao concluir reinício: ${error}`,
        );
        const partial: RpoRestartResult = {
          ok: false,
          error,
          stamp,
          log: logs.join('\n'),
        };
        await this.recordRestartResult(environmentId, opStamp, partial);
        return partial;
      }
      manifest.restartPending = false;
      manifest.restartedAt = new Date().toISOString();
      await this.saveManifest(manifest);
      this.audit.record({
        actor,
        action: 'Reinicialização de serviços',
        target: environmentId,
        result: 'success',
        detail: { stamp, services: serviceNames },
      });
      await this.notify.notify(
        environmentId,
        'Reinicialização de serviços',
        true,
        `Reinício do deploy ${stamp} concluído (${serviceNames.join(', ')}).`,
      );
      const done: RpoRestartResult = {
        ok: true,
        log: logs.join('\n'),
        stamp,
      };
      await this.recordRestartResult(environmentId, opStamp, done);
      return done;
    } catch (error) {
      this.audit.record({
        actor,
        action: 'Reinicialização de serviços',
        target: environmentId,
        result: 'failure',
        detail: { stamp, reason: String(error) },
      });
      await this.notify.notify(
        environmentId,
        'Reinicialização de serviços',
        false,
        `Falha ao concluir reinício: ${String(error)}`,
      );
      const failed: RpoRestartResult = {
        ok: false,
        error: String(error),
        stamp,
      };
      await this.recordRestartResult(environmentId, opStamp, failed);
      return failed;
    } finally {
      this.releaseLock(environmentId);
    }
  }
}

function defaultAdvplsRunner(
  command: string,
  args: string[],
  onOutput?: (chunk: string) => void,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    let killedByTimeout = false;
    const timer = setTimeout(() => {
      killedByTimeout = true;
      child.kill();
    }, ADVPLS_TIMEOUT_MS);
    const child = spawn(command, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      stdout += text;
      onOutput?.(text);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      stderr += text;
      onOutput?.(text);
    });
    child.on('error', (error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      const err = error as NodeJS.ErrnoException;
      resolve({
        exitCode: err && err.code === 'ENOENT' ? -2 : 1,
        stdout,
        stderr: stderr || String(error.message ?? ''),
      });
    });
    child.on('close', (code) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (killedByTimeout) {
        const msg = `processo interrompido por tempo limite (após ${Math.round(ADVPLS_TIMEOUT_MS / 60000)} min)`;
        if (!stderr.includes('tempo limite')) {
          stderr = stderr ? `${stderr}\n[ERRO] ${msg}` : `[ERRO] ${msg}`;
        }
        resolve({
          exitCode: -1,
          stdout,
          stderr,
        });
        return;
      }
      if (typeof code !== 'number') {
        resolve({
          exitCode: 1,
          stdout,
          stderr,
        });
        return;
      }
      resolve({
        exitCode: toSignedExitCode(code),
        stdout,
        stderr,
      });
    });
  });
}

export function stampNow(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(
    now.getDate(),
  )}_${pad(now.getHours())}${pad(now.getMinutes())}`;
}

// Nome da pasta nova de RPO: herda o nome da pasta antiga (parte antes do
// primeiro "_") antes do timestamp. Ex.: "...\apo\apo_exclusivo" vira
// "apo_2026-08-19_0506"; "...\apo" vira "apo_2026-08-19_0506".
/**
 * Prefixo do nome de uma pasta versionada: o trecho do nome da pasta antiga
 * antes do primeiro "_". Quando esse trecho é só um carimbo de data (ex.:
 * "20261020-121522", pasta criada por outro processo), ele não serve de nome
 * de família: usa o prefixo da própria âncora (ex.: "APO_PROD" -> "APO").
 */
export function rpoVersionPrefix(oldFolder: string, anchor?: string): string {
  const prefixOf = (name: string): string =>
    name.includes('_') ? name.slice(0, name.indexOf('_')) : name;
  const prefix = prefixOf(basename(oldFolder));
  if (anchor && STAMP_ONLY_RE.test(prefix)) {
    const fromAnchor = prefixOf(basename(anchor));
    if (fromAnchor && !STAMP_ONLY_RE.test(fromAnchor)) return fromAnchor;
    return 'rpo';
  }
  return prefix || 'rpo';
}

export function rpoFolderNameFor(
  oldFolder: string,
  stamp: string,
  anchor?: string,
): string {
  return `${rpoVersionPrefix(oldFolder, anchor)}_${stamp}`;
}

// Pasta de versão do PACA (`..._AAAA-MM-DD_HHMM`) ou de outro processo com
// carimbo `AAAAMMDD-HHMM[SS]` (inteiro ou como sufixo; ex.: "20261020-121522").
const DEPLOY_FOLDER_RE =
  /(?:_\d{4}-\d{2}-\d{2}_\d{4}|(?:^|[_-])\d{8}[-_]\d{4,6})$/;
// Nome feito só de dígitos e separadores, com pelo menos 8 dígitos (um carimbo).
const STAMP_ONLY_RE = /^(?=(?:\D*\d){8})[\d\-_.]+$/;

function trimTrailingSeparators(p: string): string {
  return p.replace(/[\\/]+$/, '');
}

function comparablePath(p: string): string {
  return trimTrailingSeparators(p.trim().replace(/\/+/g, '\\')).toLowerCase();
}

/** Normaliza a "Pasta base das versões" salva: sem espaços nem barra final; vazio vira undefined. */
export function normalizeVersionsBase(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const v = trimTrailingSeparators(raw.trim());
  return v || undefined;
}

// Parse de prodIni com sufixo opcional "::ENV" para ambiente irmão no mesmo .ini.
// Ex.: "P:\\TOTVS\\apo\\appserver.ini::P12_PROD_EXCLUSIVO" → {ini:"P:\\...\\appserver.ini", env:"P12_PROD_EXCLUSIVO"}
export function parseProdIniEntry(entry: string): {
  ini: string;
  env?: string;
} {
  const idx = entry.lastIndexOf('::');
  if (idx > 0) {
    const ini = entry.slice(0, idx);
    const env = entry.slice(idx + 2).trim();
    if (ini && env) return { ini, env };
  }
  return { ini: entry };
}

// Pasta onde a pasta nova deve nascer: se a pasta antiga (ou qualquer
// ancestral imediato dela) JÁ é uma pasta de deploy (nome com timestamp), a
// nova entra ao lado, no primeiro ancestral que NÃO é pasta de deploy — nunca
// aninhada dentro de outra pasta de deploy.
// Ex.: "...\apo\apo_exclusivo\apo_2026-08-19_1710\apo_2026-08-19_1810" →
//      "...\apo\apo_exclusivo"; "...\apo\apo_exclusivo" → "...\apo\apo_exclusivo".
//
// `versionsBase` (Pasta base das versões, definida pelo operador) tem
// precedência sobre a heurística por nome: se a pasta antiga é a própria base
// ou está dentro dela, a base é a âncora.
export function rpoAnchorFolder(
  oldFolder: string,
  versionsBase?: string,
): string {
  const base = normalizeVersionsBase(versionsBase);
  if (base) {
    const cmpBase = comparablePath(base);
    const cmpOld = comparablePath(oldFolder);
    if (cmpOld === cmpBase || cmpOld.startsWith(`${cmpBase}\\`)) return base;
  }
  let anchor = oldFolder;
  while (DEPLOY_FOLDER_RE.test(basename(anchor))) {
    const parent = dirname(anchor);
    if (parent === anchor) {
      break;
    }
    anchor = parent;
  }
  return anchor;
}
