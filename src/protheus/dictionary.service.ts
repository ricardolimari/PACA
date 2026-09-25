import { Injectable, Logger } from '@nestjs/common';
import {
  appendFile,
  copyFile,
  mkdir,
  readdir,
  readFile,
  rename,
  stat,
  writeFile,
} from 'node:fs/promises';
import { existsSync, statfsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import * as iconv from 'iconv-lite';
import { IniFile } from './ini-file';
import { ScService } from './sc.service';
import { AuditLogService } from '../persistence';
import { NotifyService } from './notify.service';
import { pacaConfig } from '../config/paca.config';
import {
  decodeIniBuffer,
  dominantEol,
  pruneIniBackups,
  recordIniBackupIndex,
  withIniLock,
  writeIniAtomic,
} from './ini-io';

export type DictionaryProgressFn = (
  message: string,
) => void | Promise<void>;

/**
 * Pastas do Protheus envolvidas no roteiro oficial TOTVS de atualização do
 * Dicionário de Dados (UPDDISTR). Todas opcionais: o prepare atua só sobre as
 * pastas informadas; pelo menos uma pasta de limpeza ou o StartPath precisa
 * estar presente para a operação fazer sentido.
 */
export interface DictionaryTarget {
  /** Pasta SYSTEMLOAD do ambiente (limpeza: *.DBF/*.DTC/*.IDX). */
  systemLoadDir?: string;
  /** Pasta SYSTEM do ambiente (limpeza: *.LOG/TOTVSP*.*). */
  systemDir?: string;
  /** Pasta do APPSERVER do ambiente (limpeza: *.TSK/*.LOG). */
  appserverDir?: string;
  /** StartPath do ambiente: destino dos arquivos de dicionário do pacote. */
  startPathDir?: string;
  /** Caminho do .ini do AppServer dedicado ao job (para [UPDJOB]/[ONSTART]). */
  jobIniPath?: string;
  /** Nome do serviço Windows do AppServer dedicado ao job. */
  jobService?: string;
  /** Caminho do log do AppServer do job (para acompanhar o UPDDISTR). */
  jobLogPath?: string;
}

export interface DictionaryPrepareResult {
  ok: boolean;
  error?: string;
  backupDir?: string;
  removed?: string[];
  copied?: string[];
  log?: string;
}

export interface DictionaryJobConfigResult {
  changed: boolean;
  backupPath?: string;
}

export interface DictionaryRunOptions {
  /** Empresas (companies) para o UPDDISTR processar. */
  companies?: string[];
  /** Serviço Windows do AppServer dedicado ao job (sobrescreve o do target). */
  jobService?: string;
  /** Nome do ambiente Protheus para ENVIRONMENT= (default: environmentId). */
  environment?: string;
  /** Timeout total do acompanhamento do log (default: 30 min). */
  timeoutMs?: number;
  /** Intervalo entre leituras do log (default: 3s). */
  pollIntervalMs?: number;
  /** Regex (string) de conclusão — sobrescreve os defaults. */
  successMarkers?: string[];
  /** Regex (string) de falha — sobrescreve os defaults. */
  failureMarkers?: string[];
  jobIniPath?: string;
  jobLogPath?: string;
  target?: DictionaryTarget;
  backupDir?: string;
  /** Responsável registrado na auditoria (padrão: usuário da web). */
  actor?: string;
  /** Mínimo de bytes livres exigido nas pastas do target (default: 100 MB). */
  minFreeBytes?: number;
  progress?: DictionaryProgressFn;
}

export interface DictionaryRunResult {
  ok: boolean;
  error?: string;
  log?: string;
  markers?: string[];
  stamp?: string;
}

/**
 * Payload de agendamento da atualização de dicionário via resident-service
 * (ação "dictionaryRun" em /api/schedules). JSON puro (strings/arrays) para
 * ser serializável no banco. O UPDDISTR agendado roda sobre o ambiente já
 * preparado — execute a etapa "Preparar" antes, pois o run exige o backup
 * dela como pré-cheque.
 */
export interface DictionarySchedulePayload {
  environmentId: string;
  companies?: string[];
  jobService?: string;
}

/**
 * Roteiro oficial TOTVS de limpeza prévia (tudo removido vai para backup
 * versionado antes, operação reversível):
 * - SYSTEMLOAD: *.DBF, *.DTC, *.IDX
 * - SYSTEM: *.LOG, TOTVSP*.*
 * - APPSERVER: *.TSK, *.LOG
 */
const CLEANUP_PLAN: Array<{
  key: 'systemLoadDir' | 'systemDir' | 'appserverDir';
  label: string;
  patterns: string[];
}> = [
  {
    key: 'systemLoadDir',
    label: 'systemload',
    patterns: ['*.dbf', '*.dtc', '*.idx'],
  },
  { key: 'systemDir', label: 'system', patterns: ['*.log', 'totvsp*.*'] },
  { key: 'appserverDir', label: 'appserver', patterns: ['*.tsk', '*.log'] },
];

/** Arquivos de dicionário do pacote que vão para o StartPath do ambiente. */
const PACKAGE_PATTERNS = [/^hlpdf.*\.txt$/i, /^sdf.*\.txt$/i, /\.xnu$/i];

const DICT_LOG_DIR = 'dictionary-logs';
const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_POLL_MS = 3_000;
const DEFAULT_MIN_FREE_BYTES = 100 * 1024 * 1024;

/*
 * Marcadores ASSUMIDOS do log do AppServer para o job UPDDISTR.
 * A TOTVS não publica um contrato estável dessas linhas, então os padrões
 * abaixo são uma suposição razoável e podem ser sobrescritos via
 * DictionaryRunOptions.successMarkers/failureMarkers.
 * Sucesso: linhas indicando término do UPDDISTR / dicionário atualizado.
 * Falha: linhas indicando erro, falha ou aborto do UPDDISTR.
 */
const DEFAULT_SUCCESS_MARKERS = [
  'UPDDISTR\\s+FINALIZAD[OA]',
  'dicion[aá]rio\\s+atualizado\\s+com\\s+sucesso',
  'atualiza[cç][aã]o\\s+do\\s+dicion[aá]rio\\s+conclu[íi]da',
];

const DEFAULT_FAILURE_MARKERS = [
  'UPDDISTR.*(ERRO|FALHA|ABORT)',
  '(ERRO|FALHA)\\s+(NO|NA)\\s+UPDDISTR',
  'UPDDISTR\\s+ABORTAD[OA]',
];

function stampNow(): string {
  return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
}

function sanitizeId(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80) || 'default';
}

