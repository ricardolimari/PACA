import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createReadStream, existsSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { basename, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { ProtheusDiscoveryService } from './discovery.service';
import { PatchService } from './patch.service';
import { SettingsRepository } from '../persistence';
import type { ProtheusEnvironment } from './protheus-environment';

const execFileAsync = promisify(execFile);

/** Papéis cobertos pela Central de Atualizações (só local, sem remoto). */
export type BinaryRole =
  'appserver' | 'dbaccess' | 'license' | 'tss' | 'webapp' | 'printer';

export const BINARY_ROLE_LABEL: Record<BinaryRole, string> = {
  appserver: 'AppServer',
  dbaccess: 'DBAccess',
  license: 'License Server',
  tss: 'TSS',
  webapp: 'WebApp',
  printer: 'Printer',
};

/** Binários-chave por papel (primeiro existente vence). */
const ROLE_KEY_FILES: Record<Exclude<BinaryRole, 'webapp'>, string[]> = {
  appserver: ['appserver.exe', 'totvsappserver.exe'],
  dbaccess: ['dbaccess64.exe', 'dbaccess.exe'],
  license: ['appserver.exe', 'totvsappserver.exe'],
  tss: ['tss.exe', 'appserver.exe', 'totvsappserver.exe'],
  printer: ['printer.exe', 'totvsprinter.exe'],
};

/** Limites de sanidade da varredura (pacote de referência pode ser grande). */
const REF_WALK_FILE_CAP = 20000;
const VERSION_CHECK_TIMEOUT_MS = 15_000;

/** "20.3.2.x" -> { parts: [20,3,2], rest: "x" } (tolerante). */
export function parseProductVersion(raw: string | null | undefined): {
  parts: number[];
  rest: string;
} {
  const m = String(raw ?? '')
    .trim()
    .match(/^(\d+(?:\.\d+)*)(.*)$/);
  if (!m) return { parts: [], rest: String(raw ?? '').trim() };
  return {
    parts: m[1].split('.').map((p) => Number(p)),
    rest: m[2].trim(),
  };
}

/**
 * Compara versões de produto: -1 (a<b), 0 (iguais), 1 (a>b). Partes
 * numéricas primeiro; sufixo (ex.: build) desempatando como texto.
 */
export function compareProductVersions(
  a: string | null | undefined,
  b: string | null | undefined,
): number {
  const pa = parseProductVersion(a);
  const pb = parseProductVersion(b);
  const n = Math.max(pa.parts.length, pb.parts.length);
  for (let i = 0; i < n; i++) {
    const va = pa.parts[i] ?? 0;
    const vb = pb.parts[i] ?? 0;
    if (va !== vb) return va < vb ? -1 : 1;
  }
  if (pa.rest === pb.rest) return 0;
  return pa.rest < pb.rest ? -1 : 1;
}

/**
 * Regra de nome do Printer (TOTVS): `printer.exe` acompanha
 * `appserver.exe`, `totvsprinter.exe` acompanha `totvsappserver.exe`.
 * Devolve mensagem de erro ou null quando ok/não se aplica.
 */
export function checkPrinterPair(
  patchPrinterFile: string | null,
  targetDir: string,
): string | null {
  if (!patchPrinterFile) return null;
  const lower = basename(patchPrinterFile).toLowerCase();
  const expected =
    lower === 'printer.exe'
      ? 'appserver.exe'
      : lower === 'totvsprinter.exe'
        ? 'totvsappserver.exe'
        : null;
  if (!expected) return null;
  if (existsSync(join(targetDir, expected))) return null;
  return (
    `O pacote traz "${basename(patchPrinterFile)}" mas o destino não tem ` +
    `"${expected}" — o binário do Printer deve acompanhar o do AppServer ` +
    `(printer.exe ↔ appserver.exe, totvsprinter.exe ↔ totvsappserver.exe).`
  );
}

/** Token `webapp-X.Y.Z` em nomes de arquivo/pasta (recursos, sem exe). */
export function findWebappToken(names: string[]): string | null {
  let best: string | null = null;
  for (const name of names) {
    const m = String(name ?? '').match(/webapp-(\d+\.\d+\.\d+)/i);
    if (!m) continue;
    if (!best || compareProductVersions(m[1], best) > 0) best = m[1];
  }
  return best;
}

export interface BinaryTargetInfo {
  role: BinaryRole;
  roleLabel: string;
  binDir: string;
  services: string[];
  keyFile: string | null;
  installedVersion: string | null;
  installedHash: string | null;
  referencePath: string | null;
  referenceVersion: string | null;
  referenceHash: string | null;
  status: 'atualizado' | 'desatualizado' | 'sem-referencia' | 'nao-encontrado';
  printerMismatch: string | null;
  error?: string;
}

export interface BinaryVersionsReport {
  ok: true;
  generatedAt: string;
  referenceDir: string | null;
  targets: BinaryTargetInfo[];
}

function sha256File(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(path);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => {
      try {
        resolve(hash.digest('hex'));
      } catch (e) {
        reject(e);
      }
    });
  });
}

