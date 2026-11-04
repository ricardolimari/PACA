import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';

/**
 * Interpretação da saída do TDS-CLI (advpls) em falhas de compilação.
 *
 * O advpls termina com mensagens genéricas ("has no valid content after
 * precompiled", "Can not compile files without valid content") e a causa real
 * vem numa linha `[SERVER MESSAGE] ARQUIVO(linha) Error CÓDIGO texto`. É essa
 * linha que o operador precisa ver, em linguagem dele.
 */

const SERVER_ERROR_RE =
  /^\s*\[SERVER MESSAGE\]\s*(\S+?)\((\d+)\)\s+Error\s+(\w+)\s+(.*?)\s*$/i;

const MAX_REASONS = 3;

/**
 * Motivo legível da falha, ou `undefined` quando a saída não traz nenhuma
 * mensagem de erro do servidor. Include ausente (C2090) ganha texto próprio
 * com a pasta de Includes configurada; os demais erros saem como vieram.
 */
export function explainCompileFailure(
  output: string,
  includesDir?: string,
): string | undefined {
  const reasons: string[] = [];
  const seen = new Set<string>();
  for (const line of String(output ?? '').split(/\r?\n/)) {
    const m = SERVER_ERROR_RE.exec(line);
    if (!m) continue;
    const [, file, lineNo, code, text] = m;
    // O servidor rotula a mensagem de include ausente com um nome de arquivo fixo
    // (sempre "APPRE41.PRW", qualquer que seja o fonte) — por isso só a linha é citada.
    const notFound = /^File not found\s+(\S+)/i.exec(text);
    let reason: string;
    if (code.toUpperCase() === 'C2090' && notFound) {
      const dir = includesDir?.trim();
      reason =
        `include "${notFound[1]}" não encontrado (linha ${lineNo}) — ` +
        (dir
          ? `coloque o arquivo na pasta de Includes (${dir})`
          : 'configure a pasta de Includes e coloque o arquivo nela');
    } else {
      reason = `${file}(${lineNo}) erro ${code}: ${text}`;
    }
    if (seen.has(reason)) continue;
    seen.add(reason);
    reasons.push(reason);
    if (reasons.length >= MAX_REASONS) break;
  }
  if (reasons.length > 0) return reasons.join(' | ');
  return explainCliError(output, includesDir);
}

/** Pasta de Includes vazia: o TDS-CLI recusa compilar fonte sem ela. */
export const INCLUDES_NOT_CONFIGURED_MSG =
  'a pasta de Includes não está configurada — o compilador (TDS-CLI) exige essa pasta para compilar fontes (.prw/.tlpp). ' +
  'Configure-a em Configurações › Definição de Pastas do Ambiente › Includes e aplique de novo';

const CLI_ERROR_RE = /^\s*\[ERROR\]\s*(.+?)\s*$/i;

/**
 * Sem `[SERVER MESSAGE]`, a causa costuma estar numa linha `[ERROR] …` do
 * próprio TDS-CLI (parâmetro faltando, autenticação, arquivo). Sem isso o
 * operador via só "exit code -1".
 */
function explainCliError(
  output: string,
  includesDir?: string,
): string | undefined {
  const reasons: string[] = [];
  const seen = new Set<string>();
  for (const line of String(output ?? '').split(/\r?\n/)) {
    const m = CLI_ERROR_RE.exec(line);
    if (!m) continue;
    let reason = m[1];
    if (/parameter\s+includes\s+required/i.test(reason)) {
      reason = includesDir?.trim()
        ? `o compilador não recebeu a pasta de Includes (${includesDir.trim()}) — confira se ela existe no servidor`
        : INCLUDES_NOT_CONFIGURED_MSG;
    } else {
      reason = `erro do TDS-CLI: ${reason}`;
    }
    if (seen.has(reason)) continue;
    seen.add(reason);
    reasons.push(reason);
    if (reasons.length >= MAX_REASONS) break;
  }
  return reasons.length > 0 ? reasons.join(' | ') : undefined;
}

/** Prefixo para a mensagem de falha: `"<motivo> — "` ou vazio. */
export function failureReasonPrefix(
  output: string,
  includesDir?: string,
): string {
  const reason = explainCompileFailure(output, includesDir);
  return reason ? `${reason} — ` : '';
}

export interface MissingInclude {
  /** Nome do include que o compilador não achou (ex.: `ATFR072C.ch`). */
  file: string;
  /** Fonte que o referencia (achado pela linha do erro); vazio quando não dá para saber. */
  from: string;
  line: number;
  /**
   * O arquivo EXISTE na pasta de Includes, mas está só na nuvem (OneDrive "somente online"):
   * o serviço do PACA (LocalSystem) não consegue abri-lo e o compilador diz "File not found".
   */
  cloudOnly?: boolean;
}

/** Includes que o compilador não encontrou (erro C2090), sem repetição. */
export function extractMissingIncludes(output: string): MissingInclude[] {
  const found: MissingInclude[] = [];
  const seen = new Set<string>();
  for (const line of String(output ?? '').split(/\r?\n/)) {
    const m = SERVER_ERROR_RE.exec(line);
    if (!m || m[3].toUpperCase() !== 'C2090') continue;
    const nf = /^File not found\s+(\S+)/i.exec(m[4]);
    if (!nf) continue;
    const key = nf[1].toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    found.push({ file: nf[1], from: m[1], line: Number(m[2]) });
  }
  return found;
}

