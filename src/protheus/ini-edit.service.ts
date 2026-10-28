import {
  BadRequestException,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import * as ini from 'ini';
import { AuditLogService, SettingsRepository } from '../persistence';
import { pacaConfig } from '../config/paca.config';
import {
  backupGroupKey,
  decodeIniBuffer,
  iniBackupsDir,
  pruneIniBackups,
  readIniBackupIndex,
  recordIniBackupIndex,
  withIniLock,
  writeIniAtomic,
  writeIniSidecarBackup,
} from './ini-io';
import { ProtheusDiscoveryService } from './discovery.service';
import { IniFile } from './ini-file';
import { surgicalSetKeys, type IniKeyOp } from './utils.service';

export interface IniGuidedSection {
  /** Nome da seção (ex.: "General", "LOGLOJA", ou o nome do ambiente). */
  section: string;
  ops: IniKeyOp[];
  /** true = cria a seção no fim do arquivo se ela não existir ainda. */
  createSection?: boolean;
}

/** Valores válidos para a chave `theme` (sempre gravados em minúsculas). */
export const INI_THEME_VALUES = ['standard', 'sunset', 'dark'] as const;

export interface IniThemeEntry {
  ini: string;
  section: string;
  theme: string | null;
  serviceName: string | null;
}

export { decodeIniBuffer };

export interface IniWriteItem {
  path?: string;
  content?: string;
}

export interface IniDiffRow {
  line: number;
  type: 'same' | 'add' | 'del';
  a?: string;
  b?: string;
}

/** Teto de células da matriz LCS antes de cair no diff simplificado. */
const LCS_CELL_LIMIT = 4_000_000;

/**
 * Backend do futuro editor de `.ini` (sem frontend nesta fase).
 *
 * - Leitura converte CP1252 → UTF-8 (INIs do Protheus são CP1252);
 *   escrita volta para CP1252, via tmp + rename.
 * - Toda escrita faz backup versionado do original antes de gravar.
 * - Validação básica: rejeita vazio e texto que não seja um `.ini`
 *   parseável (mesmo parser do `IniFile`).
 */
export interface IniBackupEntry {
  backupPath: string;
  file: string;
  size: number;
  mtime: string;
  originalPath: string | null;
}

function collectStrings(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectStrings(item, out);
    }
    return;
  }
  if (value && typeof value === 'object') {
    for (const item of Object.values(value as Record<string, unknown>)) {
      collectStrings(item, out);
    }
  }
}

@Injectable()
export class IniEditService {
  private readonly logger = new Logger(IniEditService.name);

  constructor(
    private readonly audit: AuditLogService,
    @Optional() private readonly discovery?: ProtheusDiscoveryService,
    @Optional() private readonly settings?: SettingsRepository,
  ) {}

  /** Lê o `.ini` e devolve o conteúdo como texto UTF-8 para edição. */
  async readContent(
    rawPath: string,
  ): Promise<{ path: string; content: string }> {
    const full = this.requireIniFile(rawPath);
    const buffer = await readFile(full);
    return { path: full, content: decodeIniBuffer(buffer) };
  }

  /** Grava um `.ini` com backup versionado do original. */
  async writeContent(
    rawPath: string,
    content: string,
    actor = 'web-ui',
  ): Promise<{
    ok: true;
    path: string;
    backupPath: string;
    sidecarBackupPath: string | null;
  }> {
    const normalized = this.validateContent(content);
    const full = this.requireIniFile(rawPath);
    // Ciclo completo dentro do lock (leitura → backup → escrita).
    return withIniLock(full, async () => {
      const original = await readFile(full);
      const { backupPath, sidecarBackupPath } = await this.backupIni(
        full,
        original,
        0,
      );
      await writeIniAtomic({
        fullPath: full,
        content: normalized,
        originalBuffer: original,
        expectExact: true,
        logger: this.logger,
      });
      this.logger.log(`INI editado: "${full}" (backup em "${backupPath}").`);
      this.audit.record({
        actor,
        action: 'Edição de .ini',
        target: full,
        result: 'success',
        detail: { backupPath, sidecarBackupPath },
      });
      return { ok: true as const, path: full, backupPath, sidecarBackupPath };
    });
  }

