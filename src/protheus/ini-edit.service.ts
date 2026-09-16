import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import * as iconv from 'iconv-lite';
import * as ini from 'ini';
import { AuditLogService } from '../persistence';
import { pacaConfig } from '../config/paca.config';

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
@Injectable()
export class IniEditService {
  private readonly logger = new Logger(IniEditService.name);

  constructor(private readonly audit: AuditLogService) {}

  /** Lê o `.ini` e devolve o conteúdo como texto UTF-8 para edição. */
  async readContent(rawPath: string): Promise<{ path: string; content: string }> {
    const full = this.requireIniFile(rawPath);
    const buffer = await readFile(full);
    return { path: full, content: decodeIniBuffer(buffer) };
  }

  /** Grava um `.ini` com backup versionado do original. */
  async writeContent(
    rawPath: string,
    content: string,
    actor = 'web-ui',
  ): Promise<{ ok: true; path: string; backupPath: string }> {
    const normalized = this.validateContent(content);
    const full = this.requireIniFile(rawPath);
    const original = await readFile(full);
    const backupPath = await this.backupIni(full, original, 0);
    await this.writeAtomic(full, normalized);
    this.logger.log(`INI editado: "${full}" (backup em "${backupPath}").`);
    this.audit.record({
      actor,
      action: 'Edição de .ini',
      target: full,
      result: 'success',
      detail: { backupPath },
    });
    return { ok: true, path: full, backupPath };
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
    // Fase 2 — gravação (backups primeiro, um por arquivo).
    const paths: string[] = [];
    const backups: string[] = [];
    for (let i = 0; i < planned.length; i++) {
      const original = await readFile(planned[i].full);
      backups.push(await this.backupIni(planned[i].full, original, i));
    }
    for (const item of planned) {
      await this.writeAtomic(item.full, item.normalized);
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
   * Diff linha-a-linha para a UI. Cada lado (`a`/`b`) pode ser o caminho
   * de um arquivo existente (lido do disco com conversão CP1252) ou o
   * próprio texto a comparar.
   */
  async diffInputs(a: string, b: string): Promise<IniDiffRow[]> {
    const aLines = await this.resolveDiffLines(a ?? '');
    const bLines = await this.resolveDiffLines(b ?? '');
    return diffLineLists(aLines, bLines);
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
  ): Promise<string> {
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
    return candidate;
  }

  private async writeAtomic(fullPath: string, content: string): Promise<void> {
    const tmp = `${fullPath}.paca-tmp`;
    await writeFile(tmp, iconv.encode(content, 'cp1252'));
    await rename(tmp, fullPath);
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

/** Decodifica o buffer do `.ini` (CP1252, com tolerância a BOM UTF-8). */
export function decodeIniBuffer(buffer: Buffer): string {
  if (
    buffer.length >= 3 &&
    buffer[0] === 0xef &&
    buffer[1] === 0xbb &&
    buffer[2] === 0xbf
  ) {
    return buffer.subarray(3).toString('utf8');
  }
  let text = iconv.decode(buffer, 'cp1252');
  if (text.startsWith('ï»¿')) {
    text = text.slice(3);
  }
  if (text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1);
  }
  return text;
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