async function walkFiles(dir: string, out: string[] = []): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (out.length >= REF_WALK_FILE_CAP) return out;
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
export class BinaryUpdateService {
  private readonly logger = new Logger(BinaryUpdateService.name);

  constructor(
    private readonly discovery: ProtheusDiscoveryService,
    private readonly settings: SettingsRepository,
    private readonly patch: PatchService,
  ) {}

  private async discoveredEnvironments(): Promise<ProtheusEnvironment[]> {
    const binPath = (this.settings.get('lastBinPath') ?? '').trim();
    const found: ProtheusEnvironment[] = [];
    if (binPath) {
      try {
        found.push(...(await this.discovery.discoverFolder(binPath)));
      } catch {
        /* pasta ilegível — segue com especiais */
      }
    }
    const specials: Array<[string, string | null | undefined]> = [
      ...this.settings
        .dbaPaths()
        .map((p) => ['dbaccess', p] as [string, string | null | undefined]),
      ['license', this.settings.get('lastLicensePath')],
      ...this.settings
        .tssPaths()
        .map((p) => ['tss', p] as [string, string | null | undefined]),
    ];
    for (const [kind, raw] of specials) {
      const root = String(raw ?? '').trim();
      if (!root) continue;
      try {
        const env = await this.discovery.discoverSpecial(
          kind as 'dbaccess' | 'license' | 'tss',
          root,
        );
        if (env) found.push(env);
      } catch {
        /* ignora especial ilegível */
      }
    }
    return found;
  }

