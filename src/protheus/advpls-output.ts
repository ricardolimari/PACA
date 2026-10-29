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
    const notFound = /^File not found\s+(\S+)/i.exec(text);
    let reason: string;
    if (code.toUpperCase() === 'C2090' && notFound) {
      const dir = includesDir?.trim();
      reason =
        `include "${notFound[1]}" não encontrado (${file}, linha ${lineNo}) — ` +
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
  /** Arquivo-fonte que o referencia e a linha (ex.: `APPRE41.PRW`, 2). */
  from: string;
  line: number;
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
): { missingIncludes?: MissingInclude[]; includesDir?: string } {
  const missingIncludes = extractMissingIncludes(output);
  if (missingIncludes.length === 0) return {};
  return { missingIncludes, includesDir: includesDir?.trim() || '' };
}