  /**
   * Grava vários `.ini` de forma todos-ou-nada: valida todos os itens
   * antes de gravar qualquer um; cada arquivo ganha seu próprio backup.
   */
  async writeBatch(
    files: IniWriteItem[],
    actor = 'web-ui',
  ): Promise<{ ok: true; count: number; paths: string[]; backups: string[] }> {
    if (!Array.isArray(files) || files.length === 0) {
      throw new BadRequestException('Informe "files" com ao menos um item.');
    }
    // Fase 1 — validação completa, sem tocar em disco para escrita.
    const planned = files.map((item, index) => {
      if (!item || typeof item !== 'object') {
        throw new BadRequestException(`Item ${index + 1} inválido.`);
      }
      const normalized = this.validateContent(item.content);
      const full = this.requireIniFile(item.path);
      return { full, normalized };
    });
    // Fase 2 — gravação (backup + escrita por arquivo, cada ciclo no lock).
    const paths: string[] = [];
    const backups: string[] = [];
    for (const item of planned) {
      const result = await withIniLock(item.full, async () => {
        const original = await readFile(item.full);
        const { backupPath } = await this.backupIni(
          item.full,
          original,
          backups.length,
        );
        await writeIniAtomic({
          fullPath: item.full,
          content: item.normalized,
          originalBuffer: original,
          expectExact: true,
          logger: this.logger,
        });
        return backupPath;
      });
      backups.push(result);
      paths.push(item.full);
    }
    this.logger.log(`INI em lote: ${paths.length} arquivo(s) gravado(s).`);
    this.audit.record({
      actor,
      action: 'Edição em lote .ini',
      target: paths.join(', '),
      result: 'success',
      detail: { count: paths.length, paths, backups },
    });
    return { ok: true, count: paths.length, paths, backups };
  }

  /**
   * Lê seções específicas de um `.ini` via `IniFile` (parse CP1252 +
   * case-insensitive de seção/chave já embutido) — usado pelos "Ajustes
   * guiados" dentro de Arquivos .ini, que nunca fazem parsing de `.ini` no
   * frontend (isso já causou bugs reais de regex quebrada).
   */
  async readSections(
    rawPath: string,
    sectionNames: string[],
  ): Promise<{
    ok: true;
    path: string;
    sections: Record<string, Record<string, string>>;
  }> {
    const full = this.requireIniFile(rawPath);
    const file = await IniFile.read(full);
    const sections: Record<string, Record<string, string>> = {};
    for (const name of sectionNames) {
      const trimmed = (name || '').trim();
      if (!trimmed) continue;
      const sec = file.section(trimmed);
      const out: Record<string, string> = {};
      for (const key of Object.keys(sec)) {
        const value = (sec as Record<string, unknown>)[key];
        if (typeof value === 'string') out[key] = value;
      }
      sections[trimmed] = out;
    }
    return { ok: true, path: full, sections };
  }

