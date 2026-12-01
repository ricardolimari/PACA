import { Injectable, Logger } from '@nestjs/common';
import {
  cp,
  readdir,
  rename,
  rm,
  stat,
  statfs,
} from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { AuditLogService } from '../persistence';
import { IniFile } from './ini-file';
import {
  RpoDeployService,
  parseProdIniEntry,
  rpoAnchorFolder,
} from './rpo-deploy.service';

/** Nome de ambiente de RPO (pasta): letras, números, "_", "-" e "."; sem espaços. */
export const RPO_COPY_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
/** Pasta de versão do histórico (`..._AAAA-MM-DD_HHMM` ou carimbo `AAAAMMDD-HHMM`): não é "ambiente". */
const VERSION_FOLDER_RE =
  /(?:_\d{4}-\d{2}-\d{2}_\d{4}|(?:^|[_-])\d{8}[-_]\d{4,6})$/;

export interface RpoLibraryItem {
  name: string;
  folder: string;
  files: Array<{ name: string; size: number; mtime: string }>;
  totalSize: number;
  latestMtime: string | null;
  /** Algum appserver configurado usa esta pasta como SourcePath. */
  inUse: boolean;
  /** Serviços (nomes que o operador reconhece) que usam a pasta. */
  services: string[];
}

export interface RpoLibrary {
  ok: boolean;
  error?: string;
  root?: string;
  freeBytes?: number | null;
  items: RpoLibraryItem[];
}

export interface RpoLibraryResult {
  ok: boolean;
  error?: string;
  folder?: string;
}

function norm(p: string): string {
  return p
    .replace(/\/+/g, '\\')
    .replace(/\\+$/, '')
    .toLowerCase();
}

/**
 * Gerenciar Ambientes (como no TCloud): cada "ambiente" é uma cópia do RPO — uma
 * pasta com os .rpo — ao lado da pasta do RPO atual. Clonar copia a pasta,
 * renomear troca o nome dela e excluir apaga a cópia. Nada aqui mexe em
 * `appserver.ini` e nada se aplica a pasta em uso por um appserver.
 */
@Injectable()
export class RpoLibraryService {
  private readonly logger = new Logger(RpoLibraryService.name);

  constructor(
    private readonly rpo: RpoDeployService,
    private readonly audit: AuditLogService,
  ) {}

  /** Pasta onde ficam as cópias: a pasta-mãe da âncora do RPO do Principal. */
  private async resolveRoot(
    environmentId: string,
  ): Promise<{ root: string } | { error: string }> {
    const cfg = this.rpo.getConfig(environmentId);
    if (!cfg || !cfg.prodInis.length) {
      return {
        error:
          'Este ambiente não tem appservers de produção configurados em Patchs / Fontes.',
      };
    }
    const summary = await this.rpo.getRpoSummary(environmentId);
    if (!summary) {
      return {
        error: 'Pasta do RPO atual não encontrada para este ambiente.',
      };
    }
    const anchor = rpoAnchorFolder(summary.folder, cfg.versionsBaseFolder);
    const root = dirname(anchor);
    if (!root || root === anchor) {
      return { error: `Não foi possível definir a pasta das cópias a partir de "${anchor}".` };
    }
    return { root };
  }

  /** Pastas de RPO em uso: SourcePath dos appservers de produção e do Principal. */
  private async inUseFolders(
    environmentId: string,
  ): Promise<Map<string, Set<string>>> {
    const out = new Map<string, Set<string>>();
    const cfg = this.rpo.getConfig(environmentId);
    const add = (folder: string, svc?: string): void => {
      const k = norm(folder);
      const set = out.get(k) ?? new Set<string>();
      if (svc) set.add(svc);
      out.set(k, set);
    };
    if (!cfg) return out;
    try {
      const disc = await this.rpo.discover(environmentId);
      for (const d of disc.distinct) {
        const names = d.inis.map((raw) => {
          const { ini } = parseProdIniEntry(raw);
          return cfg.iniServices?.[ini]?.trim() || basename(dirname(ini));
        });
        add(d.folder);
        for (const n of names) add(d.folder, n);
      }
    } catch (e) {
      this.logger.warn(`discover falhou: ${String(e)}`);
    }
    const summary = await this.rpo.getRpoSummary(environmentId).catch(() => null);
    if (summary) add(summary.folder);
    // O RPO do compila (SourcePath da seção de compilação) também é "em uso": apagá-lo derrubaria o compila.
    if (cfg.compilaIni) {
      try {
        const doc = (await IniFile.read(cfg.compilaIni)).document;
        const wanted = (cfg.compilaEnvironment ?? '').trim().toLowerCase();
        for (const [secName, sec] of Object.entries(doc)) {
          if (!sec || typeof sec !== 'object') continue;
          if (wanted && secName.toLowerCase() !== wanted) continue;
          const rec = sec as Record<string, unknown>;
          const key = Object.keys(rec).find((k) => k.toLowerCase() === 'sourcepath');
          const val = key ? rec[key] : undefined;
          if (typeof val === 'string' && val.trim()) add(val.trim(), 'Compila');
        }
      } catch (e) {
        this.logger.warn(`ini do compila ilegível: ${String(e)}`);
      }
    }
    return out;
  }

