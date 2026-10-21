import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import {
  createReadStream,
  existsSync,
  readFileSync,
  type Dirent,
} from 'node:fs';
import { mkdir, readdir, rm } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import AdmZip from 'adm-zip';
import { pacaConfig } from '../config/paca.config';
import { ProtheusDiscoveryService } from './discovery.service';
import { PatchService } from './patch.service';
import { RpoDeployService } from './rpo-deploy.service';
import { ScService } from './sc.service';
import { LibUpdateRepository, SettingsRepository } from '../persistence';
import type { ProtheusEnvironment } from './protheus-environment';

const execFileAsync = promisify(execFile);
const VERSION_CHECK_TIMEOUT_MS = 15_000;

/** Papéis da página Binários (upload de ZIP + Inspecionar + Atualizar). */
export type BinaryPageRole = 'appserver' | 'dbaccess' | 'lib';

export const BINARY_PAGE_ROLE_LABEL: Record<BinaryPageRole, string> = {
  appserver: 'AppServer',
  dbaccess: 'DBAccess',
  lib: 'LIB (patch estrutural)',
};

/** Binário-chave por papel (mesma regra da Central, primeiro achado vence). */
const ROLE_KEY_FILES: Record<'appserver' | 'dbaccess', string[]> = {
  appserver: ['appserver.exe', 'totvsappserver.exe'],
  dbaccess: ['dbaccess64.exe', 'dbaccess.exe'],
};

/** Arquivos de configuração do cliente por papel — intocáveis. */
const ROLE_INI_FILES: Record<'appserver' | 'dbaccess', string[]> = {
  appserver: ['appserver.ini', 'totvsappserver.ini'],
  dbaccess: ['dbaccess.ini'],
};

/**
 * Proteção de arquivos do cliente: .ini de configuração do papel e
 * certificados (.pem/.crt) NUNCA são copiados, substituídos ou apagados
 * pelo fluxo de atualização de binários — nem vindo do pacote, nem no
 * rollback. Pacotes oficiais não os trazem; a regra existe para pacotes
 * caseiros montados à mão.
 */
export function isProtectedBinaryFile(
  role: 'appserver' | 'dbaccess',
  relativePath: string,
): boolean {
  const normalized = String(relativePath ?? '')
    .replace(/\//g, '\\')
    .toLowerCase();
  const base = normalized.split('\\').pop() ?? '';
  if (base.endsWith('.pem') || base.endsWith('.crt')) return true;
  return ROLE_INI_FILES[role].includes(base);
}

export interface BinaryInspectTarget {
  /** binDir (appserver/dbaccess) ou serviceName (lib). */
  id: string;
  label: string;
  binDir?: string;
  services?: string[];
  keyFile?: string | null;
  installedVersion?: string | null;
  referenceVersion?: string | null;
  installedHash?: string | null;
  referenceHash?: string | null;
  lastLib?: { zipName: string; appliedAt: string; actor: string | null } | null;
  status: 'atualizado' | 'desatualizado' | 'sem-referencia' | 'nao-encontrado';
}

export interface BinaryInspectReport {
  ok: boolean;
  error?: string;
  role: BinaryPageRole;
  zipPath: string;
  zipName: string;
  zipHash: string;
  /** Arquivos do pacote que serão mantidos (proteção do cliente). */
  protectedFiles: string[];
  /** Arquivos que serão copiados (se aplicar). */
  totalFiles?: number;
  totalBytes?: number;
  replacements?: number;
  targets: BinaryInspectTarget[];
  note?: string;
}

export interface BinaryUpdateTargetResult {
  id: string;
  label: string;
  binDir?: string;
  services?: string[];
  ok: boolean;
  stoppedServices?: string[];
  startedServices?: string[];
  copied?: number;
  replaced?: number;
  backupPath?: string;
  failed?: Array<{ relative: string; reason: string }>;
  error?: string;
}

export interface BinaryUpdateResult {
  ok: boolean;
  error?: string;
  role: BinaryPageRole;
  zipPath: string;
  zipName: string;
  results: BinaryUpdateTargetResult[];
}

function sha256File(path: string): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(path);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolvePromise(hash.digest('hex')));
  });
}