  /** ProductVersion de vários arquivos numa única chamada PowerShell. */
  private async readProductVersions(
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
    } catch (e) {
      this.logger.debug(
        `Leitura de ProductVersion falhou: ${String(e instanceof Error ? e.message : e)}`,
      );
    }
    return result;
  }

  async getVersions(referenceDirRaw?: string): Promise<BinaryVersionsReport> {
    const generatedAt = new Date().toISOString();
    const referenceDir = String(referenceDirRaw ?? '').trim() || null;
    const envs = await this.discoveredEnvironments().catch(() => []);
    const relevant = envs.filter((e) =>
      ['appserver', 'dbaccess', 'license', 'tss'].includes(e.type),
    );

    // Índice da referência: nome minúsculo -> caminho (primeiro achado).
    // Pasta `webapp` da referência (para token e aplicação do papel webapp).
    const refIndex = new Map<string, string>();
    let refWebappDir: string | null = null;
    if (referenceDir && existsSync(referenceDir)) {
      try {
        if ((await stat(referenceDir)).isDirectory()) {
          const all = await walkFiles(referenceDir);
          for (const full of all) {
            const key = basename(full).toLowerCase();
            if (!refIndex.has(key)) refIndex.set(key, full);
            if (!refWebappDir) {
              const parts = full.split(sep);
              const idx = parts.findIndex((p) => p.toLowerCase() === 'webapp');
              if (idx >= 0) {
                refWebappDir = parts.slice(0, idx + 1).join(sep);
              }
            }
          }
        }
      } catch {
        /* referência ilegível: trata como ausente */
      }
    }

    const byDir = new Map<string, ProtheusEnvironment[]>();
    for (const env of relevant) {
      const list = byDir.get(env.binPath) ?? [];
      list.push(env);
      byDir.set(env.binPath, list);
    }

    interface PendingTarget {
      role: BinaryRole;
      roleLabel: string;
      binDir: string;
      services: string[];
      keyFile: string | null;
      installedVersion?: string | null;
      referencePath?: string | null;
      webappToken?: string | null;
      referenceToken?: string | null;
      printerMismatch?: string | null;
    }
    const pending: PendingTarget[] = [];
    const roleFor = (type: string): BinaryRole =>
      type === 'dbaccess'
        ? 'dbaccess'
        : type === 'license'
          ? 'license'
          : type === 'tss'
            ? 'tss'
            : 'appserver';

    for (const [binDir, group] of byDir) {
      const role = roleFor(group[0]?.type ?? 'appserver');
      const services = [...new Set(group.map((e) => e.serviceName))];
      let keyFile: string | null = null;
      for (const name of ROLE_KEY_FILES[role]) {
        const candidate = join(binDir, name);
        if (existsSync(candidate)) {
          keyFile = candidate;
          break;
        }
      }
      pending.push({
        role,
        roleLabel: BINARY_ROLE_LABEL[role],
        binDir,
        services,
        keyFile,
      });
      if (role === 'appserver') {
        const webappDir = join(binDir, 'webapp');
        const printer = (['printer.exe', 'totvsprinter.exe'] as const)
          .map((n) => join(binDir, n))
          .find((p) => existsSync(p));
        let token: string | null = null;
        if (existsSync(webappDir)) {
          try {
            const names = (await walkFiles(webappDir)).map((f) =>
              relative(webappDir, f).split(sep).join('/'),
            );
            token = findWebappToken(names);
          } catch {
            token = null;
          }
        }
        if (token || printer) {
          if (token) {
            let refToken: string | null = null;
            if (refWebappDir) {
              try {
                const refNames = (await walkFiles(refWebappDir)).map((f) =>
                  relative(refWebappDir, f).split(sep).join('/'),
                );
                refToken = findWebappToken(refNames);
              } catch {
                refToken = null;
              }
            }
            pending.push({
              role: 'webapp',
              roleLabel: BINARY_ROLE_LABEL.webapp,
              binDir: webappDir,
              services,
              keyFile: null,
              webappToken: token,
              referencePath: refWebappDir,
              referenceToken: refToken,
            });
          }
          if (printer) {
            const refPrinter =
              refIndex.get('printer.exe') ??
              refIndex.get('totvsprinter.exe') ??
              null;
            pending.push({
              role: 'printer',
              roleLabel: BINARY_ROLE_LABEL.printer,
              binDir,
              services,
              keyFile: printer,
              referencePath: refPrinter,
              printerMismatch: checkPrinterPair(
                refPrinter ? basename(refPrinter) : null,
                binDir,
              ),
            });
          }
        }
      }
    }

    const exeTargets = pending.filter((t) => t.keyFile);
    const versions = await this.readProductVersions(
      exeTargets.map((t) => t.keyFile as string),
    );
    const targets: BinaryTargetInfo[] = [];
    for (const t of pending) {
      try {
        if (t.role === 'webapp') {
          const status =
            !t.referenceToken || !t.webappToken
              ? 'sem-referencia'
              : t.referenceToken === t.webappToken
                ? 'atualizado'
                : 'desatualizado';
          targets.push({
            role: t.role,
            roleLabel: t.roleLabel,
            binDir: t.binDir,
            services: t.services,
            keyFile: null,
            installedVersion: t.webappToken ?? null,
            installedHash: null,
            referencePath: t.referencePath ?? null,
            referenceVersion: t.referenceToken ?? null,
            referenceHash: null,
            status,
            printerMismatch: null,
          });
          continue;
        }
        if (!t.keyFile) {
          targets.push({
            role: t.role,
            roleLabel: t.roleLabel,
            binDir: t.binDir,
            services: t.services,
            keyFile: null,
            installedVersion: null,
            installedHash: null,
            referencePath: t.referencePath ?? null,
            referenceVersion: null,
            referenceHash: null,
            status: 'nao-encontrado',
            printerMismatch: t.printerMismatch ?? null,
          });
          continue;
        }
        const installedVersion = versions.get(t.keyFile) ?? null;
        const installedHash = await sha256File(t.keyFile).catch(() => null);
        const refPath =
          t.referencePath ??
          refIndex.get(basename(t.keyFile).toLowerCase()) ??
          null;
        let referenceVersion: string | null = null;
        let referenceHash: string | null = null;
        if (refPath && existsSync(refPath)) {
          const refVersions = await this.readProductVersions([refPath]);
          referenceVersion = refVersions.get(refPath) ?? null;
          referenceHash = await sha256File(refPath).catch(() => null);
        }
        const status =
          !refPath || !referenceHash
            ? 'sem-referencia'
            : installedHash && installedHash === referenceHash
              ? 'atualizado'
              : 'desatualizado';
        targets.push({
          role: t.role,
          roleLabel: t.roleLabel,
          binDir: t.binDir,
          services: t.services,
          keyFile: basename(t.keyFile),
          installedVersion,
          installedHash,
          referencePath: refPath,
          referenceVersion,
          referenceHash,
          status,
          printerMismatch: t.printerMismatch ?? null,
        });
      } catch (e) {
        targets.push({
          role: t.role,
          roleLabel: t.roleLabel,
          binDir: t.binDir,
          services: t.services,
          keyFile: t.keyFile ? basename(t.keyFile) : null,
          installedVersion: null,
          installedHash: null,
          referencePath: null,
          referenceVersion: null,
          referenceHash: null,
          status: 'nao-encontrado',
          printerMismatch: null,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    }
    targets.sort((a, b) =>
      `${a.roleLabel}${a.binDir}`.localeCompare(
        `${b.roleLabel}${b.binDir}`,
        'pt-BR',
      ),
    );
    return { ok: true, generatedAt, referenceDir, targets };
  }

  /**
   * Aplica referência num destino (por papel): valida a regra do Printer e
   * delega ao PatchService (backup + auditoria ficam com o chamador, como no
   * apply normal). Restart dos serviços é feito pelo frontend chamador.
   */
  async applyRole(patchDir: string, targetDir: string) {
    const patch = String(patchDir ?? '').trim();
    const target = String(targetDir ?? '').trim();
    if (!patch || !target) {
      throw new BadRequestException('Informe "patchDir" e "targetDir".');
    }
    let entries: string[];
    try {
      entries = await readdir(patch);
    } catch {
      throw new BadRequestException(
        `Pasta de referência "${patch}" ilegível ou inexistente.`,
      );
    }
    const lowered = entries.map((e) => e.toLowerCase());
    const printerFile = ['printer.exe', 'totvsprinter.exe'].find((n) =>
      lowered.includes(n),
    );
    if (printerFile) {
      const mismatch = checkPrinterPair(printerFile, target);
      if (mismatch) throw new BadRequestException(mismatch);
    }
    return this.patch.apply(patch, target, 'applyRole');
  }
}