  private async freeBytes(folder: string): Promise<number | null> {
    try {
      const s = await statfs(folder);
      return Number(s.bavail) * Number(s.bsize);
    } catch {
      return null;
    }
  }

  async list(environmentId: string): Promise<RpoLibrary> {
    const r = await this.resolveRoot(environmentId);
    if ('error' in r) return { ok: false, error: r.error, items: [] };
    const used = await this.inUseFolders(environmentId);
    const items: RpoLibraryItem[] = [];
    let entries: import('node:fs').Dirent[] = [];
    try {
      entries = await readdir(r.root, { withFileTypes: true });
    } catch (e) {
      return {
        ok: false,
        error: `Não foi possível ler "${r.root}": ${e instanceof Error ? e.message : String(e)}`,
        items: [],
      };
    }
    for (const e of entries) {
      if (!e.isDirectory() || VERSION_FOLDER_RE.test(e.name)) continue;
      const folder = join(r.root, e.name);
      let names: string[] = [];
      try {
        names = (await readdir(folder)).filter((n) =>
          n.toLowerCase().endsWith('.rpo'),
        );
      } catch {
        continue;
      }
      if (!names.length) continue;
      const files: RpoLibraryItem['files'] = [];
      for (const n of names) {
        const st = await stat(join(folder, n));
        files.push({ name: n, size: st.size, mtime: st.mtime.toISOString() });
      }
      const svcs = used.get(norm(folder));
      items.push({
        name: e.name,
        folder,
        files,
        totalSize: files.reduce((s, f) => s + f.size, 0),
        latestMtime: files.reduce<string | null>(
          (m, f) => (!m || f.mtime > m ? f.mtime : m),
          null,
        ),
        inUse: used.has(norm(folder)),
        services: svcs ? [...svcs] : [],
      });
    }
    items.sort((a, b) =>
      a.name.localeCompare(b.name, 'pt-BR', { sensitivity: 'base' }),
    );
    return {
      ok: true,
      root: r.root,
      freeBytes: await this.freeBytes(r.root),
      items,
    };
  }

  private validName(name: unknown): string | null {
    if (typeof name !== 'string') return null;
    const n = name.trim();
    if (!RPO_COPY_NAME_RE.test(n) || VERSION_FOLDER_RE.test(n)) return null;
    return n;
  }

  private rec(
    actor: string,
    action: string,
    target: string,
    res: RpoLibraryResult,
    detail: Record<string, unknown>,
  ): void {
    this.audit.record({
      actor,
      action,
      target,
      result: res.ok ? 'success' : 'failure',
      detail: { ...detail, erro: res.error },
    });
  }

