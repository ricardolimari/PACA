import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { IniFile } from './ini-file';
import {
  decodeIniBuffer,
  dominantEol,
  pruneIniBackups,
  recordIniBackupIndex,
  withIniLock,
  writeIniAtomic,
} from './ini-io';
import { ScService } from './sc.service';
import { RpoDeployService, rpoAnchorFolder } from './rpo-deploy.service';
import { AuditLogService } from '../persistence';
import { pacaConfig } from '../config/paca.config';

/** Nome de ambiente Protheus: só A-Z, 0-9 e _ em maiúsculo. */
export const ENV_NAME_RE = /^[A-Z0-9_]+$/;

export interface EnvSectionCandidate {
  name: string;
  folder: string;
  rpoFiles: string[];
}

export interface CreateEnvironmentInput {
  iniPath: string;
  baseSection: string;
  newName: string;
}

export interface CreateEnvironmentResult {
  ok: boolean;
  iniPath: string;
  baseSection: string;
  newName: string;
  newFolder: string;
  serviceName: string;
  restarted: boolean;
  restartState?: string;
  copiedFiles?: number;
  backupPath: string;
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

function basenameOfRpoPath(value: string): string {
  const parts = value.split(/[\\/]/);
  return parts[parts.length - 1]?.trim() ?? value.trim();
}

function dirnameOfRpoPath(value: string): string {
  const idx = Math.max(value.lastIndexOf('\\'), value.lastIndexOf('/'));
  if (idx <= 0) return value;
  const dir = value.slice(0, idx).trim();
  return dir || value;
}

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

/**
 * Criação de ambientes Protheus por duplicação de seção do `.ini`.
 *
 * - Valida o nome (A-Z0-9_ maiúsculo, erro amigável).
 * - Duplica `[baseSection]` criando `[newName]` com SourcePath próprio
 *   (pasta nova clonada do RPO de origem só com os arquivos efetivos,
 *   via `RpoDeployService.copyEffectiveRpoFiles`; RpoCustom anda junto).
 * - Backup do `.ini` antes de gravar (CP1252, tmp + rename).
 * - Reinicia o serviço dono para a nova seção valer (logado).
 */
@Injectable()
export class EnvironmentCreateService {
  private readonly logger = new Logger(EnvironmentCreateService.name);

  constructor(
    private readonly sc: ScService,
    private readonly rpo: RpoDeployService,
    private readonly audit: AuditLogService,
  ) {}

  /** Valida o nome do novo ambiente; lança BadRequestException amigável. */
  validateName(raw: unknown): string {
    const name = typeof raw === 'string' ? raw.trim() : '';
    if (!name) {
      throw new BadRequestException(
        'Informe o nome do novo ambiente (ex.: P12_NOVO).',
      );
    }
    if (!ENV_NAME_RE.test(name)) {
      throw new BadRequestException(
        `Nome "${name}" inválido: use só letras maiúsculas A-Z, números 0-9 e sublinhado _ (ex.: P12_NOVO). Sem espaços nem acentos.`,
      );
    }
    return name;
  }

  /** Seções candidatas a base: toda seção com SourcePath próprio. */
  async listSections(iniPath: string): Promise<{
    iniPath: string;
    serviceName: string;
    sections: EnvSectionCandidate[];
  }> {
    const full = this.requireIniFile(iniPath);
    const file = await IniFile.read(full);
    const sections: EnvSectionCandidate[] = [];
    for (const [name, section] of Object.entries(file.document)) {
      if (!section || typeof section !== 'object') continue;
      const rec = section as Record<string, unknown>;
      const srcKey = Object.keys(rec).find(
        (k) => k.toLowerCase() === 'sourcepath',
      );
      if (!srcKey || typeof rec[srcKey] !== 'string') continue;
      const rawValue = String(rec[srcKey]);
      if (!rawValue.trim()) continue;
      const sourceValue = stripOuterQuotes(rawValue.trim());
      if (!sourceValue) continue;
      const customKey = Object.keys(rec).find(
        (k) => k.toLowerCase() === 'rpocustom',
      );
      const customRaw =
        customKey && typeof rec[customKey] === 'string'
          ? String(rec[customKey])
          : '';
      const customValue = customRaw.trim()
        ? stripOuterQuotes(customRaw.trim())
        : '';
      const { folder, rpoFiles } = splitSourceAndRpoFiles(
        sourceValue,
        customValue,
      );
      sections.push({ name, folder, rpoFiles });
    }
    return {
      iniPath: full,
      serviceName: file.getServiceName() ?? '',
      sections,
    };
  }