  /**
   * Grava chaves de uma ou mais seções de um `.ini` de forma cirúrgica
   * (`surgicalSetKeys`), todas dentro do MESMO lock + backup + escrita
   * atômica (uma seção não fica gravada enquanto outra falha). Usado pelos
   * "Ajustes guiados" (chaves validadas pela TOTVS/TCloud) dentro de
   * Arquivos .ini.
   */
  async writeGuidedKeys(
    rawPath: string,
    sections: IniGuidedSection[],
    actor = 'web-ui',
  ): Promise<{
    ok: true;
    path: string;
    changed: boolean;
    backupPath: string | null;
    sidecarBackupPath: string | null;
  }> {
    if (!Array.isArray(sections) || sections.length === 0) {
      throw new BadRequestException(
        'Informe "sections" com ao menos uma seção.',
      );
    }
    const full = this.requireIniFile(rawPath);
    return withIniLock(full, async () => {
      const originalBuffer = await readFile(full);
      let content = decodeIniBuffer(originalBuffer);
      let changed = false;
      const expected: Array<{ section: string; key: string; value: string }> =
        [];
      const touchedSections: string[] = [];
      for (const entry of sections) {
        const sectionName = (entry.section || '').trim();
        const ops = Array.isArray(entry.ops) ? entry.ops : [];
        if (!sectionName || ops.length === 0) continue;
        const result = surgicalSetKeys(
          content,
          sectionName,
          ops,
          entry.createSection === true,
        );
        if (!result.sectionFound) {
          throw new BadRequestException(
            `Seção [${sectionName}] não encontrada em "${full}".`,
          );
        }
        if (result.changed) {
          changed = true;
          content = result.content;
          expected.push(...result.expected);
          touchedSections.push(sectionName);
        }
      }
      if (!changed) {
        return {
          ok: true as const,
          path: full,
          changed: false,
          backupPath: null,
          sidecarBackupPath: null,
        };
      }
      const { backupPath, sidecarBackupPath } = await this.backupIni(
        full,
        originalBuffer,
        0,
      );
      await writeIniAtomic({
        fullPath: full,
        content,
        originalBuffer,
        expectKeys: expected.length > 0 ? expected : undefined,
        logger: this.logger,
      });
      this.logger.log(
        `Ajustes guiados gravados em "${full}" (seções: ${touchedSections.join(', ')}; backup em "${backupPath}").`,
      );
      this.audit.record({
        actor,
        action: 'Ajustes guiados de .ini',
        target: full,
        result: 'success',
        detail: { sections: touchedSections, backupPath, sidecarBackupPath },
      });
      return {
        ok: true as const,
        path: full,
        changed: true,
        backupPath,
        sidecarBackupPath,
      };
    });
  }

  /**
   * Lista a chave `theme` de todas as seções-ambiente (as que têm
   * `SourcePath`) de todos os `.ini` descobertos. Só leitura.
   */
  async listThemes(): Promise<{ ok: true; items: IniThemeEntry[] }> {
    const binPath = (this.settings?.get('lastBinPath') ?? '').trim();
    if (!binPath) {
      throw new BadRequestException(
        'Nenhuma pasta bin configurada — escaneie os ambientes em Serviços primeiro.',
      );
    }
    if (!this.discovery) {
      throw new BadRequestException('Descoberta de ambientes indisponível.');
    }
    const inis = await this.discovery.listIniFiles(binPath);
    const items: IniThemeEntry[] = [];
    for (const iniPath of inis) {
      let doc: IniFile;
      try {
        doc = await IniFile.read(iniPath);
      } catch {
        continue;
      }
      const serviceName = doc.getServiceName() ?? null;
      for (const secName of Object.keys(doc.document)) {
        const sec = doc.section(secName);
        if (!sec || typeof sec !== 'object') continue;
        const isEnv = Object.keys(sec).some(
          (k) => k.toLowerCase() === 'sourcepath',
        );
        if (!isEnv) continue;
        const raw = doc.get(secName, 'theme');
        const theme = raw && raw.trim() ? raw.trim() : null;
        items.push({ ini: iniPath, section: secName, theme, serviceName });
      }
    }
    items.sort(
      (a, b) =>
        a.ini.localeCompare(b.ini) || a.section.localeCompare(b.section),
    );
    return { ok: true, items };
  }