  async clone(
    environmentId: string,
    source: string,
    newName: string,
    actor = 'web-ui',
  ): Promise<RpoLibraryResult> {
    const name = this.validName(newName);
    if (!name) {
      return {
        ok: false,
        error:
          'Nome inválido: use letras, números, "_", "-" ou "." (sem espaços, até 64 caracteres) e que não pareça uma versão do histórico.',
      };
    }
    const lib = await this.list(environmentId);
    if (!lib.ok || !lib.root) return { ok: false, error: lib.error };
    const src = lib.items.find((i) => i.name === source);
    if (!src) {
      return { ok: false, error: `Ambiente de RPO "${source}" não encontrado.` };
    }
    if (
      lib.items.some((i) => i.name.toLowerCase() === name.toLowerCase()) ||
      existsSync(join(lib.root, name))
    ) {
      return { ok: false, error: `Já existe uma pasta "${name}" em ${lib.root}.` };
    }
    if (this.rpo.isAnyBusy()) {
      return {
        ok: false,
        error:
          'Já existe uma operação de RPO em andamento. Aguarde ela terminar antes de clonar.',
      };
    }
    const dest = join(lib.root, name);
    let res: RpoLibraryResult;
    try {
      const free = await this.freeBytes(lib.root);
      const need = src.totalSize;
      if (free !== null && free < need * 1.05) {
        throw new Error(
          `Espaço insuficiente: livre ${Math.round(free / 1048576)} MB, necessário ${Math.round((need * 1.05) / 1048576)} MB.`,
        );
      }
      await cp(src.folder, dest, { recursive: true, errorOnExist: true, force: false });
      // Confere o tamanho dos .rpo copiados.
      for (const f of src.files) {
        const got = (await stat(join(dest, f.name))).size;
        if (got !== f.size) {
          throw new Error(
            `a cópia de ${f.name} ficou com ${got} bytes (origem ${f.size}).`,
          );
        }
      }
      res = { ok: true, folder: dest };
    } catch (e) {
      // Não deixa cópia pela metade (a pasta destino não existia antes).
      await rm(dest, { recursive: true, force: true }).catch(() => undefined);
      res = { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
    this.rec(actor, 'Clonar ambiente de RPO', `${source} → ${name}`, res, {
      origem: src.folder,
      destino: dest,
      bytes: src.totalSize,
    });
    return res;
  }

  async rename(
    environmentId: string,
    name: string,
    newName: string,
    actor = 'web-ui',
  ): Promise<RpoLibraryResult> {
    const target = this.validName(newName);
    if (!target) {
      return {
        ok: false,
        error:
          'Nome inválido: use letras, números, "_", "-" ou "." (sem espaços, até 64 caracteres) e que não pareça uma versão do histórico.',
      };
    }
    const lib = await this.list(environmentId);
    if (!lib.ok || !lib.root) return { ok: false, error: lib.error };
    const item = lib.items.find((i) => i.name === name);
    if (!item) {
      return { ok: false, error: `Ambiente de RPO "${name}" não encontrado.` };
    }
    if (item.inUse) {
      return {
        ok: false,
        error: `"${name}" está em uso${item.services.length ? ` por ${item.services.join(', ')}` : ''}: o SourcePath de um appserver aponta para ela. Renomear quebraria o serviço.`,
      };
    }
    if (
      lib.items.some(
        (i) => i.name !== name && i.name.toLowerCase() === target.toLowerCase(),
      ) ||
      (existsSync(join(lib.root, target)) &&
        target.toLowerCase() !== name.toLowerCase())
    ) {
      return { ok: false, error: `Já existe uma pasta "${target}" em ${lib.root}.` };
    }
    if (this.rpo.isAnyBusy()) {
      return {
        ok: false,
        error: 'Já existe uma operação de RPO em andamento. Aguarde ela terminar.',
      };
    }
    const dest = join(lib.root, target);
    let res: RpoLibraryResult;
    try {
      await rename(item.folder, dest);
      res = { ok: true, folder: dest };
    } catch (e) {
      res = { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
    this.rec(actor, 'Renomear ambiente de RPO', `${name} → ${target}`, res, {
      origem: item.folder,
      destino: dest,
    });
    return res;
  }

  async remove(
    environmentId: string,
    name: string,
    actor = 'web-ui',
  ): Promise<RpoLibraryResult> {
    const lib = await this.list(environmentId);
    if (!lib.ok || !lib.root) return { ok: false, error: lib.error };
    const item = lib.items.find((i) => i.name === name);
    if (!item) {
      return { ok: false, error: `Ambiente de RPO "${name}" não encontrado.` };
    }
    if (item.inUse) {
      return {
        ok: false,
        error: `"${name}" está em uso${item.services.length ? ` por ${item.services.join(', ')}` : ''}: o SourcePath de um appserver aponta para ela. Aponte os appservers para outro RPO antes de excluir.`,
      };
    }
    if (this.rpo.isAnyBusy()) {
      return {
        ok: false,
        error: 'Já existe uma operação de RPO em andamento. Aguarde ela terminar.',
      };
    }
    let res: RpoLibraryResult;
    try {
      // Garante que a pasta ainda é filha direta da raiz (nunca apaga fora dela).
      if (norm(dirname(item.folder)) !== norm(lib.root)) {
        throw new Error('Pasta fora da raiz das cópias; exclusão recusada.');
      }
      await rm(item.folder, { recursive: true, force: false });
      res = { ok: true, folder: item.folder };
    } catch (e) {
      res = { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
    this.rec(actor, 'Excluir ambiente de RPO', name, res, {
      pasta: item.folder,
      bytes: item.totalSize,
    });
    return res;
  }
}