/** ProductVersion de vários arquivos numa única chamada PowerShell. */
async function readProductVersions(
  files: string[],
): Promise<Map<string, string | null>> {
  const result = new Map<string, string | null>();
  const unique = [...new Set(files.filter(Boolean))];
  for (const f of unique) result.set(f, null);
  if (!unique.length) return result;
  const literal = unique.map((f) => `'${f.replace(/'/g, "''")}'`).join(',');
  const script =
    `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; ` +
    `$files = @(${literal}); ` +
    `foreach ($f in $files) { ` +
    `try { $v = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($f).ProductVersion; ` +
    `Write-Output ($f + '|' + $v) } catch { Write-Output ($f + '|') } ` +
    `}`;
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { timeout: VERSION_CHECK_TIMEOUT_MS, windowsHide: true },
    );
    for (const line of String(stdout ?? '').split(/\r?\n/)) {
      const idx = line.indexOf('|');
      if (idx < 0) continue;
      const file = line.slice(0, idx);
      const version = line.slice(idx + 1).trim();
      if (result.has(file)) result.set(file, version || null);
    }
  } catch {
    /* sem versão — comparação por hash continua valendo */
  }
  return result;
}

async function walkFiles(dir: string, out: string[] = []): Promise<string[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name === '__MACOSX' || entry.name === '.DS_Store') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkFiles(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

@Injectable()
export class BinariesService {
  private readonly logger = new Logger(BinariesService.name);
  /** True enquanto há uma atualização de binários em curso (por página). */
  private busy = false;
  private log: string[] = [];

  constructor(
    private readonly discovery: ProtheusDiscoveryService,
    private readonly settings: SettingsRepository,
    private readonly patch: PatchService,
    private readonly sc: ScService,
    private readonly rpo: RpoDeployService,
    private readonly libUpdates: LibUpdateRepository,
  ) {}

  isBusy(): boolean {
    return this.busy;
  }

  getLog(): { ok: boolean; log: string } {
    return { ok: true, log: this.log.join('\n') };
  }

  private pushLog(line: string): void {
    this.log.push(`${new Date().toISOString()} ${line}`);
    if (this.log.length > 300) {
      this.log.splice(0, this.log.length - 300);
    }
  }

  /** Caminho do ZIP tem que estar dentro da área de uploads do PACA. */
  private validateUploadPath(zipPath: string): string {
    const resolved = resolve(String(zipPath ?? '').trim());
    const uploadsRoot = resolve(join(pacaConfig.dataDir, 'uploads'));
    if (resolved !== uploadsRoot && !resolved.startsWith(`${uploadsRoot}\\`)) {
      throw new BadRequestException(
        `Arquivo fora da área de upload: "${zipPath}".`,
      );
    }
    if (!existsSync(resolved)) {
      throw new BadRequestException(`O arquivo "${zipPath}" não existe.`);
    }
    return resolved;
  }

  private async discoveredEnvironments(): Promise<ProtheusEnvironment[]> {
    const found: ProtheusEnvironment[] = [];
    const binPath = (this.settings.get('lastBinPath') ?? '').trim();
    if (binPath) {
      try {
        found.push(...(await this.discovery.discoverFolder(binPath)));
      } catch {
        /* pasta ilegível — segue com especiais */
      }
    }
    const dbaRoot = (this.settings.get('lastDbaPath') ?? '').trim();
    if (dbaRoot) {
      try {
        const env = await this.discovery.discoverSpecial('dbaccess', dbaRoot);
        if (env) found.push(env);
      } catch {
        /* ignora especial ilegível */
      }
    }
    return found;
  }

  /** Alvos por papel: binDir agrupado + serviços daquele diretório. */
  private async targetsFor(
    role: 'appserver' | 'dbaccess',
  ): Promise<
    Array<{ binDir: string; services: string[]; keyFile: string | null }>
  > {
    const envs = await this.discoveredEnvironments();
    const relevant = envs.filter((e) =>
      role === 'dbaccess' ? e.type === 'dbaccess' : e.type !== 'dbaccess',
    );
    const byDir = new Map<string, ProtheusEnvironment[]>();
    for (const env of relevant) {
      const list = byDir.get(env.binPath) ?? [];
      list.push(env);
      byDir.set(env.binPath, list);
    }
    const targets: Array<{
      binDir: string;
      services: string[];
      keyFile: string | null;
    }> = [];
    for (const [binDir, group] of byDir) {
      const services = [...new Set(group.map((e) => e.serviceName))];
      let keyFile: string | null = null;
      for (const name of ROLE_KEY_FILES[role]) {
        if (existsSync(join(binDir, name))) {
          keyFile = join(binDir, name);
          break;
        }
      }
      targets.push({ binDir, services, keyFile });
    }
    targets.sort((a, b) => a.binDir.localeCompare(b.binDir, 'pt-BR'));
    return targets;
  }

  /** Todos os appservers (serviceName deduplicado) — alvos do LIB. */
  private async appserverServices(): Promise<
    Array<{ serviceName: string; displayName: string }>
  > {
    const envs = await this.discoveredEnvironments();
    const byService = new Map<string, ProtheusEnvironment>();
    for (const env of envs) {
      if (env.type === 'dbaccess') continue;
      if (!byService.has(env.serviceName)) byService.set(env.serviceName, env);
    }
    return [...byService.values()].map((e) => ({
      serviceName: e.serviceName,
      displayName: e.serviceDisplayName || e.serviceName,
    }));
  }

  /**
   * Descompacta o ZIP numa pasta temporária e devolve a raiz do pacote:
   * o diretório que contém o binário-chave do papel (pacotes oficiais
   * podem aninhar tudo em "appserver\..." — a raiz relativa é essa).
   */
  private async extractZip(
    zipPath: string,
    role: BinaryPageRole,
  ): Promise<{ extractDir: string; sourceRoot: string; cleanup: () => void }> {
    const extractDir = join(
      pacaConfig.dataDir,
      'binaries-tmp',
      `${role}-${randomUUID()}`,
    );
    await mkdir(extractDir, { recursive: true });
    const cleanup = () => {
      rm(extractDir, { recursive: true, force: true }).catch(() => {});
    };
    try {
      const zip = new AdmZip(readFileSync(zipPath));
      zip.extractAllTo(extractDir, true);
    } catch (error) {
      cleanup();
      throw new BadRequestException(
        `Não foi possível descompactar "${basename(zipPath)}": ${String(
          error instanceof Error ? error.message : error,
        )}`,
      );
    }
    const files = await walkFiles(extractDir);
    if (!files.length) {
      cleanup();
      throw new BadRequestException(
        'O ZIP está vazio — nenhum arquivo para atualizar.',
      );
    }
    let sourceRoot = extractDir;
    if (role !== 'lib') {
      const keyNames = ROLE_KEY_FILES[role].map((n) => n.toLowerCase());
      const key = files.find((f) =>
        keyNames.includes(basename(f).toLowerCase()),
      );
      if (!key) {
        cleanup();
        throw new BadRequestException(
          role === 'appserver'
            ? 'O ZIP não contém appserver.exe/totvsappserver.exe — não parece um pacote de AppServer.'
            : 'O ZIP não contém dbaccess64.exe/dbaccess.exe — não parece um pacote de DBAccess.',
        );
      }
      sourceRoot = dirname(key);
    }
    return { extractDir, sourceRoot, cleanup };
  }

  async inspect(
    role: BinaryPageRole,
    zipPathRaw: string,
  ): Promise<BinaryInspectReport> {
    const zipPath = this.validateUploadPath(zipPathRaw);
    const zipName = basename(zipPath);
    const zipHash = await sha256File(zipPath);
    const base: BinaryInspectReport = {
      ok: true,
      role,
      zipPath,
      zipName,
      zipHash,
      protectedFiles: [],
      targets: [],
    };

    if (role === 'lib') {
      const services = await this.appserverServices();
      if (!services.length) {
        return {
          ...base,
          note: 'Nenhum appserver descoberto — salve a pasta de binários na Config e escaneie.',
          targets: [],
        };
      }
      const targets: BinaryInspectTarget[] = services.map((s) => {
        const last = this.libUpdates.get(s.serviceName);
        return {
          id: s.serviceName,
          label: s.displayName,
          services: [s.serviceName],
          lastLib: last
            ? {
                zipName: last.zipName,
                appliedAt: last.appliedAt,
                actor: last.actor,
              }
            : null,
          status:
            last && last.zipHash === zipHash ? 'atualizado' : 'desatualizado',
        };
      });
      return { ...base, targets };
    }

    // appserver / dbaccess — descompacta e compara hash/versão por alvo.
    const { sourceRoot, cleanup } = await this.extractZip(zipPath, role);
    try {
      const targets = await this.targetsFor(role);
      if (!targets.length) {
        return {
          ...base,
          note:
            role === 'dbaccess'
              ? 'Nenhum DBAccess descoberto — salve a pasta do DBAccess na Config.'
              : 'Nenhum appserver descoberto — salve a pasta de binários na Config e escaneie.',
          targets: [],
        };
      }

      // Arquivos protegidos presentes no pacote (serão pulados).
      const all = await walkFiles(sourceRoot);
      const protectedFiles: string[] = [];
      for (const f of all) {
        const rel = relative(sourceRoot, f);
        if (isProtectedBinaryFile(role, rel)) protectedFiles.push(rel);
      }

      // Dry-run do PatchService (respeita a proteção) para contagem.
      const inspection = await this.patch.inspect(
        sourceRoot,
        targets[0].binDir,
        {
          skip: (rel) => isProtectedBinaryFile(role, rel),
        },
      );

      // Comparação por alvo: hash do binário-chave instalado vs do pacote.
      const zipKey =
        all.find((f) =>
          ROLE_KEY_FILES[role]
            .map((n) => n.toLowerCase())
            .includes(basename(f).toLowerCase()),
        ) ?? null;
      const zipKeyHash = zipKey ? await sha256File(zipKey) : null;
      const keyPaths = [
        ...(zipKey ? [zipKey] : []),
        ...targets.map((t) => t.keyFile).filter(Boolean),
      ] as string[];
      const versions = await readProductVersions(keyPaths);
      const reportTargets: BinaryInspectTarget[] = [];
      for (const t of targets) {
        if (!t.keyFile) {
          reportTargets.push({
            id: t.binDir,
            label: t.binDir,
            binDir: t.binDir,
            services: t.services,
            keyFile: null,
            status: 'nao-encontrado',
          });
          continue;
        }
        const installedHash = await sha256File(t.keyFile).catch(() => null);
        reportTargets.push({
          id: t.binDir,
          label: t.binDir,
          binDir: t.binDir,
          services: t.services,
          keyFile: basename(t.keyFile),
          installedVersion: versions.get(t.keyFile) ?? null,
          referenceVersion: zipKey ? (versions.get(zipKey) ?? null) : null,
          installedHash,
          referenceHash: zipKeyHash,
          status:
            installedHash && installedHash === zipKeyHash
              ? 'atualizado'
              : 'desatualizado',
        });
      }

      return {
        ...base,
        protectedFiles,
        totalFiles: inspection.totalFiles,
        totalBytes: inspection.totalBytes,
        replacements: inspection.replacements,
        targets: reportTargets,
        note: inspection.note,
      };
    } finally {
      cleanup();
    }
  }

  async update(
    role: BinaryPageRole,
    zipPathRaw: string,
    actor = 'web-ui',
  ): Promise<BinaryUpdateResult> {
    const zipPath = this.validateUploadPath(zipPathRaw);
    const zipName = basename(zipPath);
    const zipHash = await sha256File(zipPath);
    if (this.busy) {
      return {
        ok: false,
        error:
          'Já existe uma atualização de binários em andamento. Aguarde a conclusão.',
        role,
        zipPath,
        zipName,
        results: [],
      };
    }
    if (this.rpo.isAnyBusy()) {
      return {
        ok: false,
        error:
          'Já existe uma aplicação em andamento. Aguarde ela terminar (incluindo o reinício dos appservers) antes de atualizar binários.',
        role,
        zipPath,
        zipName,
        results: [],
      };
    }
    this.busy = true;
    this.log = [`Iniciando atualização de ${BINARY_PAGE_ROLE_LABEL[role]}…`];
    try {
      const { extractDir, sourceRoot, cleanup } = await this.extractZip(
        zipPath,
        role,
      );
      try {
        if (role === 'lib') {
          return await this.updateLib(
            zipPath,
            zipName,
            zipHash,
            extractDir,
            actor,
          );
        }
        return await this.updateExe(role, zipPath, zipName, sourceRoot, actor);
      } finally {
        cleanup();
      }
    } finally {
      this.busy = false;
      this.pushLog('Atualização concluída.');
    }
  }

  /** AppServer/DBAccess: parar serviço → copiar (com backup) → reiniciar. */
  private async updateExe(
    role: 'appserver' | 'dbaccess',
    zipPath: string,
    zipName: string,
    sourceRoot: string,
    actor: string,
  ): Promise<BinaryUpdateResult> {
    const targets = await this.targetsFor(role);
    if (!targets.length) {
      return {
        ok: false,
        error:
          role === 'dbaccess'
            ? 'Nenhum DBAccess descoberto — salve a pasta do DBAccess na Config.'
            : 'Nenhum appserver descoberto — salve a pasta de binários na Config e escaneie.',
        role,
        zipPath,
        zipName,
        results: [],
      };
    }
    const results: BinaryUpdateTargetResult[] = [];
    let allOk = true;
    this.pushLog(`Atualização iniciada por "${actor}".`);
    for (const t of targets) {
      this.pushLog(`Alvo "${t.binDir}" (serviços: ${t.services.join(', ')})…`);
      const stopped: string[] = [];
      const started: string[] = [];
      const entry: BinaryUpdateTargetResult = {
        id: t.binDir,
        label: t.binDir,
        binDir: t.binDir,
        services: t.services,
        ok: false,
        stoppedServices: stopped,
        startedServices: started,
      };
      try {
        // 1) Parar os serviços do diretório (o .exe em execução trava a cópia).
        for (const svc of t.services) {
          try {
            const st = await this.sc.query(svc);
            if (st.found && st.state === 'RUNNING') {
              await this.sc.stop(svc);
              stopped.push(svc);
              this.pushLog(`Serviço "${svc}" parado.`);
            }
          } catch (error) {
            this.pushLog(`Falha ao parar "${svc}": ${String(error)}`);
          }
        }
        // 2) Copiar com backup automático + proteção do cliente + retenção 3.
        const result = await this.patch.apply(sourceRoot, t.binDir, 'binary', {
          skip: (rel) => isProtectedBinaryFile(role, rel),
          keepBackups: 3,
        });
        entry.copied = result.copied?.length ?? 0;
        entry.replaced = result.replaced?.length ?? 0;
        entry.backupPath = result.backupPath;
        entry.failed = result.failed;
        entry.ok = result.ok;
        if (!result.ok) {
          entry.error = result.error ?? 'falha ao copiar arquivos';
          allOk = false;
        }
        this.pushLog(
          `Alvo "${t.binDir}": ${entry.copied} copiado(s), ${entry.replaced} substituído(s).`,
        );
      } catch (error) {
        entry.ok = false;
        entry.error = String(error);
        allOk = false;
      } finally {
        // 3) Reiniciar sempre — inclusive em falha, ambiente nunca fica no chão.
        for (const svc of t.services) {
          try {
            await this.sc.start(svc);
            started.push(svc);
            this.pushLog(`Serviço "${svc}" reiniciado.`);
          } catch (error) {
            this.pushLog(`Falha ao reiniciar "${svc}": ${String(error)}`);
          }
        }
      }
      results.push(entry);
    }
    return { ok: allOk, role, zipPath, zipName, results };
  }

  /** LIB: aplica o(s) .ptm no RPO de cada appserver via pipeline de deploy. */
  private async updateLib(
    zipPath: string,
    zipName: string,
    zipHash: string,
    extractDir: string,
    actor: string,
  ): Promise<BinaryUpdateResult> {
    const services = await this.appserverServices();
    if (!services.length) {
      return {
        ok: false,
        error:
          'Nenhum appserver descoberto — salve a pasta de binários na Config e escaneie.',
        role: 'lib',
        zipPath,
        zipName,
        results: [],
      };
    }
    const all = await walkFiles(extractDir);
    const ptms = all.filter((f) => /\.(ptm|upd|pak)$/i.test(basename(f)));
    if (!ptms.length) {
      return {
        ok: false,
        error:
          'O ZIP do LIB não contém nenhum patch (.ptm/.upd/.pak) — não parece um LIB.',
        role: 'lib',
        zipPath,
        zipName,
        results: [],
      };
    }
    const results: BinaryUpdateTargetResult[] = [];
    let allOk = true;
    for (const s of services) {
      const entry: BinaryUpdateTargetResult = {
        id: s.serviceName,
        label: s.displayName,
        services: [s.serviceName],
        ok: false,
      };
      try {
        this.pushLog(`LIB em "${s.serviceName}"…`);
        const result = await this.rpo.deploy(s.serviceName, ptms, actor, {
          restart: true,
          confirmCloneCompila: true,
          description: `LIB ${zipName}`.slice(0, 500),
        });
        entry.ok = result.ok;
        if (!result.ok) {
          entry.error = result.error ?? 'falha no deploy do LIB';
          allOk = false;
        } else {
          this.libUpdates.record({
            environmentId: s.serviceName,
            zipName,
            zipHash,
            appliedAt: new Date().toISOString(),
            actor,
          });
          this.pushLog(`LIB aplicado em "${s.serviceName}".`);
        }
      } catch (error) {
        entry.ok = false;
        entry.error = String(error);
        allOk = false;
      }
      results.push(entry);
    }
    return { ok: allOk, role: 'lib', zipPath, zipName, results };
  }
}