  /**
   * Define a chave `theme` de uma seção-ambiente (backup + auditoria via
   * `writeGuidedKeys`, escrita CP1252). Valor validado contra a lista fixa.
   */
  async setTheme(
    ini: string,
    section: string,
    theme: string,
    actor = 'web-ui',
  ) {
    const value = String(theme ?? '')
      .trim()
      .toLowerCase();
    if (!(INI_THEME_VALUES as readonly string[]).includes(value)) {
      throw new BadRequestException(
        `Tema inválido — use um de: ${INI_THEME_VALUES.join(', ')}.`,
      );
    }
    const sec = String(section ?? '').trim();
    if (!sec) {
      throw new BadRequestException('Informe "section" (seção do ambiente).');
    }
    const res = await this.writeGuidedKeys(
      String(ini ?? ''),
      [{ section: sec, ops: [{ key: 'theme', value }] }],
      actor,
    );
    return { ...res, theme: value };
  }

  /**
   * Lista os backups versionados de `.ini` (mais recentes primeiro).
   * Nunca vaza conteúdo — só metadados + `originalPath` do índice
   * (null quando desconhecido).
   */
  async listBackups(): Promise<{
    ok: true;
    count: number;
    backups: IniBackupEntry[];
  }> {
    const dir = iniBackupsDir();
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch {
      return { ok: true as const, count: 0, backups: [] };
    }
    const index = readIniBackupIndex();
    const listed: Array<IniBackupEntry & { mtimeMs: number }> = [];
    for (const entry of entries) {
      if (!entry.toLowerCase().endsWith('.bak')) {
        continue;
      }
      const backupPath = join(dir, entry);
      try {
        const info = await stat(backupPath);
        if (!info.isFile()) {
          continue;
        }
        listed.push({
          backupPath,
          file: entry,
          size: info.size,
          mtime: info.mtime.toISOString(),
          mtimeMs: info.mtimeMs,
          originalPath: index[backupPath] ?? null,
        });
      } catch {
        continue;
      }
    }
    listed.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return {
      ok: true as const,
      count: listed.length,
      backups: listed.map(({ mtimeMs: _dropped, ...item }) => item),
    };
  }

  /**
   * Restaura um backup `.bak` sobre o `.ini` alvo, a quente (sem parar
   * nem iniciar nenhum serviço — mesma semântica do editor). Cria antes
   * um backup do estado atual, grava com escrita atômica verificada e
   * audita o resultado.
   */
  async restoreBackup(
    rawBackupPath: string,
    rawTargetPath?: string,
    actor = 'web-ui',
  ): Promise<{
    ok: true;
    path: string;
    restoredFrom: string;
    novoBackupPath: string;
  }> {
    const backupPath = this.requireBackupFile(rawBackupPath);
    const explicitTarget = (rawTargetPath ?? '').trim();
    const target = explicitTarget
      ? this.requireIniFile(explicitTarget)
      : await this.resolveRestoreTarget(backupPath);
    const backupBytes = await readFile(backupPath);
    // O backup precisa continuar sendo um .ini válido (mesma regra do editor).
    const normalized = this.validateContent(decodeIniBuffer(backupBytes));
    // Ciclo completo dentro do lock do alvo (backup do atual + escrita).
    try {
      const novoBackupPath = await withIniLock(target, async () => {
        let current: Buffer;
        try {
          current = await readFile(target);
        } catch {
          throw new BadRequestException(
            `Arquivo alvo não encontrado: "${target}". Informe "targetPath" com um .ini existente.`,
          );
        }
        const created = await this.backupIni(target, current, 0);
        await writeIniAtomic({
          fullPath: target,
          content: normalized,
          originalBuffer: current,
          expectExact: true,
          logger: this.logger,
        });
        return created.backupPath;
      });
      this.logger.log(
        `Backup de .ini restaurado: "${backupPath}" -> "${target}" (backup do estado anterior em "${novoBackupPath}").`,
      );
      this.audit.record({
        actor,
        action: 'Restauração de backup de .ini',
        target,
        result: 'success',
        detail: { backupPath, targetPath: target, novoBackupPath },
      });
      return {
        ok: true as const,
        path: target,
        restoredFrom: backupPath,
        novoBackupPath,
      };
    } catch (error) {
      if (!(error instanceof BadRequestException)) {
        this.logger.error(
          `Falha ao restaurar backup de .ini "${backupPath}" sobre "${target}": ${String(error)}`,
        );
      }
      this.audit.record({
        actor,
        action: 'Restauração de backup de .ini',
        target,
        result: 'failure',
        detail: {
          backupPath,
          targetPath: target,
          error: error instanceof Error ? error.message : String(error),
        },
      });
      throw error;
    }
  }