  async create(
    input: CreateEnvironmentInput,
    actor = 'web-ui',
  ): Promise<CreateEnvironmentResult> {
    const full = this.requireIniFile(input.iniPath);
    const baseSection = (input.baseSection ?? '').trim();
    if (!baseSection) {
      throw new BadRequestException(
        'Informe a seção base (ambiente de origem) para duplicar.',
      );
    }
    const newName = this.validateName(input.newName);

    const file = await IniFile.read(full);
    const docKeys = Object.keys(file.document);
    const baseKey = docKeys.find(
      (k) => k.toLowerCase() === baseSection.toLowerCase(),
    );
    if (!baseKey) {
      throw new BadRequestException(
        `Seção [${baseSection}] não encontrada em "${full}". Escolha uma das seções com SourcePath listadas.`,
      );
    }
    const clash = docKeys.find(
      (k) => k.toLowerCase() === newName.toLowerCase(),
    );
    if (clash) {
      throw new BadRequestException(
        `Já existe uma seção [${clash}] neste .ini — escolha outro nome para o novo ambiente.`,
      );
    }

    // Origem: SourcePath + efetivos da seção base.
    const baseSec = file.document[baseKey] as Record<string, unknown>;
    const srcKey = Object.keys(baseSec).find(
      (k) => k.toLowerCase() === 'sourcepath',
    );
    const rawSource =
      srcKey && typeof baseSec[srcKey] === 'string'
        ? String(baseSec[srcKey])
        : '';
    if (!rawSource.trim()) {
      throw new BadRequestException(
        `A seção [${baseKey}] não tem SourcePath próprio — escolha um ambiente com RPO para duplicar.`,
      );
    }
    const sourceValue = stripOuterQuotes(rawSource.trim());
    const customKey = Object.keys(baseSec).find(
      (k) => k.toLowerCase() === 'rpocustom',
    );
    const customRaw =
      customKey && typeof baseSec[customKey] === 'string'
        ? String(baseSec[customKey])
        : '';
    const customValue = customRaw.trim()
      ? stripOuterQuotes(customRaw.trim())
      : '';
    const { folder: sourceFolder, rpoFiles } = splitSourceAndRpoFiles(
      sourceValue,
      customValue,
    );
    if (!existsSync(sourceFolder)) {
      throw new BadRequestException(
        `Pasta de origem do RPO não encontrada: "${sourceFolder}". Verifique o SourcePath de [${baseKey}].`,
      );
    }

    // Pasta nova: ao lado do anchor (nunca aninhada em pasta de deploy).
    const anchor = rpoAnchorFolder(sourceFolder);
    const newFolder = join(anchor, newName);
    if (existsSync(newFolder)) {
      throw new BadRequestException(
        `A pasta de destino já existe: "${newFolder}". Remova-a ou escolha outro nome.`,
      );
    }

    // Clona só os arquivos efetivos (RpoCustom anda junto na reescrita).
    const copied = await this.rpo.copyEffectiveRpoFiles(
      sourceFolder,
      newFolder,
      rpoFiles,
    );

    // Duplica o bloco da seção base no texto original (preserva formato).
    // Ciclo do .ini dentro do lock (leitura → backup → escrita).
    const backupPath = await withIniLock(full, async () => {
      const original = await readFile(full);
      const backupDir = join(pacaConfig.dataDir, 'backups', 'ini');
      await mkdir(backupDir, { recursive: true });
      const stamp = new Date()
        .toISOString()
        .replace(/[:.]/g, '-')
        .slice(0, 19);
      const candidate = join(backupDir, `${basename(full)}-${stamp}.bak`);
      await writeFile(candidate, original);
      await recordIniBackupIndex(candidate, full);
      await pruneIniBackups();
      const text = decodeIniBuffer(original);
      const next = this.duplicateSection(text, baseKey, newName, newFolder);
      await writeIniAtomic({
        fullPath: full,
        content: next,
        originalBuffer: original,
        expectExact: true,
        logger: this.logger,
      });
      return candidate;
    });
    this.logger.log(
      `Ambiente [${newName}] criado em "${full}" a partir de [${baseKey}] (RPO "${newFolder}").`,
    );

    // Restart do serviço dono para a nova seção valer.
    const serviceName = file.getServiceName() ?? '';
    let restarted = false;
    let restartState: string | undefined;
    if (serviceName) {
      try {
        const result = await this.sc.restart(serviceName);
        restarted = result.found && result.state !== 'UNKNOWN';
        restartState = result.state;
      } catch (error) {
        this.logger.warn(
          `Restart do serviço "${serviceName}" após criar [${newName}] falhou: ${String(error)}`,
        );
        restartState = `falha: ${String(error)}`;
      }
    }

    this.audit.record({
      actor,
      action: 'Criação de ambiente',
      target: full,
      result: 'success',
      detail: {
        baseSection: baseKey,
        newName,
        newFolder,
        sourceFolder,
        copiedFiles: copied,
        serviceName,
        restarted,
        restartState,
        backupPath,
      },
    });

    return {
      ok: true,
      iniPath: full,
      baseSection: baseKey,
      newName,
      newFolder,
      serviceName,
      restarted,
      restartState,
      copiedFiles: copied,
      backupPath,
    };
  }