/**
 * Campos estruturados para o resultado do deploy quando a falha é include
 * ausente: o painel mostra o arquivo e a pasta do servidor onde colocá-lo.
 * Vazio (`{}`) para qualquer outra falha.
 */
export function failureDetails(
  output: string,
  includesDir?: string,
  sources: string[] = [],
): { missingIncludes?: MissingInclude[]; includesDir?: string } {
  const found = extractMissingIncludes(output);
  if (found.length === 0) return {};
  return {
    missingIncludes: resolveMissingIncludes(found, includesDir, sources),
    includesDir: includesDir?.trim() || '',
  };
}

/** Acesso ao disco (trocado nos testes). */
export interface IncludeScanDeps {
  listDir(dir: string): string[];
  readLines(path: string): string[] | null;
  /** Dos nomes pedidos, os que existem na pasta mas só estão na nuvem (OneDrive), em minúsculas. */
  cloudOnly(dir: string, names: string[]): Set<string>;
}

const INCLUDE_LINE_RE = /^\s*#\s*include\s+["<]([^">]+)[">]/i;
const FONTE_EXT_RE = /\.(prw|prx|tlpp|ch|apo)$/i;
const SAFE_NAME_RE = /^[A-Za-z0-9_. -]+$/;
const MAX_EXTRA_INCLUDES = 20;

export const defaultIncludeScanDeps: IncludeScanDeps = {
  listDir: (dir) => {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  },
  readLines: (path) => {
    try {
      return readFileSync(path, 'latin1').split(/\r?\n/);
    } catch {
      return null;
    }
  },
  cloudOnly: (dir, names) => {
    // Atributos RECALL_ON_DATA_ACCESS (0x400000) / RECALL_ON_OPEN (0x40000): arquivo ainda não baixado do OneDrive.
    if (process.platform !== 'win32') return new Set();
    const safe = names.filter((n) => SAFE_NAME_RE.test(n));
    if (safe.length === 0) return new Set();
    const q = (s: string) => "'" + s.replace(/'/g, "''") + "'";
    const script =
      '$d=' +
      q(dir) +
      '; foreach ($n in @(' +
      safe.map(q).join(',') +
      ')) { $f = Get-Item -LiteralPath (Join-Path $d $n) -ErrorAction SilentlyContinue; ' +
      'if ($f -and (([int]$f.Attributes -band 0x440000) -ne 0)) { $f.Name } }';
    try {
      const out = execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', script],
        { encoding: 'utf8', timeout: 10_000, windowsHide: true },
      );
      return new Set(
        out
          .split(/\r?\n/)
          .map((l) => l.trim().toLowerCase())
          .filter(Boolean),
      );
    } catch {
      return new Set();
    }
  },
};

/**
 * Completa o que o compilador reportou (ele para no primeiro include que não acha):
 * - descobre o fonte que referencia o include pela linha do erro (o rótulo de arquivo do servidor não presta);
 * - marca os includes que existem na pasta mas estão só na nuvem do OneDrive;
 * - lista os demais `#include` diretos dos fontes que também não estão na pasta, para o operador
 *   resolver tudo de uma vez em vez de um por tentativa.
 */
export function resolveMissingIncludes(
  found: MissingInclude[],
  includesDir: string | undefined,
  sources: string[] = [],
  deps: IncludeScanDeps = defaultIncludeScanDeps,
): MissingInclude[] {
  if (found.length === 0) return found;
  const files: Array<{ name: string; lines: string[] }> = [];
  for (const path of sources) {
    if (!FONTE_EXT_RE.test(path)) continue;
    const lines = deps.readLines(path);
    if (lines) files.push({ name: basename(path), lines });
  }
  const includeAt = (lines: string[], idx: number): string | undefined => {
    const m = INCLUDE_LINE_RE.exec(lines[idx] ?? '');
    return m ? m[1].trim() : undefined;
  };
  const result: MissingInclude[] = found.map((m) => {
    const hit = files.find(
      (f) =>
        includeAt(f.lines, m.line - 1)?.toLowerCase() === m.file.toLowerCase(),
    );
    return { ...m, from: hit ? hit.name : '' };
  });
  const dir = includesDir?.trim();
  if (!dir) return result;

  const existing = new Set(deps.listDir(dir).map((n) => n.toLowerCase()));
  const known = new Set(result.map((m) => m.file.toLowerCase()));
  const extras: MissingInclude[] = [];
  const directExisting: MissingInclude[] = [];
  for (const f of files) {
    for (let i = 0; i < f.lines.length; i += 1) {
      const name = includeAt(f.lines, i);
      if (!name || /[\\/]/.test(name)) continue;
      const key = name.toLowerCase();
      if (known.has(key)) continue;
      known.add(key);
      const entry = { file: name, from: f.name, line: i + 1 };
      if (existing.has(key)) directExisting.push(entry);
      else if (extras.length < MAX_EXTRA_INCLUDES) extras.push(entry);
    }
  }
  const toCheck = [
    ...result
      .filter((m) => existing.has(m.file.toLowerCase()))
      .map((m) => m.file),
    ...directExisting.map((m) => m.file),
  ];
  const cloud =
    toCheck.length > 0 ? deps.cloudOnly(dir, toCheck) : new Set<string>();
  const out: MissingInclude[] = result.map((m) =>
    cloud.has(m.file.toLowerCase()) ? { ...m, cloudOnly: true } : m,
  );
  for (const d of directExisting) {
    if (cloud.has(d.file.toLowerCase())) out.push({ ...d, cloudOnly: true });
  }
  return [...out, ...extras];
}