  /**
   * Diff linha-a-linha para a UI. Cada lado (`a`/`b`) pode ser o caminho
   * de um arquivo existente (lido do disco com conversão CP1252) ou o
   * próprio texto a comparar.
   */
  async diffInputs(a: string, b: string): Promise<IniDiffRow[]> {
    const aLines = await this.resolveDiffLines(a ?? '');
    const bLines = await this.resolveDiffLines(b ?? '');
    return diffLineLists(aLines, bLines);
  }

  /** Garante que o backup existe dentro da pasta gerenciada (anti traversal). */
  private requireBackupFile(rawPath: unknown): string {
    const trimmed = typeof rawPath === 'string' ? rawPath.trim() : '';
    if (!trimmed) {
      throw new BadRequestException(
        'Informe o "backupPath" do backup a restaurar.',
      );
    }
    const dir = iniBackupsDir();
    const full = resolve(trimmed);
    const rel = relative(dir, full);
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new BadRequestException(
        `Backup fora da pasta gerenciada: "${trimmed}". Escolha um backup listado em GET /api/ini/backups.`,
      );
    }
    if (!full.toLowerCase().endsWith('.bak')) {
      throw new BadRequestException(
        `Apenas arquivos de backup (.bak) podem ser restaurados: "${trimmed}".`,
      );
    }
    let isFile = false;
    try {
      isFile = statSync(full).isFile();
    } catch {
      isFile = false;
    }
    if (!isFile) {
      throw new BadRequestException(`Backup não encontrado: "${trimmed}".`);
    }
    return full;
  }

  /**
   * Resolve o `.ini` alvo: índice de backups, senão basename único entre
   * os `.ini` conhecidos (configurações + pastas descobertas).
   */
  private async resolveRestoreTarget(backupPath: string): Promise<string> {
    const index = readIniBackupIndex();
    const indexed = (index[backupPath] ?? '').trim();
    if (indexed && indexed.toLowerCase().endsWith('.ini')) {
      try {
        if (statSync(indexed).isFile()) {
          return indexed;
        }
      } catch {
        /* índice desatualizado: tenta pelo basename */
      }
    }
    const wanted = backupGroupKey(basename(backupPath)).toLowerCase();
    const known = await this.listKnownInis();
    const matches = known.filter(
      (candidate) => basename(candidate).toLowerCase() === wanted,
    );
    if (matches.length === 1) {
      return matches[0];
    }
    if (matches.length > 1) {
      throw new BadRequestException(
        `Destino ambíguo: ${matches.length} arquivos chamados "${backupGroupKey(basename(backupPath))}" são conhecidos (${matches.join(', ')}). Informe "targetPath" com o .ini desejado.`,
      );
    }
    throw new BadRequestException(
      `Não foi possível determinar o .ini de destino do backup "${basename(backupPath)}". Informe "targetPath" com o caminho do .ini a restaurar.`,
    );
  }

  /** `.ini` conhecidos: configurações salvas + pastas descobertas. */
  async listKnownInis(): Promise<string[]> {
    const found = new Map<string, string>();
    const pushIni = (raw: string): void => {
      const trimmed = raw.trim();
      if (!trimmed) {
        return;
      }
      // Entradas de produção podem ter sufixo ::AMBIENTE.
      const base = trimmed.split('::')[0].trim();
      if (!base.toLowerCase().endsWith('.ini')) {
        return;
      }
      const full = resolve(base);
      try {
        if (!statSync(full).isFile()) {
          return;
        }
      } catch {
        return;
      }
      const key = full.toLowerCase();
      if (!found.has(key)) {
        found.set(key, full);
      }
    };
    if (this.settings) {
      let all: Record<string, string> = {};
      try {
        all = this.settings.all();
      } catch {
        all = {};
      }
      for (const [key, value] of Object.entries(all)) {
        if (typeof value !== 'string' || !value.trim()) {
          continue;
        }
        if (
          key === 'lastBinPath' ||
          key === 'lastLicensePath' ||
          key === 'lastDbaPath' ||
          key === 'lastTssPath'
        ) {
          if (this.discovery) {
            try {
              if (statSync(value.trim()).isDirectory()) {
                const files = await this.discovery.listIniFiles(value.trim());
                for (const file of files) {
                  pushIni(file);
                }
              }
            } catch {
              /* best-effort */
            }
          }
          continue;
        }
        if (key === 'lastDbaPaths' || key === 'lastTssPaths') {
          // Array JSON de pastas de DBAccess/TSS: lista os .ini de cada
          // pasta; pushIni deduplica contra o legado único.
          if (this.discovery) {
            try {
              const parsed: unknown = JSON.parse(value);
              const dirs = Array.isArray(parsed) ? parsed.map(String) : [];
              for (const dir of dirs) {
                const trimmed = dir.trim();
                if (!trimmed) continue;
                try {
                  if (statSync(trimmed).isDirectory()) {
                    const files = await this.discovery.listIniFiles(trimmed);
                    for (const file of files) {
                      pushIni(file);
                    }
                  }
                } catch {
                  /* pasta individual ilegível — segue */
                }
              }
            } catch {
              /* JSON inválido — best-effort */
            }
          }
          continue;
        }
        pushIni(value);
        const nested = value.trim();
        if (nested.startsWith('{')) {
          try {
            const strings: string[] = [];
            collectStrings(JSON.parse(nested), strings);
            for (const item of strings) {
              pushIni(item);
            }
          } catch {
            /* valor não-JSON: ignora */
          }
        }
      }
    }
    // Originais registrados no índice também contam como conhecidos.
    for (const original of Object.values(readIniBackupIndex())) {
      pushIni(original);
    }
    return [...found.values()].sort();
  }

  /** Garante que o caminho aponta para um `.ini` existente. */
  private requireIniFile(rawPath: unknown): string {
    const trimmed = typeof rawPath === 'string' ? rawPath.trim() : '';
    if (!trimmed) {
      throw new BadRequestException('Informe "path" do arquivo .ini.');
    }
    if (!trimmed.toLowerCase().endsWith('.ini')) {
      throw new BadRequestException(
        `Apenas arquivos .ini podem ser editados: "${trimmed}".`,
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

  /** Validação básica: rejeita vazio e texto que não seja um `.ini`. */
  private validateContent(content: unknown): string {
    if (typeof content !== 'string' || !content.trim()) {
      throw new BadRequestException(
        'Conteúdo vazio — nada foi gravado (o original foi preservado).',
      );
    }
    let parsed: unknown;
    try {
      parsed = ini.parse(content);
    } catch {
      throw new BadRequestException(
        'Conteúdo rejeitado: o arquivo deixaria de ser um .ini válido.',
      );
    }
    const hasSection =
      parsed !== null &&
      typeof parsed === 'object' &&
      Object.values(parsed as Record<string, unknown>).some(
        (v) => v !== null && typeof v === 'object',
      );
    if (!hasSection) {
      throw new BadRequestException(
        'Conteúdo rejeitado: nenhum cabeçalho de seção [nome] encontrado.',
      );
    }
    return content;
  }

  private async backupIni(
    fullPath: string,
    original: Buffer,
    index: number,
  ): Promise<{ backupPath: string; sidecarBackupPath: string | null }> {
    const backupDir = join(pacaConfig.dataDir, 'backups', 'ini');
    await mkdir(backupDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const base = `${basename(fullPath)}-${stamp}.bak`;
    let candidate = join(backupDir, index > 0 ? `${index}-${base}` : base);
    let suffix = 1;
    while (existsSync(candidate)) {
      candidate = join(backupDir, `${index}-${suffix}-${base}`);
      suffix += 1;
    }
    await writeFile(candidate, original);
    await recordIniBackupIndex(candidate, fullPath);
    await pruneIniBackups();
    const sidecarBackupPath = await writeIniSidecarBackup(
      fullPath,
      original,
      this.logger,
    );
    return { backupPath: candidate, sidecarBackupPath };
  }

  private async writeAtomic(fullPath: string, content: string): Promise<void> {
    const original = await readFile(fullPath);
    await writeIniAtomic({
      fullPath,
      content,
      originalBuffer: original,
      expectExact: true,
      logger: this.logger,
    });
  }

  private async resolveDiffLines(value: string): Promise<string[]> {
    const text = typeof value === 'string' ? value : String(value ?? '');
    const trimmed = text.trim();
    if (
      trimmed.length > 0 &&
      trimmed.length < 1024 &&
      !trimmed.includes('\n') &&
      existsSync(trimmed)
    ) {
      try {
        if (statSync(trimmed).isFile()) {
          const buffer = await readFile(trimmed);
          return decodeIniBuffer(buffer).split(/\r?\n/);
        }
      } catch {
        /* cai para tratamento como texto */
      }
    }
    return text.split(/\r?\n/);
  }
}

/**
 * Diff simples por LCS (maior subsequência comum) sobre hash de linha
 * (comparação direta de strings). Para entradas muito grandes cai num
 * diff simplificado por prefixo/sufixo comum, sem dependência nova.
 */
export function diffLineLists(a: string[], b: string[]): IniDiffRow[] {
  const n = a.length;
  const m = b.length;
  if (n * m > LCS_CELL_LIMIT) {
    return simpleDiff(a, b);
  }
  const cols = m + 1;
  const table = new Uint32Array((n + 1) * cols);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      const idx = i * cols + j;
      if (a[i] === b[j]) {
        table[idx] = table[(i + 1) * cols + (j + 1)] + 1;
      } else {
        const del = table[(i + 1) * cols + j];
        const add = table[i * cols + (j + 1)];
        table[idx] = del >= add ? del : add;
      }
    }
  }
  const rows: IniDiffRow[] = [];
  let i = 0;
  let j = 0;
  let line = 1;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      rows.push({ line: line++, type: 'same', a: a[i], b: b[j] });
      i++;
      j++;
    } else if (table[(i + 1) * cols + j] >= table[i * cols + (j + 1)]) {
      rows.push({ line: line++, type: 'del', a: a[i] });
      i++;
    } else {
      rows.push({ line: line++, type: 'add', b: b[j] });
      j++;
    }
  }
  while (i < n) {
    rows.push({ line: line++, type: 'del', a: a[i] });
    i++;
  }
  while (j < m) {
    rows.push({ line: line++, type: 'add', b: b[j] });
    j++;
  }
  return rows;
}

function simpleDiff(a: string[], b: string[]): IniDiffRow[] {
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }
  const rows: IniDiffRow[] = [];
  let line = 1;
  for (let k = 0; k < prefix; k++) {
    rows.push({ line: line++, type: 'same', a: a[k], b: b[k] });
  }
  for (let k = prefix; k < a.length - suffix; k++) {
    rows.push({ line: line++, type: 'del', a: a[k] });
  }
  for (let k = prefix; k < b.length - suffix; k++) {
    rows.push({ line: line++, type: 'add', b: b[k] });
  }
  for (let k = 0; k < suffix; k++) {
    const ai = a.length - suffix + k;
    const bi = b.length - suffix + k;
    rows.push({ line: line++, type: 'same', a: a[ai], b: b[bi] });
  }
  return rows;
}