  /**
   * Duplica o bloco `[base]` criando `[name]` ao final do texto, reescrevendo
   * SourcePath para a pasta nova e RpoCustom para o mesmo diretório
   * (RpoCustom anda junto com o SourcePath).
   */
  private duplicateSection(
    content: string,
    base: string,
    name: string,
    newFolder: string,
  ): string {
    const eol = dominantEol(content);
    const lines = content.split(/\r?\n/);
    const headerRe = /^\s*\[(.+)\]\s*$/;
    let start = -1;
    for (let i = 0; i < lines.length; i++) {
      const header = headerRe.exec(lines[i]);
      if (header && header[1].trim().toLowerCase() === base.toLowerCase()) {
        start = i;
        break;
      }
    }
    if (start < 0) {
      throw new BadRequestException(
        `Seção [${base}] não localizada no texto do .ini.`,
      );
    }
    let end = lines.length;
    for (let i = start + 1; i < lines.length; i++) {
      if (headerRe.test(lines[i])) {
        end = i;
        break;
      }
    }
    const block = lines.slice(start + 1, end);
    // Nome do arquivo RpoCustom da base (anda junto para a pasta nova).
    let customFile = '';
    for (const line of block) {
      const m = /^\s*rpocustom\s*=\s*(.*)$/i.exec(line);
      if (m) {
        const f = basename(m[1].trim());
        if (f) customFile = f;
        break;
      }
    }
    const srcRe = /^(\s*sourcepath\s*=\s*)(.*)$/i;
    const rpoRe = /^(\s*rpocustom\s*=\s*)(.*)$/i;
    const rewritten = block.map((line) => {
      const src = srcRe.exec(line);
      if (src) return `${src[1]}${newFolder}`;
      const rpo = rpoRe.exec(line);
      if (rpo && customFile) return `${rpo[1]}${join(newFolder, customFile)}`;
      return line;
    });
    const tail = content.endsWith('\n') ? '' : eol;
    return `${content}${tail}${eol}[${name}]${eol}${rewritten.join(eol)}${eol}`;
  }

  private requireIniFile(rawPath: unknown): string {
    const trimmed = typeof rawPath === 'string' ? rawPath.trim() : '';
    if (!trimmed) {
      throw new BadRequestException('Informe o "iniPath" do arquivo .ini.');
    }
    if (!trimmed.toLowerCase().endsWith('.ini')) {
      throw new BadRequestException(
        `Apenas arquivos .ini: "${trimmed}".`,
      );
    }
    const full = resolve(trimmed);
    let isFile = false;
    try {
      isFile = statSync(full).isFile();
    } catch {
      isFile = false;
    }
    if (!isFile) {
      throw new BadRequestException(`Arquivo não encontrado: "${trimmed}".`);
    }
    return full;
  }
}