/** Casa nome de arquivo contra padrão glob simples (* e ?), case-insensitive. */
function globMatch(name: string, pattern: string): boolean {
  const escaped = pattern
    .toLowerCase()
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`).test(name.toLowerCase());
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

@Injectable()
export class DictionaryService {
  private readonly logger = new Logger(DictionaryService.name);
  private readonly busyEnvironments = new Set<string>();
  private readonly lastResult = new Map<
    string,
    { result: DictionaryRunResult; at: string; stamp: string | null }
  >();
  private readonly lastPrepare = new Map<
    string,
    {
      target: DictionaryTarget;
      backupDir: string;
      uploadDir: string;
      at: string;
    }
  >();

  constructor(
    private readonly sc: ScService,
    private readonly audit: AuditLogService,
    private readonly notify: NotifyService,
  ) {}

  // ------------------------------------------------------------ pré-cheques

  /**
   * Bytes livres no volume da pasta informada (sobe na árvore até achar uma
   * pasta existente). Retorna null quando não é possível medir.
   */
  freeBytesOn(dirPath: string): number | null {
    let current = (dirPath ?? '').trim();
    if (!current) return null;
    try {
      while (current && !existsSync(current)) {
        const parent = dirname(current);
        if (parent === current) break;
        current = parent;
      }
      if (!current || !existsSync(current)) return null;
      const info = statfsSync(current);
      const bsize =
        typeof info.bsize === 'number' && info.bsize > 0 ? info.bsize : 512;
      const bfree = typeof info.bfree === 'number' ? info.bfree : 0;
      return bfree * bsize;
    } catch {
      return null;
    }
  }

  // ---------------------------------------------------------------- prepare

  /**
   * Executa o roteiro prévio do UPDDISTR: move os arquivos de limpeza para
   * backup versionado (reversível) e copia os arquivos de dicionário do
   * pacote (hlpdf*.txt, sdf*.txt, .XNU) para o StartPath do ambiente.
   * O upload chega via multipart num diretório temporário (mesmo padrão dos
   * fluxos de patch).
   */
  async prepare(
    uploadDir: string,
    target: DictionaryTarget,
    opts: {
      environmentId?: string;
      actor?: string;
      progress?: DictionaryProgressFn;
    } = {},
  ): Promise<DictionaryPrepareResult> {
    const actor = opts.actor ?? 'web-ui';
    const environmentId = opts.environmentId?.trim() || 'dictionary';
    const lines: string[] = [];
    const progress: DictionaryProgressFn = async (message: string) => {
      lines.push(message);
      if (opts.progress) await opts.progress(message);
    };

    const fail = (
      error: string,
    ): DictionaryPrepareResult => {
      void progress(`ERRO: ${error}`);
      this.logger.warn(`Prepare do dicionário falhou: ${error}`);
      this.audit.record({
        actor,
        action: 'Preparação dicionário',
        target: environmentId,
        result: 'failure',
        detail: { error, uploadDir },
      });
      return { ok: false, error, log: lines.join('\n') };
    };

    const cleanUpload = (uploadDir ?? '').trim();
    if (!cleanUpload || !existsSync(cleanUpload)) {
      return fail(
        `Pasta de upload "${cleanUpload || '(vazia)'}" não encontrada. Envie o pacote do dicionário novamente.`,
      );
    }
    const hasCleanupDir = Boolean(
      target.systemLoadDir?.trim() ||
        target.systemDir?.trim() ||
        target.appserverDir?.trim(),
    );
    if (!hasCleanupDir && !target.startPathDir?.trim()) {
      return fail(
        'Nenhuma pasta de destino informada. Informe ao menos uma pasta (SYSTEMLOAD, SYSTEM, APPSERVER ou StartPath).',
      );
    }

    const stamp = stampNow();
    const backupDir = join(
      pacaConfig.dataDir,
      'backups',
      'dictionary',
      `dict_${stamp}`,
    );
    const removed: string[] = [];
    const copied: string[] = [];

    try {
      await progress(
        `Iniciando preparação do dicionário (backup em "${backupDir}").`,
      );
      await mkdir(backupDir, { recursive: true });

      for (const step of CLEANUP_PLAN) {
        const rawDir = target[step.key]?.trim();
        if (!rawDir) continue;
        const labelDir = join(backupDir, step.label);
        await mkdir(labelDir, { recursive: true });
        let entries: string[];
        try {
          entries = await readdir(rawDir);
        } catch {
          await progress(
            `AVISO: não foi possível listar "${rawDir}" (sem acesso ou pasta inexistente). Etapa ignorada.`,
          );
          continue;
        }
        let moved = 0;
        for (const entry of entries) {
          if (!step.patterns.some((p) => globMatch(entry, p))) continue;
          const from = join(rawDir, entry);
          try {
            const info = await stat(from);
            if (!info.isFile()) continue;
          } catch {
            continue;
          }
          const to = join(labelDir, entry);
          await rename(from, to);
          removed.push(from);
          moved += 1;
        }
        await progress(
          `Limpeza ${step.label}: ${moved} arquivo(s) movido(s) para backup.`,
        );
      }

      const startPath = target.startPathDir?.trim();
      if (startPath) {
        const packageFiles = await this.collectPackageFiles(cleanUpload);
        if (packageFiles.length === 0) {
          await progress(
            'AVISO: nenhum arquivo de dicionário (hlpdf*.txt, sdf*.txt, .XNU) encontrado no pacote. Nada copiado para o StartPath.',
          );
        } else {
          await mkdir(startPath, { recursive: true });
          for (const file of packageFiles) {
            const dest = join(startPath, basename(file));
            await copyFile(file, dest);
            copied.push(dest);
          }
          await progress(
            `${copied.length} arquivo(s) de dicionário copiado(s) para o StartPath.`,
          );
        }
      }

      await progress('Preparação do dicionário concluída.');
      if (opts.environmentId?.trim()) {
        this.lastPrepare.set(opts.environmentId.trim(), {
          target,
          backupDir,
          uploadDir: cleanUpload,
          at: new Date().toISOString(),
        });
      }
      this.audit.record({
        actor,
        action: 'Preparação dicionário',
        target: environmentId,
        result: 'success',
        detail: { backupDir, removed: removed.length, copied: copied.length },
      });
      return {
        ok: true,
        backupDir,
        removed,
        copied,
        log: lines.join('\n'),
      };
    } catch (error) {
      return fail(`Falha na preparação: ${String(error)}`);
    }
  }

  private async collectPackageFiles(uploadDir: string): Promise<string[]> {
    const found: string[] = [];
    const pending = [uploadDir];
    while (pending.length > 0) {
      const current = pending.pop() as string;
      let entries;
      try {
        entries = await readdir(current, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        const full = join(current, entry.name);
        if (entry.isDirectory()) {
          pending.push(full);
        } else if (
          entry.isFile() &&
          PACKAGE_PATTERNS.some((re) => re.test(entry.name))
        ) {
          found.push(full);
        }
      }
    }
    return found.sort();
  }

  // ---------------------------------------------------------- job ini (ini)

  /**
   * Garante no .ini do AppServer dedicado ao job as seções [UPDJOB]
   * (MAIN=UPDDISTR, ENVIRONMENT=<env>) e [ONSTART] (Jobs=UPDJOB), sem
   * duplicar quando já existirem. Leitura via IniFile (case-insensitive) e
   * escrita preservando CP1252 (formato dos .ini do Protheus).
   */
  async ensureJobConfig(
    jobIniPath: string,
    environment: string,
  ): Promise<DictionaryJobConfigResult> {
    const iniPath = (jobIniPath ?? '').trim();
    const env = (environment ?? '').trim();
    if (!iniPath) {
      throw new Error('Informe o caminho do .ini do AppServer do job.');
    }
    if (!env) {
      throw new Error('Informe o nome do ambiente Protheus (ENVIRONMENT).');
    }
    // Valida legibilidade via IniFile (case-insensitive para seção/chave).
    const parsed = await IniFile.read(iniPath);
    void parsed.get('UPDJOB', 'MAIN');
    // Ciclo completo dentro do lock (leitura → backup → escrita).
    return withIniLock(iniPath, async () => {
      const originalBuffer = await readFile(iniPath);
      const original = decodeIniBuffer(originalBuffer);
      const updated = this.applyJobConfigText(original, env);
      if (updated === original) {
        this.logger.log(
          `Job config de "${iniPath}" já estava correto (UPDJOB/ONSTART). Nada alterado.`,
        );
        return { changed: false };
      }
      const backupDir = join(pacaConfig.dataDir, 'backups', 'ini');
      await mkdir(backupDir, { recursive: true });
      const stamp = stampNow();
      const backupPath = join(backupDir, `${basename(iniPath)}-${stamp}.bak`);
      await writeFile(backupPath, originalBuffer);
      await recordIniBackupIndex(backupPath, iniPath);
      await pruneIniBackups();
      await writeIniAtomic({
        fullPath: iniPath,
        content: updated,
        originalBuffer,
        expectExact: true,
        logger: this.logger,
      });
      this.logger.log(
        `Job config de "${iniPath}" atualizado para UPDDISTR (ambiente "${env}").`,
      );
      return { changed: true, backupPath };
    });
  }

  /**
   * Edição textual do .ini preservando o restante do arquivo: garante
   * [UPDJOB] com MAIN=UPDDISTR e ENVIRONMENT=<env>, e [ONSTART] com
   * Jobs contendo UPDJOB (sem duplicar quando já houver outros jobs).
   */
  private applyJobConfigText(content: string, environment: string): string {
    const eol = dominantEol(content);
    const lines = content.split(/\r?\n/);
    const hasSection = (name: string): boolean =>
      lines.some((l) => {
        const h = /^\s*\[(.+)\]\s*$/.exec(l);
        return h !== null && h[1].trim().toLowerCase() === name;
      });

    const ensureKey = (
      draft: string[],
      section: string,
      key: string,
      value: string,
      mergeJobs: boolean,
    ): void => {
      const lowerSection = section.toLowerCase();
      let inSection = false;
      let sectionStart = -1;
      let sectionEnd = draft.length;
      let keyIndex = -1;
      for (let i = 0; i < draft.length; i++) {
        const header = /^\s*\[(.+)\]\s*$/.exec(draft[i]);
        if (header) {
          if (inSection) {
            sectionEnd = i;
            break;
          }
          if (header[1].trim().toLowerCase() === lowerSection) {
            inSection = true;
            sectionStart = i;
          }
          continue;
        }
        if (inSection) {
          const match = /^\s*([^=;\s][^=]*?)\s*=\s*(.*)$/.exec(draft[i]);
          if (match && match[1].trim().toLowerCase() === key.toLowerCase()) {
            keyIndex = i;
          }
        }
      }
      if (keyIndex >= 0) {
        if (mergeJobs) {
          const currentValue = (/=(.*)$/.exec(draft[keyIndex])?.[1] ?? '')
            .split(';')[0]
            .trim();
          const jobs = currentValue
            .split(',')
            .map((j) => j.trim())
            .filter(Boolean);
          if (jobs.some((j) => j.toLowerCase() === value.toLowerCase())) {
            return;
          }
          const prefix = /^(\s*[^=]+=\s*)/.exec(draft[keyIndex])?.[1] ?? `${key}=`;
          draft[keyIndex] = `${prefix}${[...jobs, value].join(',')}`;
          return;
        }
        const currentValue = (/=(.*)$/.exec(draft[keyIndex])?.[1] ?? '')
          .split(';')[0]
          .trim();
        if (currentValue.toLowerCase() === value.toLowerCase()) {
          return;
        }
        const prefix = /^(\s*[^=]+=\s*)/.exec(draft[keyIndex])?.[1] ?? `${key}=`;
        draft[keyIndex] = `${prefix}${value}`;
        return;
      }
      if (sectionStart >= 0) {
        draft.splice(sectionEnd, 0, `${key}=${value}`);
      }
    };

    const draft = [...lines];
    if (!hasSection('updjob')) {
      if (draft.length > 0 && draft[draft.length - 1].trim() !== '') {
        draft.push('');
      }
      draft.push('[UPDJOB]', 'MAIN=UPDDISTR', `ENVIRONMENT=${environment}`);
    } else {
      ensureKey(draft, 'UPDJOB', 'MAIN', 'UPDDISTR', false);
      ensureKey(draft, 'UPDJOB', 'ENVIRONMENT', environment, false);
    }
    if (!hasSection('onstart')) {
      if (draft.length > 0 && draft[draft.length - 1].trim() !== '') {
        draft.push('');
      }
      draft.push('[ONSTART]', 'Jobs=UPDJOB');
    } else {
      ensureKey(draft, 'ONSTART', 'Jobs', 'UPDJOB', true);
    }
    return draft.join(eol);
  }

  // ------------------------------------------------------------------- run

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

  getDictionaryStatus(environmentId: string): {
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

  getLastResult(environmentId: string): {
    result: DictionaryRunResult;
    at: string;
    stamp: string | null;
  } | null {
    return this.lastResult.get(environmentId) ?? null;
  }

  private dictionaryLogDir(environmentId: string): string {
    return join(
      pacaConfig.dataDir,
      DICT_LOG_DIR,
      sanitizeId(environmentId),
    );
  }

  async dictionaryLog(
    environmentId: string,
  ): Promise<{ ok: boolean; log: string; stamp: string | null }> {
    const dir = this.dictionaryLogDir(environmentId);
    let files: string[];
    try {
      files = (await readdir(dir))
        .filter((f) => f.endsWith('.log'))
        .sort()
        .reverse();
    } catch {
      return { ok: true, log: '', stamp: null };
    }
    if (files.length === 0) {
      return { ok: true, log: '', stamp: null };
    }
    const file = files[0];
    try {
      const content = await readFile(join(dir, file), {
        encoding: 'utf-8',
      });
      return {
        ok: true,
        log: content,
        stamp: file.replace(/\.log$/, ''),
      };
    } catch {
      return { ok: true, log: '', stamp: null };
    }
  }

  /**
   * Orquestra a atualização do dicionário: valida pré-cheques (backup feito +
   * espaço em disco), garante o job config, reinicia o serviço do job
   * (dispara o UPDDISTR via ONSTART) e acompanha o log do AppServer do job
   * até um marcador de conclusão/falha ou o timeout.
   */
  async run(
    environmentId: string,
    opts: DictionaryRunOptions = {},
  ): Promise<DictionaryRunResult> {
    const envId = (environmentId ?? '').trim();
    if (!envId) {
      return {
        ok: false,
        error: 'Informe o identificador do ambiente ("environmentId").',
      };
    }
    if (this.isAnyBusy()) {
      const busy = this.getBusyEnvironments();
      return {
        ok: false,
        error: `Já existe uma operação de dicionário em andamento (${busy.join(', ')}). Aguarde a conclusão antes de tentar novamente.`,
      };
    }
    this.busyEnvironments.add(envId);
    try {
      return await this.runLocked(envId, opts);
    } finally {
      this.busyEnvironments.delete(envId);
    }
  }

  private async runLocked(
    environmentId: string,
    opts: DictionaryRunOptions,
  ): Promise<DictionaryRunResult> {
    const actor = opts.actor ?? 'web-ui';
    const stamp = stampNow();
    const logDir = this.dictionaryLogDir(environmentId);
    await mkdir(logDir, { recursive: true });
    const logPath = join(logDir, `${stamp}.log`);
    const tail: string[] = [];
    const progress: DictionaryProgressFn = async (message: string) => {
      const stamped = `[${new Date().toISOString().slice(11, 19)}] ${message}`;
      tail.push(stamped);
      try {
        await appendFile(logPath, `${stamped}\n`, { encoding: 'utf-8' });
      } catch {
        /* log em arquivo é best-effort */
      }
      if (opts.progress) await opts.progress(message);
    };

    const stored = this.lastPrepare.get(environmentId);
    const target: DictionaryTarget = opts.target ?? stored?.target ?? {};
    const backupDir = (opts.backupDir ?? stored?.backupDir ?? '').trim();
    const jobService = (
      opts.jobService ??
      target.jobService ??
      ''
    ).trim();
    const jobIniPath = (opts.jobIniPath ?? target.jobIniPath ?? '').trim();
    const protheusEnv = (opts.environment ?? environmentId).trim();
    const jobLogPath = (
      opts.jobLogPath ??
      target.jobLogPath ??
      (target.appserverDir?.trim()
        ? join(target.appserverDir.trim(), 'appserver.log')
        : '')
    ).trim();
    const companies = (opts.companies ?? []).map((c) => String(c)).filter(Boolean);
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const pollMs = opts.pollIntervalMs ?? DEFAULT_POLL_MS;
    const minFree = opts.minFreeBytes ?? DEFAULT_MIN_FREE_BYTES;
    const successRes = (opts.successMarkers ?? DEFAULT_SUCCESS_MARKERS).map(
      (p) => new RegExp(p, 'i'),
    );
    const failureRes = (opts.failureMarkers ?? DEFAULT_FAILURE_MARKERS).map(
      (p) => new RegExp(p, 'i'),
    );

    const finish = async (
      result: DictionaryRunResult,
    ): Promise<DictionaryRunResult> => {
      const full = { ...result, stamp, log: tail.join('\n') };
      this.lastResult.set(environmentId, {
        result: full,
        at: new Date().toISOString(),
        stamp,
      });
      this.audit.record({
        actor,
        action: 'Execução dicionário',
        target: environmentId,
        result: full.ok ? 'success' : 'failure',
        detail: {
          stamp,
          companies,
          jobService: jobService || undefined,
          error: full.error,
          markers: full.markers,
        },
      });
      await this.notify.notify(
        environmentId,
        'Execução dicionário',
        full.ok,
        full.ok
          ? `Dicionário atualizado com sucesso (${stamp}).`
          : `Atualização do dicionário falhou: ${full.error ?? 'verifique o log.'}`,
      );
      return full;
    };

    await progress(
      `Iniciando atualização do dicionário (UPDDISTR) no ambiente "${protheusEnv}".`,
    );
    if (companies.length > 0) {
      await progress(`Empresas: ${companies.join(', ')}.`);
    }

    // Pré-cheque 1: backup da etapa de preparação precisa existir.
    if (!backupDir || !existsSync(backupDir)) {
      const msg =
        'Backup da preparação não encontrado. Execute a preparação (POST /api/dictionary/prepare) antes de rodar o UPDDISTR.';
      await progress(`ERRO: ${msg}`);
      this.logger.warn(msg);
      return finish({ ok: false, error: msg, markers: [] });
    }
    await progress(`Backup da preparação localizado: "${backupDir}".`);

    // Pré-cheque 2: espaço em disco nas pastas do target.
    for (const dir of [
      target.systemLoadDir,
      target.systemDir,
      target.appserverDir,
      target.startPathDir,
    ]) {
      const clean = (dir ?? '').trim();
      if (!clean) continue;
      const free = this.freeBytesOn(clean);
      if (free === null) {
        await progress(
          `AVISO: não foi possível medir o espaço livre em "${clean}". Seguindo sem essa checagem.`,
        );
        continue;
      }
      if (free < minFree) {
        const msg = `Espaço livre insuficiente em "${clean}" (${Math.round(free / 1024 / 1024)} MB livres, mínimo ${Math.round(minFree / 1024 / 1024)} MB). Libere espaço e tente novamente.`;
        await progress(`ERRO: ${msg}`);
        this.logger.warn(msg);
        return finish({ ok: false, error: msg, markers: [] });
      }
    }
    await progress('Pré-cheques concluídos (backup e espaço em disco).');

    if (!jobService) {
      const msg =
        'Serviço do job não informado. Informe "jobService" (serviço do AppServer dedicado ao UPDDISTR).';
      await progress(`ERRO: ${msg}`);
      return finish({ ok: false, error: msg, markers: [] });
    }

    // Garante [UPDJOB]/[ONSTART] antes de reiniciar (idempotente).
    if (jobIniPath) {
      try {
        const cfg = await this.ensureJobConfig(jobIniPath, protheusEnv);
        await progress(
          cfg.changed
            ? `Job config atualizado em "${jobIniPath}" ([UPDJOB]/[ONSTART]).`
            : `Job config de "${jobIniPath}" já estava correto.`,
        );
      } catch (error) {
        const msg = `Não foi possível ajustar o .ini do job ("${jobIniPath}"): ${String(error)}`;
        await progress(`ERRO: ${msg}`);
        return finish({ ok: false, error: msg, markers: [] });
      }
    } else {
      await progress(
        'AVISO: caminho do .ini do job não informado; seguindo sem checar [UPDJOB]/[ONSTART].',
      );
    }

    if (!jobLogPath) {
      const msg =
        'Caminho do log do AppServer do job não definido. Informe "jobLogPath" ou a pasta do APPSERVER no target.';
      await progress(`ERRO: ${msg}`);
      return finish({ ok: false, error: msg, markers: [] });
    }

    // Reinicia o serviço do job: o UPDDISTR dispara via ONSTART.
    await progress(
      `Reiniciando o serviço do job "${jobService}" para disparar o UPDDISTR...`,
    );
    try {
      await this.sc.restart(jobService);
    } catch (error) {
      const msg = `Não foi possível reiniciar o serviço "${jobService}": ${String(error)}. Verifique se o serviço existe e se o PACA tem permissão para controlá-lo.`;
      await progress(`ERRO: ${msg}`);
      this.logger.warn(msg);
      return finish({ ok: false, error: msg, markers: [] });
    }
    await progress(
      `Serviço "${jobService}" reiniciado. Acompanhando "${jobLogPath}".`,
    );

    // Acompanha o log do job até marcador de conclusão/falha ou timeout.
    let startOffset = 0;
    try {
      const info = await stat(jobLogPath);
      startOffset = info.size;
    } catch {
      startOffset = 0;
    }
    const startedAt = Date.now();
    const markers: string[] = [];
    while (Date.now() - startedAt < timeoutMs) {
      await sleep(pollMs);
      let slice = '';
      try {
        const buffer = await readFile(jobLogPath);
        const text = iconv.decode(buffer, 'cp1252');
        slice = text.slice(startOffset);
        startOffset = text.length;
      } catch {
        continue;
      }
      if (!slice) continue;
      const failed = failureRes.find((re) => re.test(slice));
      if (failed) {
        const hit = slice.match(failed)?.[0] ?? failed.source;
        markers.push(hit);
        const msg = `O UPDDISTR sinalizou falha no log do job ("${hit.trim()}"). Verifique o log do AppServer para detalhes.`;
        await progress(`ERRO: ${msg}`);
        return finish({ ok: false, error: msg, markers });
      }
      const succeeded = successRes.find((re) => re.test(slice));
      if (succeeded) {
        const hit = slice.match(succeeded)?.[0] ?? succeeded.source;
        markers.push(hit);
        await progress(`UPDDISTR concluído ("${hit.trim()}").`);
        return finish({ ok: true, markers });
      }
    }
    const minutes = Math.max(1, Math.round(timeoutMs / 60000));
    const msg = `Tempo limite esgotado após ${minutes} min sem conclusão do UPDDISTR no log do job. Verifique o AppServer do job ("${jobService}") e o log "${jobLogPath}".`;
    await progress(`ERRO: ${msg}`);
    this.logger.warn(msg);
    return finish({ ok: false, error: msg, markers });
  }
}
